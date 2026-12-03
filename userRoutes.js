const express = require("express");
const pool = require("../config/database");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { authenticateToken, authorizeRoles, normalizeRole } = require("../middleware/authMiddleware");

const router = express.Router();

const getJwtSecret = () => process.env.JWT_SECRET || "smarttrack_secure_jwt_secret_default_key";

// Helper to generate JWT token (24-hour expiration)
const generateToken = (user) => {
    return jwt.sign(
        {
            id: user.id,
            name: user.name,
            email: user.email,
            role: normalizeRole(user.role)
        },
        getJwtSecret(),
        { expiresIn: "24h" }
    );
};

// 1. Get all users (Admin only)
router.get("/", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT id, name, email, role, tracking_enabled, created_at FROM users ORDER BY id"
        );
        res.json(result.rows);
    } catch (error) {
        console.error("Error fetching users:", error.message);
        res.status(500).json({ message: "Failed to fetch users" });
    }
});

// 2. Get all drivers (Admin only - for vehicle driver assignment)
router.get("/drivers", authenticateToken, authorizeRoles("admin"), async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, name, email, role, created_at 
             FROM users 
             WHERE LOWER(role) = 'driver' 
             ORDER BY name ASC`
        );
        res.json(result.rows);
    } catch (error) {
        console.error("Error fetching drivers:", error.message);
        res.status(500).json({ message: "Failed to fetch drivers" });
    }
});

// 3. Get current authenticated user profile
router.get("/me", authenticateToken, async (req, res) => {
    try {
        const userRes = await pool.query(
            "SELECT id, name, email, role, tracking_enabled, created_at FROM users WHERE id = $1",
            [req.user.id]
        );

        if (userRes.rows.length === 0) {
            return res.status(404).json({ message: "User not found" });
        }

        const user = userRes.rows[0];
        let assignedVehicle = null;

        // If user is driver, attach their assigned vehicle info
        if (normalizeRole(user.role) === "driver") {
            const vRes = await pool.query(
                `SELECT v.id, v.vehicle_number, v.vehicle_type, v.status, v.route_id, r.route_name
                 FROM vehicles v
                 LEFT JOIN routes r ON v.route_id = r.id
                 WHERE v.driver_id = $1`,
                [user.id]
            );
            if (vRes.rows.length > 0) {
                assignedVehicle = vRes.rows[0];
            }
        }

        res.json({
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: normalizeRole(user.role),
                tracking_enabled: user.tracking_enabled,
                created_at: user.created_at
            },
            assignedVehicle
        });
    } catch (error) {
        console.error("Error fetching user profile:", error.message);
        res.status(500).json({ message: "Failed to fetch user profile" });
    }
});

// 4. Register a new user
router.post("/register", async (req, res) => {
    try {
        const { name, email, password, role } = req.body;

        // Validate required fields
        if (!name || !email || !password || !role) {
            return res.status(400).json({
                message: "Name, email, password, and role are required."
            });
        }

        // Validate email format
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email.trim())) {
            return res.status(400).json({
                message: "Please provide a valid email address."
            });
        }

        // Validate password length
        if (password.length < 6) {
            return res.status(400).json({
                message: "Password must be at least 6 characters long."
            });
        }

        // Validate allowed roles
        const normalizedRole = normalizeRole(role);
        const validRoles = ["admin", "driver", "student"];
        if (!validRoles.includes(normalizedRole)) {
            return res.status(400).json({
                message: `Invalid role. Allowed roles: ${validRoles.join(", ")}`
            });
        }

        // Check if email already exists
        const existingUser = await pool.query(
            "SELECT id FROM users WHERE LOWER(email) = LOWER($1)",
            [email.trim()]
        );

        if (existingUser.rows.length > 0) {
            return res.status(409).json({
                message: "Email is already registered. Please login instead."
            });
        }

        // Hash password securely with bcrypt
        const hashedPassword = await bcrypt.hash(password, 10);

        // Insert new user
        const result = await pool.query(
            `INSERT INTO users (name, email, password, role)
             VALUES ($1, $2, $3, $4)
             RETURNING id, name, email, role, tracking_enabled, created_at`,
            [name.trim(), email.trim().toLowerCase(), hashedPassword, normalizedRole]
        );

        const newUser = result.rows[0];
        const token = generateToken(newUser);

        res.status(201).json({
            message: "User registered successfully",
            token,
            user: {
                id: newUser.id,
                name: newUser.name,
                email: newUser.email,
                role: normalizedRole,
                tracking_enabled: newUser.tracking_enabled,
                created_at: newUser.created_at
            }
        });

    } catch (error) {
        console.error("Registration error:", error.message);
        res.status(500).json({ message: "Failed to register user" });
    }
});

// 5. User Login
router.post("/login", async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                message: "Email and password are required."
            });
        }

        // Find user by email (case-insensitive)
        const result = await pool.query(
            "SELECT * FROM users WHERE LOWER(email) = LOWER($1)",
            [email.trim()]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({
                message: "Invalid email or password."
            });
        }

        const user = result.rows[0];

        // Verify password with bcrypt
        const passwordMatch = await bcrypt.compare(password, user.password);

        if (!passwordMatch) {
            return res.status(401).json({
                message: "Invalid email or password."
            });
        }

        const normalizedRole = normalizeRole(user.role);
        const token = generateToken({
            ...user,
            role: normalizedRole
        });

        // Fetch driver assigned vehicle if role is driver
        let assignedVehicle = null;
        if (normalizedRole === "driver") {
            const vRes = await pool.query(
                `SELECT v.id, v.vehicle_number, v.vehicle_type, v.status, v.route_id, r.route_name
                 FROM vehicles v
                 LEFT JOIN routes r ON v.route_id = r.id
                 WHERE v.driver_id = $1`,
                [user.id]
            );
            if (vRes.rows.length > 0) {
                assignedVehicle = vRes.rows[0];
            }
        }

        res.json({
            message: "Login successful",
            token,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: normalizedRole,
                tracking_enabled: user.tracking_enabled
            },
            assignedVehicle
        });

    } catch (error) {
        console.error("Login error:", error.message);
        res.status(500).json({ message: "Login failed" });
    }
});

module.exports = router;