const express = require("express");
const pool = require("../db");
const authMiddleware = require("../middleware/authMiddleware");
const { requireKitchenPermission } = require("../middleware/kitchenStaffAuthorization");
const { recordKitchenStaffActivity } = require("../services/kitchenStaffActivity");
const { validateKitchenRejection, validatePreparationEstimate } = require("../services/kitchenStaffPolicy");
const { KITCHEN_ORDER_STAGES } = require("../services/kitchenOrderStages");
const { resolveCompletedOrderDateFilter } = require("../services/completedOrderDateFilter");

const router = express.Router();
router.use(authMiddleware, (req, res, next) => {
    if (req.user?.role !== "kitchen_staff") return res.status(403).json({ status: "error", code: "KITCHEN_STAFF_REQUIRED", message: "Kitchen Staff access required." });
    return next();
}, requireKitchenPermission("kitchen.dashboard.access"));

const STAGES = KITCHEN_ORDER_STAGES;
const OPERATIONS = {
    accept: { from: "Pending", to: "Confirmed", permission: "orders.incoming.confirm", action: "kitchen_staff.order_confirmed" },
    reject: { from: "Pending", to: "Rejected", permission: "orders.incoming.reject", action: "kitchen_staff.order_rejected" },
    preparing: { from: "Confirmed", to: "Preparing", permission: "orders.preparation.update", action: "kitchen_staff.preparation_started" },
    ready: { from: "Preparing", to: "Ready", permission: "orders.ready.mark", action: "kitchen_staff.order_marked_ready" },
    handover: { from: "Ready", to: "Out for Delivery", permission: "orders.handover.rider", action: "kitchen_staff.order_handed_over" },
    pickup: { from: "Ready", to: "Picked Up", permission: "orders.pickup.confirm", action: "kitchen_staff.customer_pickup_confirmed" },
};

router.get("/permissions", async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT d.permission_key, COALESCE(a.is_allowed, 0) AS is_allowed
             FROM kitchen_permission_definitions d
             LEFT JOIN user_permission_assignments a ON a.permission_key = d.permission_key AND a.user_id = ?
             WHERE d.is_admin_permission = 0 ORDER BY d.display_order`,
            [req.user.id],
        );
        return res.json({ status: "success", permissions: Object.fromEntries(rows.map((row) => [row.permission_key, Number(row.is_allowed) === 1])) });
    } catch (error) {
        console.error("Kitchen permissions lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load kitchen permissions." });
    }
});

router.get("/orders", async (req, res) => {
    const stage = typeof req.query.stage === "string" ? req.query.stage : "incoming";
    if (!Object.hasOwn(STAGES, stage)) return res.status(400).json({ status: "error", message: "Choose a valid kitchen order stage." });
    const dateFilter = resolveCompletedOrderDateFilter(stage, req.query.completedFrom, req.query.completedTo);
    if (!dateFilter.valid) return res.status(400).json({ status: "error", message: "Choose a valid completion date range for completed orders." });
    const stagePermission = { incoming: "orders.incoming.view", preparing: "orders.preparing.view", ready: "orders.ready.view", completed: "orders.completed.view" }[stage];
    try {
        const [permission] = await pool.query("SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = ? LIMIT 1", [req.user.id, stagePermission]);
        if (!(permission[0]?.is_allowed === 1 || permission[0]?.is_allowed === true)) return res.status(403).json({ status: "error", code: "KITCHEN_PERMISSION_REQUIRED", message: "You do not have permission to view this order stage." });
        const statuses = STAGES[stage];
        const completionDateClause = dateFilter.from ? `
            AND EXISTS (
                SELECT 1 FROM admin_audit_logs completion_event
                WHERE completion_event.entity_type = 'order'
                  AND completion_event.entity_id = CAST(o.id AS CHAR)
                  AND completion_event.action = 'order.status_changed'
                  AND JSON_UNQUOTE(JSON_EXTRACT(completion_event.details, '$.to')) IN ('Out for Delivery', 'Picked Up')
                  AND completion_event.created_at >= CONVERT_TZ(CONCAT(?, ' 00:00:00'), '+05:30', @@session.time_zone)
                  AND completion_event.created_at < CONVERT_TZ(DATE_ADD(CONCAT(?, ' 00:00:00'), INTERVAL 1 DAY), '+05:30', @@session.time_zone)
            )` : "";
        const queryValues = [statuses, ...(dateFilter.from ? [dateFilter.from, dateFilter.to] : [])];
        const where = `WHERE o.status IN (?)${completionDateClause}`;
        const orderBy = stage === "completed"
            ? "kitchen_completed_at DESC, o.id DESC"
            : "o.created_at ASC, o.id ASC";
        const [[count]] = await pool.query(`SELECT COUNT(*) AS total FROM orders o ${where}`, queryValues);
        const [orders] = await pool.query(
            `SELECT o.id, o.status, o.customer_name, o.delivery_option, o.delivery_instructions,
                    o.estimated_prep_minutes, o.status_reason, o.created_at, o.updated_at
                    ${stage === "completed" ? `, (
                        SELECT DATE_FORMAT(
                            CONVERT_TZ(MAX(completion_event.created_at), @@session.time_zone, '+05:30'),
                            '%Y-%m-%dT%H:%i:%s+05:30'
                        ) FROM admin_audit_logs completion_event
                        WHERE completion_event.entity_type = 'order'
                          AND completion_event.entity_id = CAST(o.id AS CHAR)
                          AND completion_event.action = 'order.status_changed'
                          AND JSON_UNQUOTE(JSON_EXTRACT(completion_event.details, '$.to')) IN ('Out for Delivery', 'Picked Up')
                    ) AS kitchen_completed_at` : ""}
             FROM orders o ${where} ORDER BY ${orderBy} LIMIT 100`,
            queryValues,
        );
        if (orders.length) {
            const ids = orders.map(({ id }) => id);
            const [items] = await pool.query(
                `SELECT order_id, food_name_snapshot, quantity, cooking_instructions
                 FROM order_items WHERE order_id IN (?) ORDER BY order_id, id`,
                [ids],
            );
            const grouped = new Map();
            for (const item of items) {
                const key = String(item.order_id);
                if (!grouped.has(key)) grouped.set(key, []);
                grouped.get(key).push(item);
            }
            let comboItems = [];
            try {
                [comboItems] = await pool.query(
                    `SELECT order_id, combo_name_snapshot AS food_name_snapshot,
                            quantity, included_items_snapshot, 1 AS is_combo
                     FROM order_combo_items WHERE order_id IN (?) ORDER BY order_id, id`, [ids],
                );
            } catch (error) {
                if (error.code !== "ER_NO_SUCH_TABLE") throw error;
                // Older databases without migration 022 cannot contain combo order snapshots.
                console.error("Kitchen combo order lookup unavailable; apply migration 022:", error.code);
            }
            for (const item of comboItems) {
                if (typeof item.included_items_snapshot === "string") { try { item.included_items_snapshot = JSON.parse(item.included_items_snapshot); } catch { item.included_items_snapshot = []; } }
                item.included_items = item.included_items_snapshot || [];
                const key = String(item.order_id);
                if (!grouped.has(key)) grouped.set(key, []);
                grouped.get(key).push(item);
            }
            for (const order of orders) order.items = grouped.get(String(order.id)) || [];
            const [handoverPermission] = (stage === "ready" || stage === "completed")
                ? await pool.query("SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = 'orders.handover.view' LIMIT 1", [req.user.id])
                : [[]];
            if ((stage === "ready" || stage === "completed") && (handoverPermission[0]?.is_allowed === 1 || handoverPermission[0]?.is_allowed === true)) {
                const [events] = await pool.query(
                    `SELECT entity_id, details, created_at FROM admin_audit_logs
                     WHERE entity_type = 'order' AND action = 'order.status_changed' AND entity_id IN (?)
                     ORDER BY created_at DESC, id DESC`,
                    [ids.map(String)],
                );
                for (const event of events) {
                    const order = orders.find((entry) => String(entry.id) === String(event.entity_id));
                    if (!order || order.handover_to) continue;
                    let details = event.details;
                    if (typeof details === "string") { try { details = JSON.parse(details); } catch { details = {}; } }
                    if (details?.to === "Out for Delivery" && details.handover_to) {
                        order.handover_to = details.handover_to;
                        order.handover_at = event.created_at;
                    }
                }
            }
        }
        return res.json({ status: "success", stage, data: orders, total: Number(count.total), limit: 100 });
    } catch (error) {
        console.error("Kitchen order list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load kitchen orders." });
    }
});

router.get("/foods", requireKitchenPermission("stock.update"), async (_req, res) => {
    try {
        const [foods] = await pool.query("SELECT id, name, category, is_available FROM foods ORDER BY name, id");
        return res.json({ status: "success", data: foods });
    } catch (error) {
        console.error("Kitchen stock list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load stock availability." });
    }
});

router.patch("/foods/:id/availability", requireKitchenPermission("stock.update"), async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id) || typeof req.body?.is_available !== "boolean") {
        return res.status(400).json({ status: "error", message: "Choose a food item and an availability state." });
    }
    let connection;
    try {
        connection = await pool.getConnection(); await connection.beginTransaction();
        const [foods] = await connection.query("SELECT id, name, is_available FROM foods WHERE id = ? FOR UPDATE", [req.params.id]);
        if (!foods.length) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Food item not found." }); }
        const food = foods[0];
        if (Boolean(food.is_available) !== req.body.is_available) {
            await connection.query("UPDATE foods SET is_available = ? WHERE id = ?", [req.body.is_available ? 1 : 0, req.params.id]);
            const details = { name: food.name, previous: Boolean(food.is_available), new: req.body.is_available };
            await connection.query(
                "INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'food.stock_changed', 'food', ?, ?)",
                [req.user.id, String(req.params.id), JSON.stringify(details)],
            );
            await recordKitchenStaffActivity({ connection, actorUserId: req.user.id, staffId: req.user.id, action: "kitchen_staff.stock_updated", details: { food_id: Number(req.params.id), ...details } });
        }
        await connection.commit();
        return res.json({ status: "success", message: `${food.name} is now ${req.body.is_available ? "available" : "out of stock"}.`, is_available: req.body.is_available });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Kitchen stock update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update stock availability." });
    } finally { connection?.release(); }
});

async function transitionOrder(req, res, operationName) {
    const rule = OPERATIONS[operationName];
    const orderId = /^[1-9]\d*$/.test(String(req.params.id)) ? Number(req.params.id) : null;
    if (!orderId) return res.status(404).json({ status: "error", message: "Order not found." });
    const prepValidation = operationName === "accept" ? validatePreparationEstimate(req.body?.estimated_prep_minutes) : null;
    if (prepValidation && !prepValidation.ok) return res.status(400).json({ status: "error", message: prepValidation.message });
    const rejection = operationName === "reject" ? validateKitchenRejection(req.body?.reason, req.body?.explanation) : null;
    if (rejection && !rejection.ok) return res.status(400).json({ status: "error", message: rejection.message });
    if (operationName === "handover" && (typeof req.body?.handover_to !== "string" || !req.body.handover_to.trim() || req.body.handover_to.trim().length > 120)) {
        return res.status(400).json({ status: "error", message: "Enter the delivery person's name for handover." });
    }
    let connection;
    try {
        const [grants] = await pool.query("SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = ? LIMIT 1", [req.user.id, rule.permission]);
        if (!(grants[0]?.is_allowed === 1 || grants[0]?.is_allowed === true)) return res.status(403).json({ status: "error", code: "KITCHEN_PERMISSION_REQUIRED", message: "You do not have permission to perform this order action." });
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [orders] = await connection.query("SELECT status, delivery_option FROM orders WHERE id = ? FOR UPDATE", [orderId]);
        if (!orders.length) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Order not found." }); }
        if (orders[0].status !== rule.from) {
            await connection.rollback();
            return res.status(409).json({ status: "error", code: "INVALID_STATUS_TRANSITION", message: `This action requires an order in ${rule.from} status.` });
        }
        if (operationName === "handover" && orders[0].delivery_option === "pickup") {
            await connection.rollback();
            return res.status(409).json({ status: "error", code: "FULFILLMENT_MISMATCH", message: "Pickup orders cannot be handed to a delivery rider." });
        }
        if (operationName === "pickup" && orders[0].delivery_option !== "pickup") {
            await connection.rollback();
            return res.status(409).json({ status: "error", code: "FULFILLMENT_MISMATCH", message: "Only pickup orders can be confirmed as collected." });
        }
        const reasonChoice = rejection?.choice || null;
        const explanation = rejection?.explanation || null;
        const reason = rejection?.reason || null;
        const prep = prepValidation?.minutes ?? null;
        const [updated] = await connection.query(
            `UPDATE orders SET status = ?, status_reason = ?, estimated_prep_minutes = COALESCE(?, estimated_prep_minutes)
             WHERE id = ? AND status = ?`,
            [rule.to, reason, prep, orderId, rule.from],
        );
        if (updated.affectedRows !== 1) {
            await connection.rollback();
            return res.status(409).json({ status: "error", code: "INVALID_STATUS_TRANSITION", message: "The order status changed before this action could be applied. Refresh and try again." });
        }
        const details = { from: rule.from, to: rule.to, ...(reason ? { reason, reason_choice: reasonChoice, ...(explanation ? { explanation } : {}) } : {}), ...(prep ? { estimated_prep_minutes: prep } : {}), ...(operationName === "handover" ? { handover_to: req.body.handover_to.trim() } : {}) };
        await connection.query(
            "INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'order.status_changed', 'order', ?, ?)",
            [req.user.id, String(orderId), JSON.stringify(details)],
        );
        await recordKitchenStaffActivity({ connection, actorUserId: req.user.id, staffId: req.user.id, action: rule.action, details: { order_id: orderId, ...details } });
        await connection.commit();
        return res.json({ status: "success", message: `Order moved to ${rule.to}.`, order_id: orderId, status_value: rule.to });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Kitchen order update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update this order." });
    } finally { connection?.release(); }
}

for (const [operationName, rule] of Object.entries(OPERATIONS)) {
    router.post(`/orders/:id/${operationName}`, requireKitchenPermission(rule.permission), (req, res) => transitionOrder(req, res, operationName));
}

module.exports = router;
