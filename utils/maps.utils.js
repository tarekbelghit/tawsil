import { getRouteDirections, getRouteDistance } from "./maps-routing.utils.js"
import {
  geocodeAddress as geocodeAddressByProvider,
  reverseGeocode as reverseGeocodeByProvider,
} from "./maps-geocode.utils.js"

const formatDistanceText = (distanceMeters) => `${(distanceMeters / 1000).toFixed(1)} km`
const formatDurationText = (durationSeconds) => `${Math.ceil(durationSeconds / 60)} mins`

export const getDistance = async (origin, destination) => {
  const { distanceMeters, durationSeconds } = await getRouteDistance(origin, destination)

  return {
    distance: distanceMeters,
    distanceText: formatDistanceText(distanceMeters),
    duration: durationSeconds,
    durationText: formatDurationText(durationSeconds),
    durationInTraffic: durationSeconds,
    durationInTrafficText: formatDurationText(durationSeconds),
  }
}

const toRadians = (value) => (Number(value) * Math.PI) / 180

const distanceMeters = (from, to) => {
  if (!from || !to) {
    return 0
  }

  const earthRadius = 6371000
  const lat1 = toRadians(from.lat)
  const lat2 = toRadians(to.lat)
  const deltaLat = lat2 - lat1
  const deltaLng = toRadians(to.lng - from.lng)

  const a = Math.sin(deltaLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) ** 2
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))

  return earthRadius * c
}

const sampleRoutePoints = (path, { minDistanceMeters = 40000, maxSamples = 10 } = {}) => {
  if (!Array.isArray(path) || path.length === 0) {
    return []
  }

  const samples = [path[0]]
  let distanceSinceSample = 0
  let previous = path[0]

  for (let index = 1; index < path.length; index += 1) {
    const point = path[index]
    distanceSinceSample += distanceMeters(previous, point)
    previous = point

    if (distanceSinceSample >= minDistanceMeters && samples.length < maxSamples - 1) {
      samples.push(point)
      distanceSinceSample = 0
    }
  }

  const lastPoint = path[path.length - 1]
  const lastSample = samples[samples.length - 1]
  if (!lastSample || lastSample.lat !== lastPoint.lat || lastSample.lng !== lastPoint.lng) {
    samples.push(lastPoint)
  }

  return samples
}

const resolveRouteStates = async (path, options = {}) => {
  const samples = sampleRoutePoints(path, options)
  if (samples.length === 0) {
    return []
  }

  const states = []
  const seen = new Set()

  for (const point of samples) {
    try {
      const result = await reverseGeocodeByProvider(point.lat, point.lng)
      const state = result?.address?.state || result?.address?.county || null
      if (state && !seen.has(state)) {
        states.push(state)
        seen.add(state)
      }
    } catch (error) {
      // Ignore individual reverse geocode failures to avoid blocking directions.
    }
  }

  return states
}

export const getDirections = async (origin, destination, waypoints = [], options = {}) => {
  const route = await getRouteDirections(origin, destination, waypoints)
  const includeStates = options?.includeStates === true
  const routeStates = includeStates ? await resolveRouteStates(route.path, options) : []

  return {
    distance: route.distanceMeters,
    distanceText: formatDistanceText(route.distanceMeters),
    duration: route.durationSeconds,
    durationText: formatDurationText(route.durationSeconds),
    durationInTraffic: route.durationSeconds,
    durationInTrafficText: formatDurationText(route.durationSeconds),
    polyline: route.polyline,
    geometry: route.geometry,
    geometryRaw: route.geometryRaw,
    coordinates: route.coordinates,
    path: route.path,
    routes: route.routes,
    legs: route.legs,
    steps: route.steps,
    states: routeStates,
    bounds: null,
    copyrights: "OpenStreetMap contributors",
    warnings: route.warnings,
  }
}

export const geocodeAddress = async (address) => {
  const result = await geocodeAddressByProvider(address)

  return {
    coordinates: [result.lng, result.lat],
    formattedAddress: result.displayName,
    placeId: null,
    types: [],
    addressComponents: [],
    bounds: null,
    locationType: null,
  }
}

export const reverseGeocode = async (coordinates) => {
  const [lng, lat] = coordinates
  const result = await reverseGeocodeByProvider(lat, lng)

  return [
    {
      formattedAddress: result.displayName,
      placeId: null,
      types: [],
      addressComponents: [],
    },
  ]
}










