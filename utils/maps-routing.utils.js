import axios from "axios"
import { createError } from "./error.utils.js"
import { OSRM_BASE_URL } from "../config/maps.config.js"

const toNumber = (value) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const parseLatLngString = (value) => {
  const [latPart, lngPart] = String(value)
    .split(",")
    .map((part) => part.trim())

  const lat = toNumber(latPart)
  const lng = toNumber(lngPart)

  if (lat === null || lng === null) {
    return null
  }

  return { lat, lng }
}

const decodePolyline = (encoded, precision = 5) => {
  if (typeof encoded !== "string" || encoded.length === 0) {
    return []
  }

  let index = 0
  let lat = 0
  let lng = 0
  const factor = 10 ** precision
  const points = []

  while (index < encoded.length) {
    let shift = 0
    let result = 0
    let byte

    do {
      if (index >= encoded.length) {
        return []
      }
      byte = encoded.charCodeAt(index) - 63
      index += 1
      result |= (byte & 0x1f) << shift
      shift += 5
    } while (byte >= 0x20)

    const deltaLat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1
    lat += deltaLat

    shift = 0
    result = 0

    do {
      if (index >= encoded.length) {
        return []
      }
      byte = encoded.charCodeAt(index) - 63
      index += 1
      result |= (byte & 0x1f) << shift
      shift += 5
    } while (byte >= 0x20)

    const deltaLng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1
    lng += deltaLng

    points.push({
      lat: lat / factor,
      lng: lng / factor,
    })
  }

  return points
}

const toGeoJsonLineString = (path = []) => {
  if (!Array.isArray(path) || path.length === 0) {
    return null
  }

  return {
    type: "LineString",
    coordinates: path.map((point) => [point.lng, point.lat]),
  }
}

const normalizeRouteGeometry = (geometry) => {
  if (!geometry) {
    return {
      polyline: null,
      geometry: null,
      geometryRaw: null,
      coordinates: [],
      path: [],
    }
  }

  if (typeof geometry === "string") {
    const path = decodePolyline(geometry)
    const lineString = toGeoJsonLineString(path)

    return {
      polyline: geometry,
      geometry: lineString,
      geometryRaw: geometry,
      coordinates: lineString?.coordinates || [],
      path,
    }
  }

  if (typeof geometry === "object") {
    const coordinateList = Array.isArray(geometry.coordinates) ? geometry.coordinates : []
    const path = coordinateList.map((coordinate) => normalizePoint(coordinate)).filter((point) => point !== null)
    const lineString = toGeoJsonLineString(path)

    return {
      polyline: null,
      geometry: lineString || (geometry.type === "LineString" ? geometry : null),
      geometryRaw: geometry,
      coordinates: lineString?.coordinates || (Array.isArray(geometry.coordinates) ? geometry.coordinates : []),
      path,
    }
  }

  return {
    polyline: null,
    geometry: null,
    geometryRaw: null,
    coordinates: [],
    path: [],
  }
}

const normalizeRoute = (route) => {
  if (!route || typeof route !== "object") {
    return route
  }

  const normalizedGeometry = normalizeRouteGeometry(route.geometry)

  return {
    ...route,
    polyline: normalizedGeometry.polyline,
    geometry: normalizedGeometry.geometry,
    geometryRaw: normalizedGeometry.geometryRaw,
    coordinates: normalizedGeometry.coordinates,
    path: normalizedGeometry.path,
  }
}

const normalizePoint = (point) => {
  if (Array.isArray(point) && point.length === 2) {
    const lng = toNumber(point[0])
    const lat = toNumber(point[1])
    if (lat === null || lng === null) {
      return null
    }
    return { lat, lng }
  }

  if (typeof point === "string") {
    return parseLatLngString(point)
  }

  if (point && typeof point === "object") {
    const lat = toNumber(point.lat ?? point.latitude)
    const lng = toNumber(point.lng ?? point.lon ?? point.longitude)

    if (lat === null || lng === null) {
      return null
    }

    return { lat, lng }
  }

  return null
}

const normalizeWaypoints = (waypoints) => {
  if (!Array.isArray(waypoints)) {
    return []
  }

  return waypoints
    .map((point) => normalizePoint(point))
    .filter((point) => point !== null)
}

const buildRoutePath = (points) => points.map((point) => `${point.lng},${point.lat}`).join(";")

const requestRoute = async ({ originPoint, destinationPoint, waypointPoints = [] }) => {
  const routePath = buildRoutePath([originPoint, ...waypointPoints, destinationPoint])

  try {
    const response = await axios.get(`${OSRM_BASE_URL}/route/v1/driving/${routePath}`, {
      params: {
        alternatives: false,
        overview: "full",
        geometries: "polyline",
        steps: true,
      },
    })

    const routes = response?.data?.routes || []
    const route = routes[0]

    if (!route || typeof route.distance !== "number" || typeof route.duration !== "number") {
      throw createError(404, "Route not found", {
        code: "ROUTE_NOT_FOUND",
      })
    }

    return {
      route,
      routes,
    }
  } catch (error) {
    if (error?.details?.code === "ROUTE_NOT_FOUND") {
      throw error
    }

    if (error?.statusCode) {
      throw error
    }

    throw createError(503, "Routing service is temporarily unavailable", {
      code: "ROUTING_SERVICE_UNAVAILABLE",
      providerMessage: error?.message || "Unknown routing provider error",
    })
  }
}

export const getRouteDistance = async (origin, destination) => {
  const originPoint = normalizePoint(origin)
  const destinationPoint = normalizePoint(destination)

  if (!originPoint || !destinationPoint) {
    throw createError(400, "Invalid origin or destination coordinates", {
      code: "INVALID_COORDINATES",
    })
  }

  const { route } = await requestRoute({
    originPoint,
    destinationPoint,
  })

  return {
    distanceMeters: route.distance,
    durationSeconds: route.duration,
  }
}

export const getRouteDirections = async (origin, destination, waypoints = []) => {
  const originPoint = normalizePoint(origin)
  const destinationPoint = normalizePoint(destination)

  if (!originPoint || !destinationPoint) {
    throw createError(400, "Invalid origin or destination coordinates", {
      code: "INVALID_COORDINATES",
    })
  }

  const waypointPoints = normalizeWaypoints(waypoints)

  const { route, routes } = await requestRoute({
    originPoint,
    destinationPoint,
    waypointPoints,
  })

  const normalizedRoute = normalizeRoute(route)
  const normalizedRoutes = routes.map((candidateRoute) => normalizeRoute(candidateRoute))
  const legs = Array.isArray(normalizedRoute.legs) ? normalizedRoute.legs : []
  const steps = legs.flatMap((leg) => (Array.isArray(leg?.steps) ? leg.steps : []))

  return {
    distanceMeters: route.distance,
    durationSeconds: route.duration,
    polyline: normalizedRoute.polyline,
    geometry: normalizedRoute.geometry,
    geometryRaw: normalizedRoute.geometryRaw,
    coordinates: normalizedRoute.coordinates,
    path: normalizedRoute.path,
    routes: normalizedRoutes,
    legs,
    steps,
    warnings: waypointPoints.length !== waypoints.length ? ["Some waypoints were ignored due to invalid coordinates"] : [],
  }
}
