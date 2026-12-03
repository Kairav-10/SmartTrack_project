const jwt = require("jsonwebtoken");

// Helper to normalize role names (e.g. 'administrator' -> 'admin')
const normalizeRole = (role) => {
    if (!role) return "";
    const r = role.toString().trim().toLowerCase();
    if (r === "administrator") return "admin";
    return r;
};

// Middleware: Authenticate JWT Token
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers["authorization"] || req.headers["Authorization"];
    const token = authHeader && authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : null;

    if (!token) {
        return res.status(401).json({
            message: "Access denied. Authentication token required."
        });
    }

    const secret = process.env.JWT_SECRET || "smarttrack_secure_jwt_secret_default_key";

    jwt.verify(token, secret, (err, decoded) => {
        if (err) {
            if (err.name === "TokenExpiredError") {
                return res.status(401).json({
                    message: "Session expired. Please log in again."
                });
            }
            return res.status(403).json({
                message: "Invalid authentication token."
            });
        }

        req.user = {
            ...decoded,
            role: normalizeRole(decoded.role)
        };
        next();
    });
};

// Middleware: Optional Authentication (attaches req.user if token is present, does not block if absent)
const optionalAuth = (req, res, next) => {
    const authHeader = req.headers["authorization"] || req.headers["Authorization"];
    const token = authHeader && authHeader.startsWith("Bearer ") ? authHeader.split(" ")[1] : null;

    if (!token) {
        req.user = null;
        return next();
    }

    const secret = process.env.JWT_SECRET || "smarttrack_secure_jwt_secret_default_key";

    jwt.verify(token, secret, (err, decoded) => {
        if (!err && decoded) {
            req.user = {
                ...decoded,
                role: normalizeRole(decoded.role)
            };
        } else {
            req.user = null;
        }
        next();
    });
};

// Middleware: Authorize by Roles
const authorizeRoles = (...roles) => {
    const allowedRoles = roles.map(normalizeRole);

    return (req, res, next) => {
        if (!req.user || !req.user.role) {
            return res.status(401).json({
                message: "Access denied. Authentication required."
            });
        }

        const userRole = normalizeRole(req.user.role);

        if (!allowedRoles.includes(userRole)) {
            return res.status(403).json({
                message: `Forbidden: Access restricted to [${roles.join(", ")}]. Your role is '${req.user.role}'.`
            });
        }

        next();
    };
};

module.exports = {
    normalizeRole,
    authenticateToken,
    optionalAuth,
    authorizeRoles
};
