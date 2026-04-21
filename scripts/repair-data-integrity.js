import dotenv from "dotenv"
import mongoose from "mongoose"
import Driver from "../models/driver.model.js"
import Trip from "../models/trip.model.js"
import Delivery from "../models/delivery.model.js"
import Notification from "../models/notification.model.js"
import User from "../models/user.model.js"

dotenv.config()

const isApply = process.argv.includes("--apply")
const shouldSyncIndexes = process.argv.includes("--sync-indexes")

const toId = (value) => (value ? String(value) : "")

const statusScore = (status) => {
  switch (status) {
    case "approved":
      return 4
    case "pending":
      return 3
    case "suspended":
      return 2
    case "rejected":
      return 1
    default:
      return 0
  }
}

const isValidLngLat = (coordinates) => {
  if (!Array.isArray(coordinates) || coordinates.length !== 2) {
    return false
  }

  const [lng, lat] = coordinates
  return (
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    Math.abs(lng) <= 180 &&
    Math.abs(lat) <= 90
  )
}

const connect = async () => {
  if (!process.env.MONGO_URL) {
    throw new Error("MONGO_URL is not set")
  }

  await mongoose.connect(process.env.MONGO_URL)
}

const auditGeoData = async () => {
  const report = {
    driverInvalid: { count: 0, ids: [] },
    tripInvalid: { count: 0, ids: [] },
    deliveryInvalid: { count: 0, ids: [] },
  }

  for await (const doc of Driver.find({}, { _id: 1, currentLocation: 1 }).lean().cursor()) {
    const coords = doc?.currentLocation?.coordinates
    if (!isValidLngLat(coords)) {
      report.driverInvalid.count += 1
      if (report.driverInvalid.ids.length < 20) {
        report.driverInvalid.ids.push(toId(doc._id))
      }
    }
  }

  for await (const doc of Trip.find({}, { _id: 1, origin: 1, destination: 1 }).lean().cursor()) {
    const originCoords = doc?.origin?.location?.coordinates
    const destinationCoords = doc?.destination?.location?.coordinates

    if (!isValidLngLat(originCoords) || !isValidLngLat(destinationCoords)) {
      report.tripInvalid.count += 1
      if (report.tripInvalid.ids.length < 20) {
        report.tripInvalid.ids.push(toId(doc._id))
      }
    }
  }

  for await (const doc of Delivery.find({}, { _id: 1, pickup: 1, dropoff: 1 }).lean().cursor()) {
    const pickupCoords = doc?.pickup?.location?.coordinates
    const dropoffCoords = doc?.dropoff?.location?.coordinates

    if (!isValidLngLat(pickupCoords) || !isValidLngLat(dropoffCoords)) {
      report.deliveryInvalid.count += 1
      if (report.deliveryInvalid.ids.length < 20) {
        report.deliveryInvalid.ids.push(toId(doc._id))
      }
    }
  }

  return report
}

const findDuplicateDriverGroups = async () => {
  return Driver.aggregate([
    {
      $group: {
        _id: "$user",
        count: { $sum: 1 },
        ids: { $push: "$_id" },
      },
    },
    {
      $match: {
        count: { $gt: 1 },
      },
    },
  ])
}

const mergeDuplicateDrivers = async (group) => {
  const allDrivers = await Driver.find({ _id: { $in: group.ids } }).sort({ updatedAt: -1, createdAt: -1 })

  if (allDrivers.length < 2) {
    return {
      userId: toId(group._id),
      merged: false,
      reason: "No duplicates after re-read",
    }
  }

  const keeper = allDrivers[0]
  const staleDrivers = allDrivers.slice(1)
  const staleIds = staleDrivers.map((item) => item._id)

  if (!isApply) {
    return {
      userId: toId(group._id),
      merged: false,
      dryRun: true,
      keeperDriverId: toId(keeper._id),
      staleDriverIds: staleIds.map(toId),
    }
  }

  const staleCurrentRide = staleDrivers.find((item) => item.currentRide)?.currentRide || null
  if (!keeper.currentRide && staleCurrentRide) {
    keeper.currentRide = staleCurrentRide
  }

  keeper.isVerified = Boolean(keeper.isVerified || staleDrivers.some((item) => item.isVerified))

  if (staleDrivers.some((item) => item.isAvailable === false)) {
    keeper.isAvailable = false
  }

  if (staleDrivers.some((item) => statusScore(item.status) > statusScore(keeper.status))) {
    const bestStatus = [...allDrivers].sort((a, b) => statusScore(b.status) - statusScore(a.status))[0]?.status
    if (bestStatus) {
      keeper.status = bestStatus
    }
  }

  keeper.balance = Number(keeper.balance || 0) + staleDrivers.reduce((sum, item) => sum + Number(item.balance || 0), 0)
  keeper.completedRides = Number(keeper.completedRides || 0) + staleDrivers.reduce((sum, item) => sum + Number(item.completedRides || 0), 0)
  keeper.completedDeliveries = Number(keeper.completedDeliveries || 0) + staleDrivers.reduce((sum, item) => sum + Number(item.completedDeliveries || 0), 0)

  await keeper.save()

  const [tripsUpdate, assignedUpdate, rejectedAdd, rejectedPull, deleted] = await Promise.all([
    Trip.updateMany({ driver: { $in: staleIds } }, { $set: { driver: keeper._id } }),
    Delivery.updateMany({ assignedDriver: { $in: staleIds } }, { $set: { assignedDriver: keeper._id } }),
    Delivery.updateMany({ rejectedBy: { $in: staleIds } }, { $addToSet: { rejectedBy: keeper._id } }),
    Delivery.updateMany({ rejectedBy: { $in: staleIds } }, { $pull: { rejectedBy: { $in: staleIds } } }),
    Driver.deleteMany({ _id: { $in: staleIds } }),
  ])

  return {
    userId: toId(group._id),
    merged: true,
    keeperDriverId: toId(keeper._id),
    staleDriverIds: staleIds.map(toId),
    updates: {
      tripsMatched: tripsUpdate.matchedCount,
      tripsModified: tripsUpdate.modifiedCount,
      assignedMatched: assignedUpdate.matchedCount,
      assignedModified: assignedUpdate.modifiedCount,
      rejectedAddMatched: rejectedAdd.matchedCount,
      rejectedAddModified: rejectedAdd.modifiedCount,
      rejectedPullMatched: rejectedPull.matchedCount,
      rejectedPullModified: rejectedPull.modifiedCount,
      deletedDrivers: deleted.deletedCount,
    },
  }
}

const repairNotificationReferences = async () => {
  const results = {
    inconsistentPairCount: 0,
    orphanReferenceCount: 0,
    fixedCount: 0,
    sampleIds: [],
  }

  for await (const doc of Notification.find({}, { _id: 1, reference: 1, referenceModel: 1 }).lean().cursor()) {
    const hasReference = !!doc.reference
    const hasReferenceModel = !!doc.referenceModel
    const id = toId(doc._id)

    const pushSample = () => {
      if (results.sampleIds.length < 20) {
        results.sampleIds.push(id)
      }
    }

    if (hasReference !== hasReferenceModel) {
      results.inconsistentPairCount += 1
      pushSample()

      if (isApply) {
        if (hasReference && !hasReferenceModel) {
          const [deliveryExists, userExists] = await Promise.all([
            Delivery.exists({ _id: doc.reference }),
            User.exists({ _id: doc.reference }),
          ])

          if (deliveryExists) {
            await Notification.updateOne({ _id: doc._id }, { $set: { referenceModel: "Delivery" } })
            results.fixedCount += 1
          } else if (userExists) {
            await Notification.updateOne({ _id: doc._id }, { $set: { referenceModel: "User" } })
            results.fixedCount += 1
          } else {
            await Notification.updateOne({ _id: doc._id }, { $unset: { reference: 1, referenceModel: 1 } })
            results.fixedCount += 1
          }
        } else {
          await Notification.updateOne({ _id: doc._id }, { $unset: { reference: 1, referenceModel: 1 } })
          results.fixedCount += 1
        }
      }

      continue
    }

    if (hasReference && hasReferenceModel) {
      let exists = false

      if (doc.referenceModel === "Delivery") {
        exists = !!(await Delivery.exists({ _id: doc.reference }))
      } else if (doc.referenceModel === "User") {
        exists = !!(await User.exists({ _id: doc.reference }))
      }

      if (!exists) {
        results.orphanReferenceCount += 1
        pushSample()

        if (isApply) {
          await Notification.updateOne({ _id: doc._id }, { $unset: { reference: 1, referenceModel: 1 } })
          results.fixedCount += 1
        }
      }
    }
  }

  return results
}

const printSection = (title, payload) => {
  console.log("\n==============================")
  console.log(title)
  console.log("==============================")
  console.log(JSON.stringify(payload, null, 2))
}

const syncIndexesIfRequested = async () => {
  if (!shouldSyncIndexes) {
    return { skipped: true }
  }

  const [driverIndexes, tripIndexes, deliveryIndexes, notificationIndexes, userIndexes] = await Promise.all([
    Driver.syncIndexes(),
    Trip.syncIndexes(),
    Delivery.syncIndexes(),
    Notification.syncIndexes(),
    User.syncIndexes(),
  ])

  return {
    skipped: false,
    driverIndexes,
    tripIndexes,
    deliveryIndexes,
    notificationIndexes,
    userIndexes,
  }
}

const main = async () => {
  await connect()

  console.log(isApply ? "Mode: APPLY" : "Mode: DRY_RUN")

  const duplicateGroups = await findDuplicateDriverGroups()
  const duplicateResults = []
  for (const group of duplicateGroups) {
    const result = await mergeDuplicateDrivers(group)
    duplicateResults.push(result)
  }

  const notificationRepair = await repairNotificationReferences()
  const geoReport = await auditGeoData()
  const indexSync = await syncIndexesIfRequested()

  printSection("Driver duplicate groups", {
    groups: duplicateGroups.length,
    processed: duplicateResults.length,
    details: duplicateResults,
  })

  printSection("Notification reference integrity", notificationRepair)
  printSection("Geo data audit", geoReport)
  printSection("Index sync", indexSync)

  await mongoose.disconnect()
}

main()
  .then(() => {
    console.log("\nIntegrity repair finished successfully")
    process.exit(0)
  })
  .catch(async (error) => {
    console.error("\nIntegrity repair failed", error)
    try {
      await mongoose.disconnect()
    } catch {
      // no-op
    }
    process.exit(1)
  })
