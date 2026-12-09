const pool = require("../db");

async function auditAdminAction({ actorUserId = null, action, entityType, entityId = null, details = null }) {
    try {
        await pool.query(
            "INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)",
            [actorUserId, action, entityType, entityId === null ? null : String(entityId), details === null ? null : JSON.stringify(details)],
        );
    } catch (error) {
        // Keep the business action successful while making audit failures visible to operators.
        console.error("Admin audit write failed:", error.code || error.message);
    }
}

module.exports = { auditAdminAction };

