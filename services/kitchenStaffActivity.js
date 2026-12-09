const pool = require("../db");

async function recordKitchenStaffActivity({ actorUserId, action, staffId, details = null, connection = pool }) {
    await connection.query(
        `INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details)
         VALUES (?, ?, 'kitchen_staff', ?, ?)`,
        [actorUserId || null, action, String(staffId), details === null ? null : JSON.stringify(details)],
    );
}

module.exports = { recordKitchenStaffActivity };
