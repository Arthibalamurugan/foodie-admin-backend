const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
require("dotenv").config();
const { readTrustProxy } = require("./middleware/authRateLimit");
const authRoutes = require("./routes/authRoutes");
const adminRoutes = require("./routes/adminRoutes");
const adminImageRoutes = require("./routes/adminImageRoutes");
const homepageImageRoutes = require("./routes/homepageImageRoutes");
const comboImageRoutes = require("./routes/comboImageRoutes");
const businessRoutes = require("./routes/businessRoutes");
const kitchenStaffRoutes = require("./routes/kitchenStaffRoutes");
const kitchenRoutes = require("./routes/kitchenRoutes");
const pool = require("./db");
const authMiddleware = require("./middleware/authMiddleware");
const adminMiddleware = require("./middleware/adminMiddleware");
const managerAuthorization = require("./middleware/managerAuthorization");

const app = express();
app.set("trust proxy", readTrustProxy(process.env.TRUST_PROXY));
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
const allowedOrigins = new Set(
    (process.env.CORS_ORIGINS || "http://localhost:5174")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
);

app.use(cors({
    origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) return callback(null, true);
        return callback(new Error("Origin is not allowed by admin API CORS policy."));
    },
}));
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => res.send("Foodie admin API is running."));
app.get("/api/health", (_req, res) => res.json({ status: "success", message: "Foodie admin API is working." }));
app.get("/api/db-test", async (_req, res) => {
    try {
        const [rows] = await pool.query("SELECT 1 AS result");
        return res.json({ status: "success", message: "MySQL connection successful.", databaseResult: rows[0].result });
    } catch (error) {
        console.error("Database connection error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "MySQL connection failed." });
    }
});

app.use("/api/auth", authRoutes);
app.use("/api/kitchen", kitchenRoutes);
app.use("/api/admin/food-images", authMiddleware, adminMiddleware, managerAuthorization, adminImageRoutes);
app.use("/api/admin/homepage-images", authMiddleware, adminMiddleware, managerAuthorization, homepageImageRoutes);
app.use("/api/admin/combo-images", authMiddleware, adminMiddleware, managerAuthorization, comboImageRoutes);
app.use("/api/admin/business", authMiddleware, adminMiddleware, managerAuthorization, businessRoutes);
app.use("/api/admin/kitchen-staff", authMiddleware, adminMiddleware, kitchenStaffRoutes);
app.use("/api/admin", adminRoutes);

const PORT = Number(process.env.PORT) || 5001;
app.listen(PORT, () => console.log(`Foodie admin API running on port ${PORT}`));
