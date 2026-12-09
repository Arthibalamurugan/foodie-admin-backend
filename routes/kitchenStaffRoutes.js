const express = require("express");
const bcrypt = require("bcrypt");
const pool = require("../db");
const superAdminMiddleware = require("../middleware/superAdminMiddleware");
const { requireKitchenStaffManager } = require("../middleware/kitchenStaffAuthorization");
const { recordKitchenStaffActivity } = require("../services/kitchenStaffActivity");
const {
    ADMIN_STAFF_MANAGEMENT_PERMISSION,
    KITCHEN_PERMISSIONS,
    isValidStaffEmail,
    permissionMapForPreset,
    validateKitchenPassword,
    validatePermissionSelection,
} = require("../services/kitchenStaffPolicy");

const router = express.Router();
const STAFF_FIELDS = "id, name, email, role, account_status, must_change_password, created_at, last_login_at";

function parseStaffId(value) {
    return /^[1-9]\d*$/.test(String(value)) ? Number(value) : null;
}

function parseDate(value) {
    if (!value) return null;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? false : value;
}

function staffNotFound(res) {
    return res.status(404).json({ status: "error", message: "Kitchen Staff account not found." });
}

async function getKitchenStaff(staffId, connection = pool) {
    const [rows] = await connection.query(`SELECT ${STAFF_FIELDS} FROM users WHERE id = ? AND role = 'kitchen_staff' LIMIT 1`, [staffId]);
    return rows[0] || null;
}

async function writeProfileActivity(connection, actorUserId, staffId, action, details) {
    await recordKitchenStaffActivity({ connection, actorUserId, staffId, action, details });
}

router.get("/access", async (req, res) => {
    if (req.user.role === "super_admin") return res.json({ status: "success", canManage: true });
    try {
        const [rows] = await pool.query(
            "SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = ? LIMIT 1",
            [req.user.id, ADMIN_STAFF_MANAGEMENT_PERMISSION.key],
        );
        return res.json({ status: "success", canManage: rows[0]?.is_allowed === 1 || rows[0]?.is_allowed === true });
    } catch (error) {
        console.error("Kitchen Staff access lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not check Kitchen Staff access." });
    }
});

router.get("/admin-access", superAdminMiddleware, async (_req, res) => {
    try {
        const [admins] = await pool.query(
            `SELECT u.id, u.name, u.email, u.account_status,
                    COALESCE(p.is_allowed, 0) AS can_manage_kitchen_staff
             FROM users u LEFT JOIN user_permission_assignments p
               ON p.user_id = u.id AND p.permission_key = ?
             WHERE u.role = 'admin' ORDER BY u.name, u.id`,
            [ADMIN_STAFF_MANAGEMENT_PERMISSION.key],
        );
        return res.json({ status: "success", data: admins.map((admin) => ({ ...admin, can_manage_kitchen_staff: Boolean(admin.can_manage_kitchen_staff) })) });
    } catch (error) {
        console.error("Kitchen Staff admin access lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load administrator access." });
    }
});

router.put("/admin-access/:id", superAdminMiddleware, async (req, res) => {
    const adminId = parseStaffId(req.params.id);
    if (!adminId) return res.status(404).json({ status: "error", message: "Administrator account not found." });
    if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ status: "error", message: "Access must be enabled or disabled." });
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [admins] = await connection.query("SELECT id, role FROM users WHERE id = ? FOR UPDATE", [adminId]);
        if (!admins.length || admins[0].role !== "admin") {
            await connection.rollback();
            return res.status(404).json({ status: "error", message: "Administrator account not found." });
        }
        await connection.query(
            `INSERT INTO user_permission_assignments (user_id, permission_key, is_allowed, granted_by)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE is_allowed = VALUES(is_allowed), granted_by = VALUES(granted_by), updated_at = CURRENT_TIMESTAMP`,
            [adminId, ADMIN_STAFF_MANAGEMENT_PERMISSION.key, req.body.enabled ? 1 : 0, req.user.id],
        );
        await recordKitchenStaffActivity({
            connection,
            actorUserId: req.user.id,
            staffId: adminId,
            action: req.body.enabled ? "kitchen_staff.manager_access_granted" : "kitchen_staff.manager_access_revoked",
            details: { permission: ADMIN_STAFF_MANAGEMENT_PERMISSION.key, enabled: req.body.enabled },
        });
        await connection.commit();
        return res.json({ status: "success", message: `Kitchen Staff management access ${req.body.enabled ? "granted" : "revoked"}.` });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Kitchen Staff admin access update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update administrator access." });
    } finally {
        connection?.release();
    }
});

router.use(requireKitchenStaffManager);

router.get("/permissions", (_req, res) => {
    return res.json({
        status: "success",
        data: KITCHEN_PERMISSIONS,
        presets: {
            operator: permissionMapForPreset("operator"),
            supervisor: permissionMapForPreset("supervisor"),
            custom: Object.fromEntries(KITCHEN_PERMISSIONS.map(({ key }) => [key, false])),
        },
        presetNames: { operator: "Kitchen Operator", supervisor: "Kitchen Supervisor", custom: "Custom Permissions" },
    });
});

router.get("/", async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    const status = typeof req.query.status === "string" ? req.query.status : "all";
    if (!["all", "active", "inactive"].includes(status)) return res.status(400).json({ status: "error", message: "Choose a valid account status filter." });
    const clauses = ["u.role = 'kitchen_staff'"];
    const values = [];
    if (status !== "all") { clauses.push("u.account_status = ?"); values.push(status); }
    if (search) {
        clauses.push("(CAST(u.id AS CHAR) LIKE ? OR LOWER(u.name) LIKE ? OR LOWER(u.email) LIKE ?)");
        const like = `%${search.toLowerCase()}%`;
        values.push(like, like, like);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    try {
        const [[count]] = await pool.query(`SELECT COUNT(*) AS total FROM users u ${where}`, values);
        const [staff] = await pool.query(
            `SELECT ${STAFF_FIELDS.replaceAll(", ", ", u.").replace("id,", "u.id,")}
             FROM users u ${where} ORDER BY u.created_at DESC, u.id DESC LIMIT ? OFFSET ?`,
            [...values, limit, (page - 1) * limit],
        );
        return res.json({ status: "success", data: staff, pagination: { page, limit, total: Number(count.total) } });
    } catch (error) {
        console.error("Kitchen Staff list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load Kitchen Staff accounts." });
    }
});

router.post("/", async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = req.body?.password;
    const accountStatus = req.body?.account_status || "active";
    if (!name || name.length > 100) return res.status(400).json({ status: "error", message: "Full name is required and must be 100 characters or fewer." });
    if (!isValidStaffEmail(email)) return res.status(400).json({ status: "error", message: "Enter a valid email address." });
    if (!validateKitchenPassword(password)) return res.status(400).json({ status: "error", message: "Password must be at least 12 characters and include uppercase, lowercase, number, and symbol characters." });
    if (req.body?.confirm_password !== undefined && req.body.confirm_password !== password) return res.status(400).json({ status: "error", message: "Passwords do not match." });
    if (!["active", "inactive"].includes(accountStatus)) return res.status(400).json({ status: "error", message: "Account status must be active or inactive." });
    let connection;
    try {
        const passwordHash = await bcrypt.hash(password, 12);
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [insert] = await connection.query(
            `INSERT INTO users (name, email, password, role, account_status, must_change_password)
             VALUES (?, ?, ?, 'kitchen_staff', ?, 1)`,
            [name, email, passwordHash, accountStatus],
        );
        for (const { key } of KITCHEN_PERMISSIONS) {
            await connection.query(
                "INSERT INTO user_permission_assignments (user_id, permission_key, is_allowed, granted_by) VALUES (?, ?, 0, ?)",
                [insert.insertId, key, req.user.id],
            );
        }
        await recordKitchenStaffActivity({
            connection,
            actorUserId: req.user.id,
            staffId: insert.insertId,
            action: "kitchen_staff.created",
            details: { name, email, account_status: accountStatus, role: "kitchen_staff", permission_preset: "custom" },
        });
        await connection.commit();
        const staff = await getKitchenStaff(insert.insertId);
        return res.status(201).json({ status: "success", message: "Kitchen Staff account created.", staff });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: "An account with this email address already exists." });
        console.error("Kitchen Staff create error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not create the Kitchen Staff account." });
    } finally {
        connection?.release();
    }
});

router.get("/:id/activity", async (req, res) => {
    const staffId = parseStaffId(req.params.id);
    if (!staffId) return staffNotFound(res);
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const action = typeof req.query.action === "string" ? req.query.action.trim().slice(0, 80) : "";
    const from = parseDate(req.query.from);
    const to = parseDate(req.query.to);
    if (from === false || to === false || (from && to && from > to)) return res.status(400).json({ status: "error", message: "Enter a valid activity date range." });
    try {
        if (!(await getKitchenStaff(staffId))) return staffNotFound(res);
        const clauses = ["a.entity_type = 'kitchen_staff'", "a.entity_id = ?"];
        const values = [String(staffId)];
        if (action) { clauses.push("a.action = ?"); values.push(action); }
        if (from) { clauses.push("a.created_at >= ?"); values.push(`${from} 00:00:00`); }
        if (to) { clauses.push("a.created_at < DATE_ADD(?, INTERVAL 1 DAY)"); values.push(`${to} 00:00:00`); }
        const where = `WHERE ${clauses.join(" AND ")}`;
        const [[count]] = await pool.query(`SELECT COUNT(*) AS total FROM admin_audit_logs a ${where}`, values);
        const [events] = await pool.query(
            `SELECT a.id AS activity_id, ? AS staff_id, a.actor_user_id AS actor_id,
                    a.action AS action_type, a.entity_id, a.details, a.created_at AS timestamp,
                    u.name AS actor_name
             FROM admin_audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id ${where}
             ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`,
            [staffId, ...values, limit, (page - 1) * limit],
        );
        return res.json({ status: "success", data: events, pagination: { page, limit, total: Number(count.total) } });
    } catch (error) {
        console.error("Kitchen Staff activity lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load staff activity history." });
    }
});

router.get("/:id/permissions", async (req, res) => {
    const staffId = parseStaffId(req.params.id);
    if (!staffId) return staffNotFound(res);
    try {
        if (!(await getKitchenStaff(staffId))) return staffNotFound(res);
        const [rows] = await pool.query(
            `SELECT d.permission_key, COALESCE(a.is_allowed, 0) AS is_allowed
             FROM kitchen_permission_definitions d
             LEFT JOIN user_permission_assignments a ON a.permission_key = d.permission_key AND a.user_id = ?
             WHERE d.is_admin_permission = 0 OR d.permission_key = 'stock.update' ORDER BY d.display_order`,
            [staffId],
        );
        const permissions = Object.fromEntries(rows.map((row) => [row.permission_key, Boolean(row.is_allowed)]));
        return res.json({ status: "success", data: KITCHEN_PERMISSIONS, permissions, presets: { operator: permissionMapForPreset("operator"), supervisor: permissionMapForPreset("supervisor") } });
    } catch (error) {
        console.error("Kitchen Staff permissions lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load staff permissions." });
    }
});

router.put("/:id/permissions", async (req, res) => {
    const staffId = parseStaffId(req.params.id);
    if (!staffId) return staffNotFound(res);
    const selection = validatePermissionSelection(req.body?.preset, req.body?.permissions);
    if (!selection.ok) return res.status(400).json({ status: "error", message: selection.message });
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const staff = await getKitchenStaff(staffId, connection);
        if (!staff) { await connection.rollback(); return staffNotFound(res); }
        const [oldRows] = await connection.query(
            "SELECT permission_key, is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key IN (?)",
            [staffId, KITCHEN_PERMISSIONS.map(({ key }) => key)],
        );
        const previous = Object.fromEntries(KITCHEN_PERMISSIONS.map(({ key }) => [key, false]));
        for (const row of oldRows) previous[row.permission_key] = Boolean(row.is_allowed);
        for (const permission of KITCHEN_PERMISSIONS) {
            await connection.query(
                `INSERT INTO user_permission_assignments (user_id, permission_key, is_allowed, granted_by)
                 VALUES (?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE is_allowed = VALUES(is_allowed), granted_by = VALUES(granted_by), updated_at = CURRENT_TIMESTAMP`,
                [staffId, permission.key, selection.permissions[permission.key] ? 1 : 0, req.user.id],
            );
        }
        await recordKitchenStaffActivity({
            connection,
            actorUserId: req.user.id,
            staffId,
            action: "kitchen_staff.permissions_modified",
            details: { preset: req.body.preset, previous, new: selection.permissions },
        });
        await connection.commit();
        return res.json({ status: "success", message: "Kitchen Staff permissions updated.", preset: req.body.preset, permissions: selection.permissions });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Kitchen Staff permission update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update staff permissions." });
    } finally {
        connection?.release();
    }
});

router.post("/:id/password-reset", async (req, res) => {
    const staffId = parseStaffId(req.params.id);
    if (!staffId) return staffNotFound(res);
    const password = req.body?.temporary_password;
    if (!validateKitchenPassword(password)) return res.status(400).json({ status: "error", message: "Temporary password must be at least 12 characters and include uppercase, lowercase, number, and symbol characters." });
    if (req.body?.confirm_password !== password) return res.status(400).json({ status: "error", message: "Passwords do not match." });
    let connection;
    try {
        const passwordHash = await bcrypt.hash(password, 12);
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const staff = await getKitchenStaff(staffId, connection);
        if (!staff) { await connection.rollback(); return staffNotFound(res); }
        await connection.query("UPDATE users SET password = ?, must_change_password = 1 WHERE id = ?", [passwordHash, staffId]);
        await connection.query("UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL", [staffId]);
        await writeProfileActivity(connection, req.user.id, staffId, "kitchen_staff.password_reset_initiated", { must_change_password: true, sessions_revoked: true });
        await connection.commit();
        return res.json({ status: "success", message: "Temporary password set. The staff member must change it at next sign-in; existing sessions were revoked." });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Kitchen Staff password reset error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not reset this staff password." });
    } finally {
        connection?.release();
    }
});

router.patch("/:id/status", async (req, res) => {
    const staffId = parseStaffId(req.params.id);
    const accountStatus = req.body?.account_status;
    if (!staffId) return staffNotFound(res);
    if (!["active", "inactive"].includes(accountStatus)) return res.status(400).json({ status: "error", message: "Account status must be active or inactive." });
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const staff = await getKitchenStaff(staffId, connection);
        if (!staff) { await connection.rollback(); return staffNotFound(res); }
        if (staff.account_status !== accountStatus) {
            await connection.query("UPDATE users SET account_status = ? WHERE id = ?", [accountStatus, staffId]);
            if (accountStatus === "inactive") await connection.query("UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL", [staffId]);
            await writeProfileActivity(connection, req.user.id, staffId, `kitchen_staff.${accountStatus}`, { previous: staff.account_status, new: accountStatus, sessions_revoked: accountStatus === "inactive" });
        }
        await connection.commit();
        return res.json({ status: "success", message: `Kitchen Staff account ${accountStatus}.`, account_status: accountStatus });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Kitchen Staff status update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update this staff account." });
    } finally {
        connection?.release();
    }
});

router.patch("/:id", async (req, res) => {
    const staffId = parseStaffId(req.params.id);
    if (!staffId) return staffNotFound(res);
    const hasName = Object.hasOwn(req.body || {}, "name");
    const hasEmail = Object.hasOwn(req.body || {}, "email");
    const name = hasName && typeof req.body.name === "string" ? req.body.name.trim() : null;
    const email = hasEmail && typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : null;
    if (!hasName && !hasEmail) return res.status(400).json({ status: "error", message: "Provide a name or email address to update." });
    if (hasName && (!name || name.length > 100)) return res.status(400).json({ status: "error", message: "Full name is required and must be 100 characters or fewer." });
    if (hasEmail && !isValidStaffEmail(email)) return res.status(400).json({ status: "error", message: "Enter a valid email address." });
    if (hasEmail && req.body.email_confirmed_by_admin !== true) return res.status(400).json({ status: "error", message: "Confirm that the new email address was verified with the staff member." });
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const staff = await getKitchenStaff(staffId, connection);
        if (!staff) { await connection.rollback(); return staffNotFound(res); }
        if (hasEmail && email !== staff.email) {
            const [duplicates] = await connection.query("SELECT id FROM users WHERE email = ? AND id <> ? LIMIT 1", [email, staffId]);
            if (duplicates.length) { await connection.rollback(); return res.status(409).json({ status: "error", message: "An account with this email address already exists." }); }
        }
        const changes = {};
        if (hasName && name !== staff.name) changes.name = { from: staff.name, to: name };
        if (hasEmail && email !== staff.email) changes.email = { from: staff.email, to: email };
        if (changes.name || changes.email) {
            await connection.query("UPDATE users SET name = ?, email = ? WHERE id = ?", [hasName ? name : staff.name, hasEmail ? email : staff.email, staffId]);
            await writeProfileActivity(connection, req.user.id, staffId, "kitchen_staff.profile_updated", changes);
            if (changes.email) await writeProfileActivity(connection, req.user.id, staffId, "kitchen_staff.email_changed", changes.email);
        }
        await connection.commit();
        return res.json({ status: "success", message: "Kitchen Staff profile updated.", staff: await getKitchenStaff(staffId) });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: "An account with this email address already exists." });
        console.error("Kitchen Staff profile update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update this staff profile." });
    } finally {
        connection?.release();
    }
});

router.get("/:id", async (req, res) => {
    const staffId = parseStaffId(req.params.id);
    if (!staffId) return staffNotFound(res);
    try {
        const staff = await getKitchenStaff(staffId);
        if (!staff) return staffNotFound(res);
        const [permissionRows] = await pool.query(
            `SELECT d.permission_key, COALESCE(a.is_allowed, 0) AS is_allowed
             FROM kitchen_permission_definitions d
             LEFT JOIN user_permission_assignments a ON a.permission_key = d.permission_key AND a.user_id = ?
             WHERE d.is_admin_permission = 0 OR d.permission_key = 'stock.update' ORDER BY d.display_order`,
            [staffId],
        );
        staff.permissions = Object.fromEntries(permissionRows.map((row) => [row.permission_key, Boolean(row.is_allowed)]));
        return res.json({ status: "success", staff });
    } catch (error) {
        console.error("Kitchen Staff detail lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load this staff profile." });
    }
});

module.exports = router;
