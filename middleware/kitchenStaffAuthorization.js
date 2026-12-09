const pool = require("../db");
const { ADMIN_STAFF_MANAGEMENT_PERMISSION } = require("../services/kitchenStaffPolicy");

async function requireKitchenStaffManager(req, res, next) {
    if (req.user?.role === "super_admin") return next();
    if (req.user?.role !== "admin") return res.status(403).json({ status: "error", message: "Kitchen Staff management access required." });
    try {
        const [rows] = await pool.query(
            "SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = ? LIMIT 1",
            [req.user.id, ADMIN_STAFF_MANAGEMENT_PERMISSION.key],
        );
        if (rows[0]?.is_allowed === 1 || rows[0]?.is_allowed === true) return next();
        return res.status(403).json({ status: "error", code: "KITCHEN_STAFF_FORBIDDEN", message: "You are not authorized to manage Kitchen Staff." });
    } catch (error) {
        console.error("Kitchen Staff manager authorization error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not verify Kitchen Staff permissions." });
    }
}

function requireKitchenPermission(permissionKey) {
    return async function kitchenPermissionMiddleware(req, res, next) {
        if (req.user?.role !== "kitchen_staff") {
            return res.status(403).json({ status: "error", code: "KITCHEN_STAFF_REQUIRED", message: "Kitchen Staff access required." });
        }
        try {
            const [rows] = await pool.query(
                `SELECT is_allowed FROM user_permission_assignments
                 WHERE user_id = ? AND permission_key = ? LIMIT 1`,
                [req.user.id, permissionKey],
            );
            if (rows[0]?.is_allowed === 1 || rows[0]?.is_allowed === true) return next();
            return res.status(403).json({ status: "error", code: "KITCHEN_PERMISSION_REQUIRED", message: "You do not have permission to perform this kitchen operation." });
        } catch (error) {
            console.error("Kitchen Staff permission lookup error:", error.code || error.message);
            return res.status(500).json({ status: "error", message: "Could not verify kitchen permissions." });
        }
    };
}

module.exports = { requireKitchenPermission, requireKitchenStaffManager };
