const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const http = require("http");
const { Server } = require("socket.io");


const path = require("path");

const pool = require("./config/database");
const userRoutes = require("./routes/userRoutes");
const vehicleRoutes = require("./routes/vehicleRoutes");
const locationRoutes = require("./routes/locationRoutes");
const routeRoutes = require("./routes/routeRoutes");

dotenv.config();

const app = express();
const server = http.createServer(app);

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "../web")));

app.use("/api/users", userRoutes);
app.use("/api/vehicles", vehicleRoutes);
app.use("/api/routes", routeRoutes);


const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// Connect Socket.IO with location routes
locationRoutes.setSocketIO(io);

// Location routes
app.use("/api/locations", locationRoutes);

// Middleware
app.use(cors());
app.use(express.json());

// Serve static web dashboard
// index.html is served automatically at http://localhost:5000

// Socket.IO connection
io.on("connection", (socket) => {
    console.log("Client connected:", socket.id);

    socket.on("disconnect", () => {
        console.log("Client disconnected:", socket.id);
    });
});

// Automatic OFFLINE detection (runs every 30 seconds)
// Marks vehicles OFFLINE if no location update in last 5 minutes (preserves IDLE vehicles)
const checkOfflineVehicles = async () => {
    try {
        await pool.query(`
            UPDATE vehicles
            SET status = 'OFFLINE'
            WHERE status != 'IDLE'
              AND id IN (
                  SELECT v.id
                  FROM vehicles v
                  LEFT JOIN (
                      SELECT vehicle_id, MAX(recorded_at) AS last_recorded
                      FROM locations
                      GROUP BY vehicle_id
                  ) l ON v.id = l.vehicle_id
                  WHERE l.last_recorded IS NULL
                     OR l.last_recorded < NOW() - INTERVAL '5 minutes'
              )
              AND status != 'OFFLINE'
        `);
    } catch (err) {
        console.error("Error checking offline vehicles:", err.message);
    }
};

// Run initial check and set periodic interval
checkOfflineVehicles();
setInterval(checkOfflineVehicles, 30000);

pool.query("SELECT NOW()", (err, result) => {
    if (err) {
        console.error("Database connection failed:", err.message);
    } else {
        console.log("Database connected successfully!");
        console.log("Database time:", result.rows[0].now);
    }
});

// Server
const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});