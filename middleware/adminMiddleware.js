const pool = require("../db");

// Resolve the role from MySQL on every protected request so JWT or browser data
// cannot grant or preserve admin access after a role change.
module.exports = async function adminMiddleware(req, res, next) {
    const userId = Number(req.user?.id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
        return res.status(401).json({ status: "error", message: "Invalid authenticated user." });
    }

    try {
        const [users] = await pool.query("SELECT role FROM users WHERE id = ?", [userId]);
        if (!users.length) return res.status(401).json({ status: "error", message: "Account is no longer available." });
        if (!["admin", "manager", "super_admin"].includes(users[0].role)) return res.status(403).json({ status: "error", message: "Admin access required." });
        req.user.role = users[0].role;
        return next();
    } catch (error) {
        console.error("Admin authorization error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not verify admin permissions." });
    }
};
