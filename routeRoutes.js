const express = require("express");
const pool = require("../config/database");
const { authenticateToken, authorizeRoles, optionalAuth } = require("../middleware/authMiddleware");
const etaService = require("../services/etaService");

const router = express.Router();

// Helper to validate coordinate range
const isValidCoordinate = (lat, lng) => {
    const latitude = Number(lat);
    const longitude = Number(lng);
    if (isNaN(latitude) || latitude < -90 || latitude > 90) return false;
    if (isNaN(longitude) || longitude < -180 || longitude > 180) return false;
    return true;
};

// ============================================================================
// ROUTES ENDPOINTS
// ============================================================================

// 1. Get all routes (accessible to students, drivers, admins, public)
router.get("/", optionalAuth, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                r.id, 
                r.route_name, 
                r.description, 
                r.created_at,
                COUNT(DISTINCT s.id)::int AS stop_count,
                COUNT(DISTINCT v.id)::int AS vehicle_count
            FROM routes r
            LEFT JOIN bus_stops s ON r.id = s.route_id
            LEFT JOIN vehicles v ON r.id = v.route_id
            GROUP BY r.id
            ORDER BY r.id
        `);
        res.json(result.rows);
    } catch (error) {
        console.error("Error fetching routes:", error.message);
        res.status(500).json({ message: "Failed to fetch routes" });
    }
});

// 2. Get single route with its bus stops and assigned vehicles
router.get("/:id", optionalAuth, async (req, res) => {
    try {
        const { id } = req.params;

        const routeResult = await pool.query(
            "SELECT id, route_name, description, created_at FROM routes WHERE id = $1",
            [id]
        );

        if (routeResult.rows.length === 0) {
            return res.status(404).json({ message: `Route with ID ${id} not found` });
        }

        const stopsResult = await pool.query(
            `SELECT id, route_id, stop_name, latitude, longitude, stop_order, COALESCE(stop_type, 'pickup') AS stop_type, created_at
             FROM bus_stops
             WHERE route_id = $1
             ORDER BY stop_order ASC`,
            [id]
        );

        const vehiclesResult = await pool.query(
            `SELECT id, vehicle_number, vehicle_type, status, driver_id
             FROM vehicles
             WHERE route_id = $1
             ORDER BY id`,
            [id]
        );

        res.json({
            route: routeResult.rows[0],
            stops: stopsResult.rows,
            vehicles: vehiclesResult.rows
        });
    } catch (error) {
        console.error("Error fetching route details:", error.message);
        res.status(500).json({ message: "Failed to fetch route details" });
    }
});

// 3. Create a new route (Admin only)
router.post("/", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { route_name, description } = req.body;

        if (!route_name || route_name.trim() === "") {
            return res.status(400).json({ message: "Route name is required" });
        }

        const result = await pool.query(
            `INSERT INTO routes (route_name, description)
             VALUES ($1, $2)
             RETURNING id, route_name, description, created_at`,
            [route_name.trim(), description ? description.trim() : null]
        );

        res.status(201).json({
            message: "Route created successfully",
            route: result.rows[0]
        });
    } catch (error) {
        console.error("Error creating route:", error.message);
        res.status(500).json({ message: "Failed to create route" });
    }
});

// 4. Update route (Admin only)
router.put("/:id", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { id } = req.params;
        const { route_name, description } = req.body;

        if (!route_name || route_name.trim() === "") {
            return res.status(400).json({ message: "Route name is required" });
        }

        const result = await pool.query(
            `UPDATE routes
             SET route_name = $1, description = $2
             WHERE id = $3
             RETURNING id, route_name, description, created_at`,
            [route_name.trim(), description ? description.trim() : null, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: `Route with ID ${id} not found` });
        }

        res.json({
            message: "Route updated successfully",
            route: result.rows[0]
        });
    } catch (error) {
        console.error("Error updating route:", error.message);
        res.status(500).json({ message: "Failed to update route" });
    }
});

// 5. Delete route (Admin only - safely unassigns vehicles and deletes associated bus stops)
router.delete("/:id", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { id } = req.params;

        const checkRoute = await pool.query("SELECT id FROM routes WHERE id = $1", [id]);
        if (checkRoute.rows.length === 0) {
            return res.status(404).json({ message: `Route with ID ${id} not found` });
        }

        // Unassign vehicles pointing to this route
        await pool.query("UPDATE vehicles SET route_id = NULL WHERE route_id = $1", [id]);

        // Delete associated stops
        await pool.query("DELETE FROM bus_stops WHERE route_id = $1", [id]);

        // Delete route
        await pool.query("DELETE FROM routes WHERE id = $1", [id]);

        res.json({ message: `Route ${id} deleted successfully` });
    } catch (error) {
        console.error("Error deleting route:", error.message);
        res.status(500).json({ message: "Failed to delete route" });
    }
});

// ============================================================================
// BUS STOPS ENDPOINTS
// ============================================================================

// 6. Get stops for a route (accessible to all)
router.get("/:routeId/stops", optionalAuth, async (req, res) => {
    try {
        const { routeId } = req.params;
        const result = await pool.query(
            `SELECT id, route_id, stop_name, latitude, longitude, stop_order, COALESCE(stop_type, 'pickup') AS stop_type, created_at
             FROM bus_stops
             WHERE route_id = $1
             ORDER BY stop_order ASC`,
            [routeId]
        );
        res.json(result.rows);
    } catch (error) {
        console.error("Error fetching bus stops:", error.message);
        res.status(500).json({ message: "Failed to fetch bus stops" });
    }
});

// 6.1. Get route ETAs and stop arrivals (Phase 5)
router.get("/:routeId/eta", optionalAuth, async (req, res) => {
    try {
        const { routeId } = req.params;
        const result = await etaService.getRouteEta(routeId);
        if (result.error) {
            return res.status(result.status).json({ message: result.message });
        }
        res.json(result.data);
    } catch (error) {
        console.error(`Error fetching ETA for route ${req.params.routeId}:`, error.message);
        res.status(500).json({ message: "Failed to calculate route ETAs" });
    }
});

// 7. Add bus stop to a route (Admin only)
router.post("/:routeId/stops", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { routeId } = req.params;
        const { stop_name, latitude, longitude, stop_order, stop_type } = req.body;

        if (!stop_name || stop_name.trim() === "") {
            return res.status(400).json({ message: "Stop name is required" });
        }

        if (latitude === undefined || longitude === undefined || !isValidCoordinate(latitude, longitude)) {
            return res.status(400).json({
                message: "Valid latitude (-90 to 90) and longitude (-180 to 180) are required"
            });
        }

        const routeCheck = await pool.query("SELECT id FROM routes WHERE id = $1", [routeId]);
        if (routeCheck.rows.length === 0) {
            return res.status(404).json({ message: `Route with ID ${routeId} not found` });
        }

        // Determine stop_order if not provided
        let order = Number(stop_order);
        if (isNaN(order) || order <= 0) {
            const maxOrderRes = await pool.query(
                "SELECT COALESCE(MAX(stop_order), 0) + 1 AS next_order FROM bus_stops WHERE route_id = $1",
                [routeId]
            );
            order = maxOrderRes.rows[0].next_order;
        }

        const type = stop_type ? String(stop_type).trim().toLowerCase() : "pickup";

        const result = await pool.query(
            `INSERT INTO bus_stops (route_id, stop_name, latitude, longitude, stop_order, stop_type)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, route_id, stop_name, latitude, longitude, stop_order, stop_type, created_at`,
            [routeId, stop_name.trim(), Number(latitude), Number(longitude), order, type]
        );

        res.status(201).json({
            message: "Bus stop added successfully",
            stop: result.rows[0]
        });
    } catch (error) {
        console.error("Error adding bus stop:", error.message);
        res.status(500).json({ message: "Failed to add bus stop" });
    }
});

// 8. Update a bus stop (Admin only)
router.put("/stops/:stopId", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { stopId } = req.params;
        const { stop_name, latitude, longitude, stop_order, stop_type } = req.body;

        if (!stop_name || stop_name.trim() === "") {
            return res.status(400).json({ message: "Stop name is required" });
        }

        if (latitude === undefined || longitude === undefined || !isValidCoordinate(latitude, longitude)) {
            return res.status(400).json({
                message: "Valid latitude (-90 to 90) and longitude (-180 to 180) are required"
            });
        }

        const type = stop_type ? String(stop_type).trim().toLowerCase() : null;

        const result = await pool.query(
            `UPDATE bus_stops
             SET stop_name = $1, latitude = $2, longitude = $3, stop_order = $4,
                 stop_type = COALESCE($5, stop_type, 'pickup')
             WHERE id = $6
             RETURNING id, route_id, stop_name, latitude, longitude, stop_order, stop_type, created_at`,
            [stop_name.trim(), Number(latitude), Number(longitude), Number(stop_order) || 1, type, stopId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: `Bus stop with ID ${stopId} not found` });
        }

        res.json({
            message: "Bus stop updated successfully",
            stop: result.rows[0]
        });
    } catch (error) {
        console.error("Error updating bus stop:", error.message);
        res.status(500).json({ message: "Failed to update bus stop" });
    }
});

// 9. Delete a bus stop (Admin only)
router.delete("/stops/:stopId", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { stopId } = req.params;
        const result = await pool.query(
            "DELETE FROM bus_stops WHERE id = $1 RETURNING id",
            [stopId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: `Bus stop with ID ${stopId} not found` });
        }

        res.json({ message: `Bus stop ${stopId} deleted successfully` });
    } catch (error) {
        console.error("Error deleting bus stop:", error.message);
        res.status(500).json({ message: "Failed to delete bus stop" });
    }
});

module.exports = router;
