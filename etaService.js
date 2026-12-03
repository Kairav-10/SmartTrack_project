const pool = require("../config/database");

// ============================================================================
// ETA PREDICTION & ARRIVAL INFORMATION SERVICE
// ============================================================================
// Configuration
const OSRM_ROUTER_URL = process.env.OSRM_ROUTER_URL || "https://router.project-osrm.org/route/v1/driving";
const OSRM_TIMEOUT_MS = Number(process.env.OSRM_TIMEOUT_MS) || 3000;
const ETA_CACHE_TTL_MS = Number(process.env.ETA_CACHE_TTL_MS) || 6000; // 6 seconds cache per vehicle
const OSRM_THROTTLE_MS = Number(process.env.OSRM_THROTTLE_MS) || 2500;

// Default operational transit parameters (used for fallback when OSRM unavailable or bus stationary)
const DEFAULT_TRANSIT_SPEED_KMH = 25.0; // 25 km/h average college campus transit speed
const STOP_DWELL_TIME_SECONDS = 30;     // 30 seconds average boarding dwell time per intermediate stop
const ARRIVAL_THRESHOLD_METERS = 35;    // Within 35m of stop is treated as "Arrived / At stop"

// In-memory ETA cache and progression tracker
const etaCache = new Map();
const vehicleProgression = new Map();
let lastOsrmCallTime = 0;

/**
 * Great-circle distance between two coordinates in meters.
 */
function haversineDistanceMeters(lat1, lon1, lat2, lon2) {
    const R = 6371e3;
    const φ1 = (lat1 * Math.PI) / 180;
    const φ2 = (lat2 * Math.PI) / 180;
    const Δφ = ((lat2 - lat1) * Math.PI) / 180;
    const Δλ = ((lon2 - lon1) * Math.PI) / 180;
    const a =
        Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
        Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

/**
 * Determines which stops along an ordered route are upcoming vs already passed.
 * Uses route sequence (stop_order), distance to stops, and vector projection between segments.
 * Prevents already-passed stops from being erroneously displayed as upcoming.
 */
function getUpcomingStops(busLat, busLon, stops, vehicleId) {
    if (!stops || stops.length === 0) return [];
    if (stops.length === 1) return stops;

    // Sort strictly by stop_order ASC
    const sortedStops = [...stops].sort((a, b) => Number(a.stop_order) - Number(b.stop_order));

    // Check if the bus is currently within the arrival threshold of the first stop
    const distToFirst = haversineDistanceMeters(busLat, busLon, Number(sortedStops[0].latitude), Number(sortedStops[0].longitude));
    if (distToFirst <= ARRIVAL_THRESHOLD_METERS) {
        if (vehicleId) vehicleProgression.set(vehicleId, { routeId: sortedStops[0].route_id, lastPassedOrder: 0 });
        return sortedStops;
    }

    // Evaluate position along route segments
    let startIndex = 0;

    for (let i = 0; i < sortedStops.length - 1; i++) {
        const sA = sortedStops[i];
        const sB = sortedStops[i + 1];
        const sALat = Number(sA.latitude);
        const sALon = Number(sA.longitude);
        const sBLat = Number(sB.latitude);
        const sBLon = Number(sB.longitude);

        const dx = sBLon - sALon;
        const dy = sBLat - sALat;
        const magSq = dx * dx + dy * dy;

        if (magSq === 0) continue;

        // Scalar projection factor t of bus point onto segment sA -> sB
        const t = ((busLon - sALon) * dx + (busLat - sALat) * dy) / magSq;

        if (t >= 0.05 && t < 0.95) {
            // Bus is between sA and sB; sA is passed, sB is next
            startIndex = i + 1;
            break;
        } else if (t >= 0.95) {
            // Bus is at or past sB
            if (i === sortedStops.length - 2) {
                // At or past the final stop
                const distToLast = haversineDistanceMeters(busLat, busLon, sBLat, sBLon);
                if (distToLast <= ARRIVAL_THRESHOLD_METERS) {
                    startIndex = sortedStops.length - 1; // At final stop
                } else {
                    startIndex = sortedStops.length;     // Route completed
                }
            } else {
                startIndex = i + 1;
            }
        }
    }

    // Check if vehicle progression state has recorded later passed stops
    if (vehicleId) {
        const prog = vehicleProgression.get(vehicleId);
        if (prog && prog.routeId === sortedStops[0].route_id && prog.lastPassedOrder > 0) {
            const nextIdx = sortedStops.findIndex(s => s.stop_order > prog.lastPassedOrder);
            if (nextIdx !== -1 && nextIdx > startIndex) {
                startIndex = nextIdx;
            }
        }
    }

    const upcoming = sortedStops.slice(startIndex);

    // Update progression state if bus is approaching or at a stop
    if (upcoming.length > 0 && vehicleId) {
        const nextStop = upcoming[0];
        const distToNext = haversineDistanceMeters(busLat, busLon, Number(nextStop.latitude), Number(nextStop.longitude));
        if (distToNext <= ARRIVAL_THRESHOLD_METERS) {
            vehicleProgression.set(vehicleId, {
                routeId: sortedStops[0].route_id,
                lastPassedOrder: Number(nextStop.stop_order)
            });
        }
    }

    return upcoming;
}

/**
 * Calculates fallback ETA using estimated road distance and operational transit speed.
 * Used if OSRM is throttled, times out, or fails.
 * Safe against zero speed and division by zero.
 */
function calculateFallbackEta(busLat, busLon, upcomingStops, currentSpeedKmh) {
    // Effective speed: blend speed with operational default, minimum 15 km/h
    const validSpeed = (typeof currentSpeedKmh === "number" && currentSpeedKmh > 5)
        ? Math.max(currentSpeedKmh, 15)
        : DEFAULT_TRANSIT_SPEED_KMH;
    const speedMps = (validSpeed * 1000) / 3600;

    let cumulativeDistance = 0;
    let prevLat = busLat;
    let prevLon = busLon;

    return upcomingStops.map((stop, idx) => {
        const stopLat = Number(stop.latitude);
        const stopLon = Number(stop.longitude);
        // Direct segment distance with 1.25 road tortuosity multiplier
        const segmentDist = haversineDistanceMeters(prevLat, prevLon, stopLat, stopLon) * 1.25;
        cumulativeDistance += segmentDist;
        prevLat = stopLat;
        prevLon = stopLon;

        // Travel time + dwell time for any intermediate stops
        const travelSeconds = Math.round(cumulativeDistance / speedMps);
        const dwellSeconds = idx * STOP_DWELL_TIME_SECONDS;
        const totalSeconds = Math.max(10, travelSeconds + dwellSeconds);
        const totalMinutes = Math.max(1, Math.round(totalSeconds / 60));

        let formatted = `~${totalMinutes} min${totalMinutes === 1 ? '' : 's'} est.`;
        if (totalSeconds <= 45) {
            formatted = "Arriving now";
        }

        return {
            stop_id: stop.id,
            stop_name: stop.stop_name,
            stop_order: Number(stop.stop_order),
            distance_meters: Math.round(cumulativeDistance),
            eta_seconds: totalSeconds,
            eta_minutes: totalMinutes,
            formatted,
            is_approaching: idx === 0
        };
    });
}

/**
 * Queries OSRM Route API for driving duration and distance from bus to upcoming stops.
 */
async function queryOsrmRouteEta(busLat, busLon, upcomingStops, currentSpeedKmh) {
    if (upcomingStops.length === 0) return [];

    // Check throttle
    const now = Date.now();
    if (now - lastOsrmCallTime < OSRM_THROTTLE_MS) {
        return calculateFallbackEta(busLat, busLon, upcomingStops, currentSpeedKmh);
    }

    try {
        lastOsrmCallTime = now;
        // Build coordinates: busLon,busLat ; stop1Lon,stop1Lat ; stop2Lon,stop2Lat ...
        const stopCoords = upcomingStops.map(s => `${Number(s.longitude)},${Number(s.latitude)}`).join(";");
        const url = `${OSRM_ROUTER_URL}/${busLon},${busLat};${stopCoords}?overview=false`;

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);

        if (!res.ok) {
            return calculateFallbackEta(busLat, busLon, upcomingStops, currentSpeedKmh);
        }

        const data = await res.json();
        if (data.code !== "Ok" || !data.routes || data.routes.length === 0 || !data.routes[0].legs) {
            return calculateFallbackEta(busLat, busLon, upcomingStops, currentSpeedKmh);
        }

        const legs = data.routes[0].legs;
        let cumulativeDuration = 0;
        let cumulativeDistance = 0;

        return upcomingStops.map((stop, idx) => {
            const leg = legs[idx] || legs[legs.length - 1];
            cumulativeDuration += (leg && typeof leg.duration === "number") ? leg.duration : 60;
            cumulativeDistance += (leg && typeof leg.distance === "number") ? leg.distance : 500;

            // Add dwell time for stops ahead of the first
            const dwellSeconds = idx * STOP_DWELL_TIME_SECONDS;
            const totalSeconds = Math.max(10, Math.round(cumulativeDuration + dwellSeconds));
            const totalMinutes = Math.max(1, Math.round(totalSeconds / 60));

            let formatted = `~${totalMinutes} min${totalMinutes === 1 ? '' : 's'} est.`;
            if (totalSeconds <= 45) {
                formatted = "Arriving now";
            }

            return {
                stop_id: stop.id,
                stop_name: stop.stop_name,
                stop_order: Number(stop.stop_order),
                distance_meters: Math.round(cumulativeDistance),
                eta_seconds: totalSeconds,
                eta_minutes: totalMinutes,
                formatted,
                is_approaching: idx === 0
            };
        });

    } catch (err) {
        return calculateFallbackEta(busLat, busLon, upcomingStops, currentSpeedKmh);
    }
}

/**
 * Calculates ETA for a vehicle with route context, status validation,
 * progression detection, and caching.
 */
async function calculateVehicleEta(vehicleId, options = {}) {
    const {
        latitude,
        longitude,
        matched,
        speed = 0,
        status = "ACTIVE",
        route_id = null
    } = options;

    const normalizedStatus = (status || "ACTIVE").toUpperCase();

    // 1. Fetch vehicle & route details if not fully provided
    let vehicle = null;
    let targetRouteId = route_id;
    let routeName = null;
    let vehicleNumber = `BUS-${vehicleId}`;

    try {
        const vQuery = await pool.query(
            `SELECT v.id, v.vehicle_number, v.status, v.route_id, r.route_name
             FROM vehicles v
             LEFT JOIN routes r ON v.route_id = r.id
             WHERE v.id = $1`,
            [vehicleId]
        );

        if (vQuery.rows.length > 0) {
            vehicle = vQuery.rows[0];
            vehicleNumber = vehicle.vehicle_number;
            targetRouteId = vehicle.route_id;
            routeName = vehicle.route_name;
        }
    } catch (err) {
        console.warn(`[ETAService] Error querying vehicle ${vehicleId}:`, err.message);
    }

    // 2. Unassigned Vehicle Guard
    if (!targetRouteId) {
        return {
            vehicle_id: Number(vehicleId),
            vehicle_number: vehicleNumber,
            status: normalizedStatus,
            route_id: null,
            route_name: null,
            next_stop: null,
            etas: [],
            is_paused: false,
            message: "Vehicle is not assigned to any route."
        };
    }

    // 3. Offline or Inactive Vehicle Guard
    if (normalizedStatus === "OFFLINE" || normalizedStatus === "INACTIVE") {
        return {
            vehicle_id: Number(vehicleId),
            vehicle_number: vehicleNumber,
            status: normalizedStatus,
            route_id: targetRouteId,
            route_name: routeName,
            next_stop: null,
            etas: [],
            is_paused: false,
            message: `Vehicle is ${normalizedStatus}. No live ETA available.`
        };
    }

    // 4. Coordinates Check
    const effectiveLat = (matched && typeof matched.latitude === "number") ? matched.latitude : Number(latitude);
    const effectiveLon = (matched && typeof matched.longitude === "number") ? matched.longitude : Number(longitude);

    if (isNaN(effectiveLat) || isNaN(effectiveLon)) {
        return {
            vehicle_id: Number(vehicleId),
            vehicle_number: vehicleNumber,
            status: normalizedStatus,
            route_id: targetRouteId,
            route_name: routeName,
            next_stop: null,
            etas: [],
            is_paused: false,
            message: "No valid GPS location available for vehicle."
        };
    }

    // 5. Fetch ordered bus stops for the route
    let stops = [];
    try {
        const stopsRes = await pool.query(
            `SELECT id, route_id, stop_name, latitude, longitude, stop_order
             FROM bus_stops
             WHERE route_id = $1
             ORDER BY stop_order ASC`,
            [targetRouteId]
        );
        stops = stopsRes.rows;
    } catch (err) {
        console.warn(`[ETAService] Error querying stops for route ${targetRouteId}:`, err.message);
    }

    if (stops.length === 0) {
        return {
            vehicle_id: Number(vehicleId),
            vehicle_number: vehicleNumber,
            status: normalizedStatus,
            route_id: targetRouteId,
            route_name: routeName,
            next_stop: null,
            etas: [],
            is_paused: false,
            message: "No bus stops defined for this route."
        };
    }

    // 6. Determine Upcoming Stops
    const upcomingStops = getUpcomingStops(effectiveLat, effectiveLon, stops, vehicleId);

    if (upcomingStops.length === 0) {
        return {
            vehicle_id: Number(vehicleId),
            vehicle_number: vehicleNumber,
            status: normalizedStatus,
            route_id: targetRouteId,
            route_name: routeName,
            next_stop: null,
            etas: [],
            is_paused: false,
            message: "Route completed. Vehicle has passed all stops."
        };
    }

    const nextStopObj = {
        stop_id: upcomingStops[0].id,
        stop_name: upcomingStops[0].stop_name,
        stop_order: Number(upcomingStops[0].stop_order)
    };

    // 7. Handle IDLE Vehicle: Show paused state, do not continuously decrease ETA
    if (normalizedStatus === "IDLE") {
        // Calculate static distance without a decreasing time countdown
        const idleEtas = upcomingStops.map((stop, idx) => {
            const stopLat = Number(stop.latitude);
            const stopLon = Number(stop.longitude);
            const dist = haversineDistanceMeters(effectiveLat, effectiveLon, stopLat, stopLon);
            return {
                stop_id: stop.id,
                stop_name: stop.stop_name,
                stop_order: Number(stop.stop_order),
                distance_meters: Math.round(dist),
                eta_seconds: null,
                eta_minutes: null,
                formatted: "Paused (Idle)",
                is_approaching: idx === 0
            };
        });

        return {
            vehicle_id: Number(vehicleId),
            vehicle_number: vehicleNumber,
            status: "IDLE",
            route_id: targetRouteId,
            route_name: routeName,
            next_stop: nextStopObj,
            etas: idleEtas,
            is_paused: true,
            disclaimer: "Estimated routing duration; not live traffic-based ETA.",
            message: "Vehicle is idle/on break. Arrival estimates are paused."
        };
    }

    // 8. Cache Check for ACTIVE Vehicle
    const now = Date.now();
    const cached = etaCache.get(vehicleId);
    if (cached && (now - cached.timestamp < ETA_CACHE_TTL_MS)) {
        const moveDist = haversineDistanceMeters(effectiveLat, effectiveLon, cached.lat, cached.lon);
        if (moveDist < 15 && cached.result.etas.length === upcomingStops.length) {
            return cached.result;
        }
    }

    // 9. ACTIVE Vehicle: Query OSRM Route or Fallback
    const etas = await queryOsrmRouteEta(effectiveLat, effectiveLon, upcomingStops, Number(speed) || 0);

    const result = {
        vehicle_id: Number(vehicleId),
        vehicle_number: vehicleNumber,
        status: "ACTIVE",
        route_id: targetRouteId,
        route_name: routeName,
        current_location: {
            latitude: Number(effectiveLat.toFixed(6)),
            longitude: Number(effectiveLon.toFixed(6)),
            is_matched: !!(matched && typeof matched.latitude === "number")
        },
        next_stop: nextStopObj,
        etas,
        is_paused: false,
        disclaimer: "Estimated routing duration based on road distance; not live traffic-based ETA."
    };

    // Store in cache
    etaCache.set(vehicleId, {
        timestamp: now,
        lat: effectiveLat,
        lon: effectiveLon,
        result
    });

    return result;
}

/**
 * On-demand ETA calculation for a specific vehicle by ID.
 * Queries latest location and database status.
 */
async function getVehicleEta(vehicleId) {
    try {
        const vRes = await pool.query(
            `SELECT v.id, v.vehicle_number, v.status, v.route_id, r.route_name
             FROM vehicles v
             LEFT JOIN routes r ON v.route_id = r.id
             WHERE v.id = $1`,
            [vehicleId]
        );

        if (vRes.rows.length === 0) {
            return { error: true, status: 404, message: `Vehicle with ID ${vehicleId} not found` };
        }

        const vehicle = vRes.rows[0];

        // Fetch latest location
        const locRes = await pool.query(
            `SELECT latitude, longitude, speed, heading, recorded_at
             FROM locations
             WHERE vehicle_id = $1
             ORDER BY recorded_at DESC, id DESC
             LIMIT 1`,
            [vehicleId]
        );

        const latestLoc = locRes.rows[0] || {};

        const etaResult = await calculateVehicleEta(vehicleId, {
            latitude: latestLoc.latitude,
            longitude: latestLoc.longitude,
            speed: latestLoc.speed,
            status: vehicle.status,
            route_id: vehicle.route_id
        });

        return { error: false, status: 200, data: etaResult };
    } catch (err) {
        console.error(`[ETAService] Error in getVehicleEta for vehicle ${vehicleId}:`, err.message);
        return { error: true, status: 500, message: "Failed to calculate vehicle ETA" };
    }
}

/**
 * On-demand ETA calculation for an entire route by Route ID.
 * Aggregates all assigned vehicles and computes stop-by-stop upcoming arrival times.
 */
async function getRouteEta(routeId) {
    try {
        const routeRes = await pool.query(
            "SELECT id, route_name, description FROM routes WHERE id = $1",
            [routeId]
        );

        if (routeRes.rows.length === 0) {
            return { error: true, status: 404, message: `Route with ID ${routeId} not found` };
        }

        const route = routeRes.rows[0];

        const stopsRes = await pool.query(
            `SELECT id, route_id, stop_name, latitude, longitude, stop_order
             FROM bus_stops
             WHERE route_id = $1
             ORDER BY stop_order ASC`,
            [routeId]
        );

        const stops = stopsRes.rows;

        // Fetch assigned vehicles
        const vRes = await pool.query(
            `SELECT id, vehicle_number, vehicle_type, status, driver_id
             FROM vehicles
             WHERE route_id = $1
             ORDER BY id ASC`,
            [routeId]
        );

        const vehicles = vRes.rows;
        const vehicleEtas = [];

        for (const v of vehicles) {
            const vEta = await getVehicleEta(v.id);
            if (!vEta.error && vEta.data) {
                vehicleEtas.push(vEta.data);
            }
        }

        // Build stop-by-stop arrival view
        const stopArrivals = stops.map(stop => {
            const stopId = stop.id;
            let nearestEta = null;

            for (const vData of vehicleEtas) {
                if (vData.status === "OFFLINE" || vData.status === "INACTIVE") continue;
                const match = vData.etas.find(e => e.stop_id === stopId);
                if (match) {
                    if (!nearestEta || (typeof match.eta_seconds === "number" && (nearestEta.eta_seconds === null || match.eta_seconds < nearestEta.eta_seconds))) {
                        nearestEta = {
                            vehicle_id: vData.vehicle_id,
                            vehicle_number: vData.vehicle_number,
                            status: vData.status,
                            is_paused: vData.is_paused,
                            distance_meters: match.distance_meters,
                            eta_seconds: match.eta_seconds,
                            eta_minutes: match.eta_minutes,
                            formatted: match.formatted
                        };
                    }
                }
            }

            return {
                stop_id: stop.id,
                stop_name: stop.stop_name,
                stop_order: Number(stop.stop_order),
                latitude: Number(stop.latitude),
                longitude: Number(stop.longitude),
                next_arrival: nearestEta,
                has_arrival: !!nearestEta
            };
        });

        return {
            error: false,
            status: 200,
            data: {
                route_id: Number(routeId),
                route_name: route.route_name,
                vehicles: vehicleEtas,
                stop_arrivals: stopArrivals,
                disclaimer: "Estimated routing duration based on road distance; not live traffic-based ETA."
            }
        };

    } catch (err) {
        console.error(`[ETAService] Error in getRouteEta for route ${routeId}:`, err.message);
        return { error: true, status: 500, message: "Failed to calculate route ETAs" };
    }
}

module.exports = {
    haversineDistanceMeters,
    getUpcomingStops,
    calculateVehicleEta,
    getVehicleEta,
    getRouteEta
};
