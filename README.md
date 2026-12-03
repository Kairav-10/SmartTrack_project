# SmartTrack_project
# SmartTrack – Real-Time College Transportation and Location Tracking System

SmartTrack is a web-based college transportation tracking and management system designed to monitor college vehicles in real time. It provides a centralized platform for managing vehicles, routes, bus stops and GPS location updates through an interactive dashboard.

The system uses GPS-based tracking, real-time communication and map visualization to help authorized users monitor transportation activities more efficiently. It aims to improve the accessibility of vehicle information and provide better visibility into college transportation operations.

## Key Features

- **User Authentication and Role Management:** Supports Administrator, Driver and Student roles with role-based access.
- **Vehicle Management:** Maintains vehicle records and operational statuses such as ACTIVE, IDLE and OFFLINE.
- **Route Management:** Allows administrators to manage transportation routes and their associated bus stops.
- **Bus Stop Management:** Stores stop names, geographical coordinates and stop sequence.
- **Real-Time GPS Tracking:** Receives and stores vehicle location updates.
- **Live Map Visualization:** Displays vehicle positions, route paths and bus stop markers using an interactive map.
- **Real-Time Communication:** Uses Socket.IO to distribute live location and vehicle updates to connected dashboard clients.
- **Approximate ETA:** Provides estimated arrival information using available vehicle location and route data.
- **GPS Simulation:** Supports development and testing through simulated vehicle location updates.

## Technology Stack

### Frontend
- HTML
- CSS
- JavaScript
- Leaflet.js

### Backend
- Node.js
- Express.js
- Socket.IO
- OSRM (routing and map-matching support)

### Database
- PostgreSQL
- SQL

### Development and Testing Tools
- Visual Studio Code
- Postman
- Google Chrome

## System Architecture

SmartTrack follows a client-server architecture. The web dashboard communicates with the Node.js and Express.js backend through REST APIs. PostgreSQL stores application data, while Socket.IO enables real-time updates between the backend and connected dashboard clients.

Leaflet.js provides map visualization, and OSRM supports route-related operations.

## Project Status

SmartTrack is currently a **working development prototype** focused on web-based college vehicle tracking and transportation management.

Implemented modules include authentication, role management, vehicle management, route and bus stop management, GPS location storage, live dashboard updates and approximate ETA services.

## Future Enhancements

- Flutter-based mobile applications for Android and iOS.
- Dedicated driver and student mobile interfaces.
- Secure personal live-location sharing with explicit user consent.
- Improved GPS accuracy and automatic vehicle status verification.
- Enhanced ETA prediction using historical transportation data.
- Push notifications for approaching buses and delays.
- Geofencing and route optimization.
- Production deployment with enhanced security and scalability.

## Project Objective

The primary objective of SmartTrack is to develop a centralized and accessible transportation tracking platform that makes college vehicle monitoring more convenient through real-time location updates, route visualization and transportation management features.

---

**Project Type:** Academic Major Project – BCA Semester 5  
**Project Name:** SmartTrack  
**Domain:** Web Development | Real-Time GPS Tracking | Transportation Management
