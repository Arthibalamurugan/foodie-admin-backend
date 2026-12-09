const pool = require("../db");
const { DEFAULT_MANAGER_PERMISSIONS, resolveManagerPermission } = require("../services/managerPermissionPolicy");

async function managerAuthorization(req, res, next) {
    const role = req.user?.role;
    if (role === "super_admin") return next();
    if (!["admin", "manager"].includes(role)) return res.status(403).json({ status: "error", message: "Admin access required." });

    const permission = resolveManagerPermission(req);
    if (!permission) return res.status(403).json({ status: "error", code: "MANAGER_ROUTE_FORBIDDEN", message: "This operation is not available to Managers." });
    try {
        const [rows] = await pool.query(
            "SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = ? LIMIT 1",
            [req.user.id, permission],
        );
        let allowed = rows.length
            ? rows[0].is_allowed === 1 || rows[0].is_allowed === true
            : DEFAULT_MANAGER_PERMISSIONS.includes(permission);
        // Managing page content includes read access so Managers can load the page they are allowed to edit.
        if (!allowed && permission === "homepage.view") {
            const [manageRows] = await pool.query(
                "SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = 'homepage.manage' LIMIT 1",
                [req.user.id],
            );
            allowed = manageRows.length
                ? manageRows[0].is_allowed === 1 || manageRows[0].is_allowed === true
                : DEFAULT_MANAGER_PERMISSIONS.includes("homepage.manage");
        }
        if (!allowed) return res.status(403).json({ status: "error", code: "MANAGER_PERMISSION_REQUIRED", message: "You do not have permission to perform this operation." });

        if (req.method === "PUT" && /^\/foods\/\d+$/.test(req.path) && Object.hasOwn(req.body || {}, "price")) {
            const [priceRows] = await pool.query(
                "SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = 'foods.update_price' LIMIT 1",
                [req.user.id],
            );
            const canChangePrice = priceRows.length
                ? priceRows[0].is_allowed === 1 || priceRows[0].is_allowed === true
                : DEFAULT_MANAGER_PERMISSIONS.includes("foods.update_price");
            if (!canChangePrice) return res.status(403).json({ status: "error", code: "MANAGER_PERMISSION_REQUIRED", message: "You do not have permission to change food prices." });
        }
        req.managerPermission = permission;
        return next();
    } catch (error) {
        console.error("Manager authorization error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not verify Manager permissions." });
    }
}

module.exports = managerAuthorization;
