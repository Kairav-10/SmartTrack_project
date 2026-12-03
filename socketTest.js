const { io } = require("socket.io-client");

const socket = io("http://localhost:5000");

socket.on("connect", () => {
    console.log("Connected to Socket.IO server!");
    console.log("Socket ID:", socket.id);
});

socket.on("locationUpdate", (location) => {
    console.log("📍 New location received:");
    console.log(location);
});

socket.on("disconnect", () => {
    console.log("Disconnected from server");
});