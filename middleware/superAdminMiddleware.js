const pool = require("../db");

module.exports = async function superAdminMiddleware(req, res, next) {
    const userId = Number(req.user?.id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
        return res.status(401).json({ status: "error", message: "Invalid authenticated user." });
    }
    try {
        const [users] = await pool.query("SELECT role FROM users WHERE id = ?", [userId]);
        if (!users.length) return res.status(401).json({ status: "error", message: "Account is no longer available." });
        if (users[0].role !== "super_admin") return res.status(403).json({ status: "error", message: "Super Admin access required." });
        req.user.role = users[0].role;
        return next();
    } catch (error) {
        console.error("Super Admin authorization error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not verify Super Admin permissions." });
    }
};

