const express = require("express");
const pool = require("../config/database");
const { optionalAuth } = require("../middleware/authMiddleware");
const etaService = require("../services/etaService");

const router = express.Router();

let io;

const setSocketIO = (socketIO) => {
    io = socketIO;
};

// ============================================================================
// GPS MAP-MATCHING (ROAD SNAPPING) ENGINE
// ============================================================================
// OSRM Map Matching Configuration (Configurable via environment variables)
const OSRM_MATCH_URL = process.env.OSRM_MATCH_URL || "https://router.project-osrm.org/match/v1/driving";
const OSRM_NEAREST_URL = process.env.OSRM_NEAREST_URL || "https://router.project-osrm.org/nearest/v1/driving";
const OSRM_CONFIDENCE_THRESHOLD = Number(process.env.OSRM_CONFIDENCE_THRESHOLD) || 0.50;
const OSRM_MAX_SNAP_DISTANCE_METERS = Number(process.env.OSRM_MAX_SNAP_DISTANCE_METERS) || 40.0;
const OSRM_TIMEOUT_MS = Number(process.env.OSRM_TIMEOUT_MS) || 2500;
const OSRM_THROTTLE_MS = Number(process.env.OSRM_THROTTLE_MS) || 3000;

// Per-vehicle sliding GPS buffer and synchronization state
const vehicleGpsBuffers = new Map();

/**
 * Calculates great-circle distance between two coordinates in meters.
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
 * Snaps a single GPS point to the nearest road using OSRM Nearest API.
 * Used for initial vehicle pings, stationary pings, and fallback when trajectory matching fails.
 */
async function snapSinglePoint(vehicleId, rawPoint) {
    try {
        const nearestUrl = `${OSRM_NEAREST_URL}/${rawPoint.longitude},${rawPoint.latitude}?number=1`;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);
        const res = await fetch(nearestUrl, { signal: controller.signal });
        clearTimeout(timeout);

        if (!res.ok) {
            console.warn(`[MapMatching] Vehicle ${vehicleId}: OSRM Nearest HTTP error (${res.status}). Broadcasting raw GPS.`);
            return null;
        }

        const data = await res.json();
        if (data.code === "Ok" && data.waypoints && data.waypoints.length > 0) {
            const wp = data.waypoints[0];
            const snapDist = typeof wp.distance === "number" ? wp.distance : 0;
            if (snapDist <= OSRM_MAX_SNAP_DISTANCE_METERS) {
                const matchedResult = {
                    latitude: Number(wp.location[1].toFixed(7)),
                    longitude: Number(wp.location[0].toFixed(7)),
                    road_name: wp.name || "Road",
                    confidence: 1.0,
                    distance_meters: Number(snapDist.toFixed(1))
                };
                console.log(`[MapMatching] Vehicle ${vehicleId}: Single-point snap SUCCESS! Road: "${matchedResult.road_name}", snap distance: ${matchedResult.distance_meters}m.`);
                return matchedResult;
            } else {
                console.log(`[MapMatching] Vehicle ${vehicleId}: Single-point snap REJECTED (snap distance ${snapDist.toFixed(1)}m > ${OSRM_MAX_SNAP_DISTANCE_METERS}m limit). Broadcasting raw GPS.`);
            }
        } else {
            console.log(`[MapMatching] Vehicle ${vehicleId}: OSRM Nearest returned code "${data.code}". Broadcasting raw GPS.`);
        }
    } catch (err) {
        console.warn(`[MapMatching] Vehicle ${vehicleId}: OSRM Nearest request failed (${err.message}). Broadcasting raw GPS.`);
    }
    return null;
}

/**
 * Matches incoming GPS positions to the road network using OSRM Match API
 * with single-point Nearest fallback, sliding window, throttling, confidence gating,
 * distance gating, staleness detection, and teleportation reset.
 * Never modifies raw coordinates in PostgreSQL.
 */
async function matchGpsToRoad(vehicleId, rawPoint) {
    let state = vehicleGpsBuffers.get(vehicleId);
    if (!state) {
        state = {
            points: [],
            lastMatchTime: 0,
            isMatching: false,
            latestPendingPoint: null,
            seqCounter: 0,
            lastProcessedSeq: 0,
            lastValidMatched: null
        };
        vehicleGpsBuffers.set(vehicleId, state);
    }

    state.seqCounter++;
    const currentSeq = state.seqCounter;
    const now = Date.now();
    const prev = state.points[state.points.length - 1];

    // 1. Buffer Staleness & Teleportation Checks
    if (prev) {
        const timeGapMs = now - prev.timestamp;
        if (timeGapMs > 90000) {
            console.log(`[MapMatching] Vehicle ${vehicleId}: Inactivity detected (${Math.round(timeGapMs / 1000)}s gap). Resetting trajectory buffer.`);
            state.points = [];
        } else {
            const jumpDistance = haversineDistanceMeters(
                prev.latitude,
                prev.longitude,
                rawPoint.latitude,
                rawPoint.longitude
            );
            if (jumpDistance > 300) {
                console.log(`[MapMatching] Vehicle ${vehicleId}: Teleportation jump detected (${jumpDistance.toFixed(0)}m > 300m). Resetting trajectory buffer.`);
                state.points = [];
            }
        }
    }

    // 2. Stationary Ping Handling: Coordinates unchanged within ~1m
    const currentPrev = state.points[state.points.length - 1];
    const isStationary =
        currentPrev &&
        Math.abs(currentPrev.latitude - rawPoint.latitude) < 0.00001 &&
        Math.abs(currentPrev.longitude - rawPoint.longitude) < 0.00001;

    if (isStationary) {
        console.log(`[MapMatching] Vehicle ${vehicleId}: Stationary ping (coordinates unchanged). Buffer size: ${state.points.length}/5.`);
        if (state.lastValidMatched) {
            console.log(`[MapMatching] Vehicle ${vehicleId}: Reusing last valid road snap ("${state.lastValidMatched.road_name}").`);
            return state.lastValidMatched;
        }
        // If no prior match exists, snap the stationary position
        const snapped = await snapSinglePoint(vehicleId, rawPoint);
        if (snapped) state.lastValidMatched = snapped;
        return snapped;
    }

    // 3. Append valid moving GPS coordinate to sliding buffer
    state.points.push({
        latitude: rawPoint.latitude,
        longitude: rawPoint.longitude,
        timestamp: now,
        seq: currentSeq
    });

    if (state.points.length > 5) {
        state.points.shift();
    }

    console.log(`[MapMatching] Vehicle ${vehicleId}: Received GPS (${rawPoint.latitude.toFixed(6)}, ${rawPoint.longitude.toFixed(6)}). Buffer size: ${state.points.length}/5.`);

    // 4. Single-point buffer: snap via OSRM Nearest
    if (state.points.length === 1) {
        console.log(`[MapMatching] Vehicle ${vehicleId}: Single point in buffer. Snapping via OSRM Nearest...`);
        const snapped = await snapSinglePoint(vehicleId, rawPoint);
        if (snapped) state.lastValidMatched = snapped;
        return snapped;
    }

    // 5. Concurrency Lock: If an OSRM request is already running, retain latest point
    if (state.isMatching) {
        state.latestPendingPoint = rawPoint;
        console.log(`[MapMatching] Vehicle ${vehicleId}: Matching in progress. Queued latest point, broadcasting raw GPS.`);
        return null;
    }

    // 6. Throttling: Prevent flooding public OSRM demo server
    const elapsed = now - state.lastMatchTime;
    if (elapsed < OSRM_THROTTLE_MS) {
        state.latestPendingPoint = rawPoint;
        console.log(`[MapMatching] Vehicle ${vehicleId}: Throttled (${Math.round((OSRM_THROTTLE_MS - elapsed) / 1000)}s cooldown remaining). Broadcasting raw GPS.`);
        return null;
    }

    state.isMatching = true;
    state.lastMatchTime = now;

    // 7. Multi-point Trajectory Matching via OSRM Match API
    try {
        const coords = state.points.map((p) => `${p.longitude},${p.latitude}`).join(";");
        const url = `${OSRM_MATCH_URL}/${coords}?geometries=geojson&overview=simplified`;
        console.log(`[MapMatching] Vehicle ${vehicleId}: Querying OSRM Match API with ${state.points.length} trajectory points...`);

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), OSRM_TIMEOUT_MS);
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);

        if (!response.ok) {
            console.warn(`[MapMatching] Vehicle ${vehicleId}: OSRM Match HTTP error (status ${response.status}). Falling back to single-point snap...`);
            const fallback = await snapSinglePoint(vehicleId, rawPoint);
            if (fallback) state.lastValidMatched = fallback;
            return fallback;
        }

        const data = await response.json();

        // Prevent older OSRM response from overwriting newer matched position
        if (currentSeq < state.lastProcessedSeq) {
            console.log(`[MapMatching] Vehicle ${vehicleId}: Stale OSRM response discarded (current seq: ${currentSeq} < last: ${state.lastProcessedSeq}).`);
            return null;
        }
        state.lastProcessedSeq = currentSeq;

        if (data.code !== "Ok" || !data.matchings || data.matchings.length === 0) {
            console.log(`[MapMatching] Vehicle ${vehicleId}: OSRM Match returned code "${data.code}". Falling back to single-point snap...`);
            const fallback = await snapSinglePoint(vehicleId, rawPoint);
            if (fallback) state.lastValidMatched = fallback;
            return fallback;
        }

        const lastTracepoint = data.tracepoints && data.tracepoints[data.tracepoints.length - 1];
        if (!lastTracepoint || !lastTracepoint.location) {
            console.log(`[MapMatching] Vehicle ${vehicleId}: No tracepoint found for latest coordinate. Falling back to single-point snap...`);
            const fallback = await snapSinglePoint(vehicleId, rawPoint);
            if (fallback) state.lastValidMatched = fallback;
            return fallback;
        }

        // Check confidence corresponding to the matching segment of this tracepoint
        const matchingIdx = typeof lastTracepoint.matchings_index === "number" ? lastTracepoint.matchings_index : 0;
        const matching = data.matchings[matchingIdx] || data.matchings[0];
        const confidence = typeof matching.confidence === "number" ? matching.confidence : 0;

        // Confidence filter: if trajectory match is weak, fall back to single-point snap
        if (confidence < OSRM_CONFIDENCE_THRESHOLD) {
            console.log(`[MapMatching] Vehicle ${vehicleId}: Trajectory confidence ${(confidence * 100).toFixed(1)}% < ${OSRM_CONFIDENCE_THRESHOLD * 100}% threshold. Falling back to single-point snap...`);
            const fallback = await snapSinglePoint(vehicleId, rawPoint);
            if (fallback) state.lastValidMatched = fallback;
            return fallback;
        }

        const snapDistance = typeof lastTracepoint.distance === "number" ? lastTracepoint.distance : 0;

        // Distance filter: reject jumps farther than allowed threshold (e.g. 40m)
        if (snapDistance > OSRM_MAX_SNAP_DISTANCE_METERS) {
            console.log(`[MapMatching] Vehicle ${vehicleId}: Match snap distance ${snapDistance.toFixed(1)}m > ${OSRM_MAX_SNAP_DISTANCE_METERS}m limit. Falling back to single-point snap...`);
            const fallback = await snapSinglePoint(vehicleId, rawPoint);
            if (fallback) state.lastValidMatched = fallback;
            return fallback;
        }

        const matchedResult = {
            latitude: Number(lastTracepoint.location[1].toFixed(7)),
            longitude: Number(lastTracepoint.location[0].toFixed(7)),
            road_name: lastTracepoint.name || "Matched Road",
            confidence: Number(confidence.toFixed(3)),
            distance_meters: Number(snapDistance.toFixed(1))
        };

        state.lastValidMatched = matchedResult;
        console.log(`[MapMatching] Vehicle ${vehicleId}: Trajectory match SUCCESS! Road: "${matchedResult.road_name}", confidence: ${(confidence * 100).toFixed(1)}%, snap distance: ${matchedResult.distance_meters}m.`);
        return matchedResult;

    } catch (err) {
        console.warn(`[MapMatching] Vehicle ${vehicleId}: OSRM Match request failed (${err.message}). Falling back to single-point snap...`);
        const fallback = await snapSinglePoint(vehicleId, rawPoint);
        if (fallback) state.lastValidMatched = fallback;
        return fallback;
    } finally {
        state.isMatching = false;
        if (state.latestPendingPoint) {
            state.latestPendingPoint = null;
        }
    }
}

// Backward-compatibility alias
const processMapMatching = matchGpsToRoad;

// Get all location records
router.get("/", optionalAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, vehicle_id, user_id, latitude, longitude,
                    speed, heading, recorded_at
             FROM locations
             ORDER BY recorded_at DESC`
        );

        res.json(result.rows);
    } catch (error) {
        console.error("Error fetching locations:", error.message);

        res.status(500).json({
            message: "Failed to fetch locations"
        });
    }
});

// Add a new location
router.post("/", optionalAuth, async (req, res) => {
    try {
        const {
            vehicle_id,
            user_id,
            latitude,
            longitude,
            speed,
            heading
        } = req.body;

        // If user is authenticated as student, block sending location updates
        if (req.user && req.user.role === "student") {
            return res.status(403).json({
                message: "Forbidden: Students are not permitted to send vehicle location updates."
            });
        }

        // At least one tracking target is required
        if (!vehicle_id && !user_id) {
            return res.status(400).json({
                message: "vehicle_id or user_id is required"
            });
        }

        // Validate presence of coordinates
        if (latitude === undefined || longitude === undefined || latitude === null || longitude === null) {
            return res.status(400).json({
                message: "Latitude and longitude are required"
            });
        }

        // Validate coordinate ranges (latitude: -90 to 90, longitude: -180 to 180)
        const latNum = Number(latitude);
        const lonNum = Number(longitude);
        if (isNaN(latNum) || isNaN(lonNum) || latNum < -90 || latNum > 90 || lonNum < -180 || lonNum > 180) {
            return res.status(400).json({
                message: "Invalid coordinates: latitude must be between -90 and 90, longitude between -180 and 180"
            });
        }

        // Validate vehicle existence and update status
        if (vehicle_id) {
            const vIdNum = Number(vehicle_id);
            if (isNaN(vIdNum) || vIdNum <= 0) {
                return res.status(400).json({
                    message: "Invalid vehicle_id: must be a positive integer"
                });
            }

            const vehicleCheck = await pool.query(
                "SELECT id, status, driver_id, vehicle_number FROM vehicles WHERE id = $1",
                [vIdNum]
            );

            if (vehicleCheck.rows.length === 0) {
                console.warn(`[LocationAPI] Rejected: Vehicle with ID ${vehicle_id} does not exist`);
                return res.status(404).json({
                    message: `Vehicle with ID ${vehicle_id} does not exist`
                });
            }

            // If user is authenticated as driver, ensure this vehicle is assigned to them
            if (req.user && req.user.role === "driver") {
                if (vehicleCheck.rows[0].driver_id !== req.user.id) {
                    return res.status(403).json({
                        message: "Forbidden: Drivers can only send location updates for their assigned vehicle."
                    });
                }
            }

            // Only update to ACTIVE if not manually set to IDLE
            if (vehicleCheck.rows[0].status !== 'IDLE') {
                await pool.query(
                    `UPDATE vehicles
                     SET status = 'ACTIVE'
                     WHERE id = $1`,
                    [vIdNum]
                );
            }
        }

        // Log received raw GPS coordinates (Requirement 9)
        console.log(`[LocationAPI] 📥 Received Raw GPS for Vehicle ${vehicle_id || 'User ' + user_id}: Lat ${latNum.toFixed(6)}, Lon ${lonNum.toFixed(6)} | Speed: ${speed || 0} km/h | Heading: ${heading || 0}°`);

        const result = await pool.query(
            `INSERT INTO locations
             (vehicle_id, user_id, latitude, longitude, speed, heading)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, vehicle_id, user_id, latitude, longitude,
                       speed, heading, recorded_at`,
            [
                vehicle_id || null,
                user_id || null,
                latNum,
                lonNum,
                speed || 0,
                heading || 0
            ]
        );

        // Retrieve current status for the payload
        let currentStatus = "ACTIVE";
        if (vehicle_id) {
            const statusQuery = await pool.query(
                "SELECT status FROM vehicles WHERE id = $1",
                [vehicle_id]
            );
            if (statusQuery.rows.length > 0) {
                currentStatus = statusQuery.rows[0].status;
            }
        }

        // Run road map-matching for vehicle tracking (never touches PostgreSQL raw coordinates)
        let matchedData = null;
        if (vehicle_id) {
            try {
                matchedData = await matchGpsToRoad(vehicle_id, {
                    latitude: latNum,
                    longitude: lonNum
                });
            } catch (err) {
                console.warn(`[MapMatching] Vehicle ${vehicle_id}: Unexpected matching error (${err.message}). Falling back to raw GPS.`);
                matchedData = null;
            }
        }

        // Log whether matching succeeded or failed and matched coordinates (Requirement 9)
        const isMatchedSuccess = matchedData && typeof matchedData.latitude === 'number' && typeof matchedData.longitude === 'number';
        if (isMatchedSuccess) {
            console.log(`[LocationAPI] ✅ Road Match SUCCESS for Vehicle ${vehicle_id}: Snapped to "${matchedData.road_name}" (${matchedData.latitude.toFixed(6)}, ${matchedData.longitude.toFixed(6)}) | Conf: ${Math.round((matchedData.confidence || 0) * 100)}% | Snap Distance: ${matchedData.distance_meters}m`);
        } else {
            console.log(`[LocationAPI] ⚠️ Road Match FALLBACK for Vehicle ${vehicle_id}: Using Raw GPS coordinates (${latNum.toFixed(6)}, ${lonNum.toFixed(6)}) with matched=null`);
        }

        // Calculate live ETA for upcoming stops along the vehicle's assigned route (Phase 5)
        let etaResult = null;
        if (vehicle_id) {
            try {
                etaResult = await etaService.calculateVehicleEta(vehicle_id, {
                    latitude: latNum,
                    longitude: lonNum,
                    matched: matchedData,
                    speed: Number(speed) || 0,
                    status: currentStatus
                });
            } catch (etaErr) {
                console.warn(`[ETAService] Vehicle ${vehicle_id}: ETA calculation failed (${etaErr.message}).`);
                etaResult = null;
            }
        }

        const locationData = {
            ...result.rows[0],
            status: currentStatus,
            matched: matchedData,
            next_stop: etaResult ? etaResult.next_stop : null,
            eta: etaResult ? etaResult.etas : [],
            eta_status: etaResult ? (etaResult.is_paused ? 'PAUSED' : (etaResult.etas && etaResult.etas.length > 0 ? 'AVAILABLE' : 'UNAVAILABLE')) : 'UNAVAILABLE',
            eta_disclaimer: etaResult ? etaResult.disclaimer : null
        };

        // Broadcast coordinates through Socket.IO (Requirement 9)
        const broadcastLat = isMatchedSuccess ? matchedData.latitude : latNum;
        const broadcastLon = isMatchedSuccess ? matchedData.longitude : lonNum;
        console.log(`[LocationAPI] 📡 Socket.IO Broadcast for Vehicle ${vehicle_id}: Lat ${broadcastLat.toFixed(6)}, Lon ${broadcastLon.toFixed(6)} | Mode: ${isMatchedSuccess ? 'MATCHED_ROAD' : 'RAW_GPS'} | Status: ${currentStatus}`);

        // Send the new location to all connected clients
        if (io) {
            io.emit("locationUpdate", locationData);
        }

        res.status(201).json({
            message: "Location recorded successfully",
            location: locationData
        });

    } catch (error) {
        console.error("Error recording location:", error.message);

        res.status(500).json({
            message: "Failed to record location"
        });
    }
});

module.exports = router;
module.exports.setSocketIO = setSocketIO;