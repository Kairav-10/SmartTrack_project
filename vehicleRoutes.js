const express = require("express");
const pool = require("../config/database");
const { authenticateToken, authorizeRoles, optionalAuth } = require("../middleware/authMiddleware");
const etaService = require("../services/etaService");

const router = express.Router();

// 1. Get all vehicles (public / students / drivers / admins)
router.get("/", optionalAuth, async (req, res) => {
    try {
        const { search, status, driver_id, route_id } = req.query;

        let query = `
            SELECT 
                v.id, 
                v.vehicle_number, 
                v.vehicle_type, 
                v.driver_id, 
                u.name AS driver_name,
                v.route_id,
                r.route_name,
                v.status, 
                v.created_at
            FROM vehicles v
            LEFT JOIN users u ON v.driver_id = u.id
            LEFT JOIN routes r ON v.route_id = r.id
            WHERE 1=1
        `;

        const params = [];
        let paramCount = 1;

        if (search && search.trim() !== "") {
            query += ` AND (v.vehicle_number ILIKE $${paramCount} OR v.vehicle_type ILIKE $${paramCount})`;
            params.push(`%${search.trim()}%`);
            paramCount++;
        }

        if (status && status.trim() !== "") {
            query += ` AND UPPER(v.status) = $${paramCount}`;
            params.push(status.trim().toUpperCase());
            paramCount++;
        }

        if (driver_id) {
            query += ` AND v.driver_id = $${paramCount}`;
            params.push(driver_id);
            paramCount++;
        }

        if (route_id) {
            query += ` AND v.route_id = $${paramCount}`;
            params.push(route_id);
            paramCount++;
        }

        query += ` ORDER BY v.id`;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (error) {
        console.error("Error fetching vehicles:", error.message);
        res.status(500).json({ message: "Failed to fetch vehicles" });
    }
});

// 2. Get driver's assigned vehicle (Driver only)
router.get("/driver/assigned-vehicle", authenticateToken, authorizeRoles("driver"), async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT 
                v.id, 
                v.vehicle_number, 
                v.vehicle_type, 
                v.driver_id, 
                u.name AS driver_name,
                v.route_id,
                r.route_name,
                v.status, 
                v.created_at
             FROM vehicles v
             LEFT JOIN users u ON v.driver_id = u.id
             LEFT JOIN routes r ON v.route_id = r.id
             WHERE v.driver_id = $1`,
            [req.user.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: "No vehicle assigned to your driver account." });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error("Error fetching assigned vehicle:", error.message);
        res.status(500).json({ message: "Failed to fetch assigned vehicle" });
    }
});

// 3. Get single vehicle by ID
router.get("/:id", optionalAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(
            `SELECT 
                v.id, 
                v.vehicle_number, 
                v.vehicle_type, 
                v.driver_id, 
                u.name AS driver_name,
                v.route_id,
                r.route_name,
                v.status, 
                v.created_at
             FROM vehicles v
             LEFT JOIN users u ON v.driver_id = u.id
             LEFT JOIN routes r ON v.route_id = r.id
             WHERE v.id = $1`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: `Vehicle with ID ${id} not found` });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error("Error fetching vehicle:", error.message);
        res.status(500).json({ message: "Failed to fetch vehicle details" });
    }
});

// 3.1. Get vehicle ETA predictions (Phase 5)
router.get("/:id/eta", optionalAuth, async (req, res) => {
    try {
        const { id } = req.params;
        const result = await etaService.getVehicleEta(id);
        if (result.error) {
            return res.status(result.status).json({ message: result.message });
        }
        res.json(result.data);
    } catch (error) {
        console.error(`Error fetching ETA for vehicle ${req.params.id}:`, error.message);
        res.status(500).json({ message: "Failed to calculate vehicle ETA" });
    }
});

// 4. Add a new vehicle (Admin only)
router.post("/", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { vehicle_number, vehicle_type, driver_id, route_id } = req.body;

        if (!vehicle_number || !vehicle_type) {
            return res.status(400).json({
                message: "Vehicle number and vehicle type are required"
            });
        }

        const result = await pool.query(
            `INSERT INTO vehicles (vehicle_number, vehicle_type, driver_id, route_id)
             VALUES ($1, $2, $3, $4)
             RETURNING id, vehicle_number, vehicle_type, driver_id, route_id, status, created_at`,
            [vehicle_number.trim(), vehicle_type.trim(), driver_id || null, route_id || null]
        );

        res.status(201).json({
            message: "Vehicle added successfully",
            vehicle: result.rows[0]
        });
    } catch (error) {
        console.error("Error adding vehicle:", error.message);
        res.status(500).json({ message: "Failed to add vehicle" });
    }
});

// 5. Update full vehicle details (Admin only)
router.put("/:id", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { id } = req.params;
        const { vehicle_number, vehicle_type, driver_id, route_id, status } = req.body;

        if (!vehicle_number || !vehicle_type) {
            return res.status(400).json({
                message: "Vehicle number and vehicle type are required"
            });
        }

        const normalizedStatus = status ? status.toUpperCase() : "INACTIVE";

        const result = await pool.query(
            `UPDATE vehicles
             SET vehicle_number = $1, vehicle_type = $2, driver_id = $3, route_id = $4, status = $5
             WHERE id = $6
             RETURNING id, vehicle_number, vehicle_type, driver_id, route_id, status, created_at`,
            [
                vehicle_number.trim(), 
                vehicle_type.trim(), 
                driver_id || null, 
                route_id || null, 
                normalizedStatus, 
                id
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: `Vehicle with ID ${id} not found` });
        }

        res.json({
            message: "Vehicle updated successfully",
            vehicle: result.rows[0]
        });
    } catch (error) {
        console.error("Error updating vehicle:", error.message);
        res.status(500).json({ message: "Failed to update vehicle" });
    }
});

// 6. Update vehicle status (Admin for any vehicle, Driver for assigned vehicle only)
const updateStatusHandler = async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        const allowedStatuses = ["ACTIVE", "IDLE", "OFFLINE", "INACTIVE"];
        if (!status || !allowedStatuses.includes(status.toUpperCase())) {
            return res.status(400).json({
                message: `Invalid status. Allowed values are: ${allowedStatuses.join(", ")}`
            });
        }

        // Fetch vehicle to verify existence and check driver assignment
        const vCheck = await pool.query("SELECT id, driver_id, vehicle_number FROM vehicles WHERE id = $1", [id]);
        if (vCheck.rows.length === 0) {
            return res.status(404).json({ message: `Vehicle with ID ${id} not found` });
        }

        // If authenticated as driver, ensure driver is assigned to this vehicle
        if (req.user && req.user.role === "driver") {
            if (vCheck.rows[0].driver_id !== req.user.id) {
                return res.status(403).json({
                    message: "Forbidden: Drivers can only update the status of their assigned vehicle."
                });
            }
        }

        // If authenticated as student, block status updates
        if (req.user && req.user.role === "student") {
            return res.status(403).json({
                message: "Forbidden: Students are not authorized to modify vehicle status."
            });
        }

        const normalizedStatus = status.toUpperCase();

        const result = await pool.query(
            `UPDATE vehicles
             SET status = $1
             WHERE id = $2
             RETURNING id, vehicle_number, vehicle_type, driver_id, route_id, status, created_at`,
            [normalizedStatus, id]
        );

        res.json({
            message: `Vehicle status updated to ${normalizedStatus}`,
            vehicle: result.rows[0]
        });
    } catch (error) {
        console.error("Error updating vehicle status:", error.message);
        res.status(500).json({ message: "Failed to update vehicle status" });
    }
};

router.put("/:id/status", authenticateToken, updateStatusHandler);
router.patch("/:id/status", authenticateToken, updateStatusHandler);

// 7. Delete a vehicle safely (Admin only)
router.delete("/:id", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const { id } = req.params;

        const checkVehicle = await pool.query("SELECT id FROM vehicles WHERE id = $1", [id]);
        if (checkVehicle.rows.length === 0) {
            return res.status(404).json({ message: `Vehicle with ID ${id} not found` });
        }

        // Delete associated location history first to maintain foreign key integrity
        await pool.query("DELETE FROM locations WHERE vehicle_id = $1", [id]);

        // Delete vehicle
        await pool.query("DELETE FROM vehicles WHERE id = $1", [id]);

        res.json({ message: `Vehicle ${id} deleted successfully` });
    } catch (error) {
        console.error("Error deleting vehicle:", error.message);
        res.status(500).json({ message: "Failed to delete vehicle" });
    }
});

module.exports = router;