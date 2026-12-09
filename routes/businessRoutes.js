const express = require("express");
const pool = require("../db");
const superAdminMiddleware = require("../middleware/superAdminMiddleware");
const { auditAdminAction } = require("../services/auditLog");
const { DEFAULT_MANAGER_PERMISSIONS, MANAGER_PERMISSION_KEYS } = require("../services/managerPermissionPolicy");
const { validateHomepageContentPatch, validateHeroWrite } = require("../services/homepageContentValidation");

const router = express.Router();
const LIVE_HOME_PAGE_KEYS = new Set(["hero", "menu-page", "about-us", "contact-us"]);
const parseId = (value) => /^[1-9]\d*$/.test(String(value)) ? Number(value) : null;
const money = (value) => Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 10000000;
const text = (value, min, max) => typeof value === "string" && value.trim().length >= min && value.trim().length <= max;

function heroAuditDetails(contentJson, existing, changedFields) {
  const storedSlides = Array.isArray(existing?.content_json?.slides)
    ? existing.content_json.slides
    : existing?.image_url ? [{ url: existing.image_url, public_id: null, alt: "" }] : [];
  const slides = Array.isArray(contentJson?.slides) ? contentJson.slides : storedSlides;
  const auditShape = (items) => items.map(({ url, public_id, alt }) => ({ url, public_id: public_id || null, alt: alt || "" }));
  const slidesChanged = Array.isArray(contentJson?.slides) && JSON.stringify(auditShape(slides)) !== JSON.stringify(auditShape(storedSlides));
  return { changed_fields: changedFields, slides_changed: slidesChanged, slide_count: slides.length };
}

router.get("/permissions", async (req, res) => {
  if (req.user.role === "super_admin") return res.json({ status: "success", permissions: Object.fromEntries(MANAGER_PERMISSION_KEYS.map((key) => [key, true])) });
  try {
    const [rows] = await pool.query("SELECT permission_key, is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key IN (?)", [req.user.id, MANAGER_PERMISSION_KEYS]);
    const assignments = Object.fromEntries(rows.map((row) => [row.permission_key, Number(row.is_allowed) === 1]));
    return res.json({ status: "success", permissions: Object.fromEntries(MANAGER_PERMISSION_KEYS.map((key) => [key, Object.hasOwn(assignments, key) ? assignments[key] : DEFAULT_MANAGER_PERMISSIONS.includes(key)])) });
  } catch (error) { console.error("Business permissions lookup error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not load Manager access permissions." }); }
});

async function readCombo(connection, comboId) {
  const [[combo]] = await connection.query("SELECT * FROM food_combos WHERE id = ?", [comboId]);
  if (!combo) return null;
  const [items] = await connection.query(
    `SELECT f.id AS food_id, f.name, f.image, f.price, f.is_available, ci.quantity
     FROM food_combo_items ci JOIN foods f ON f.id = ci.food_id WHERE ci.combo_id = ? ORDER BY f.name, f.id`,
    [comboId],
  );
  return { ...combo, is_available: Boolean(combo.is_available), items };
}

function validComboItems(items) {
  return Array.isArray(items) && items.length >= 2 && items.length <= 12 &&
    items.every((item) => parseId(item?.food_id) && Number.isInteger(Number(item.quantity)) && Number(item.quantity) >= 1 && Number(item.quantity) <= 50) &&
    new Set(items.map((item) => Number(item.food_id))).size === items.length;
}

async function replaceComboItems(connection, comboId, items) {
  const foodIds = items.map((item) => Number(item.food_id));
  const [foods] = await connection.query("SELECT id, is_available FROM foods WHERE id IN (?) FOR UPDATE", [foodIds]);
  if (foods.length !== foodIds.length) throw Object.assign(new Error("One or more combo foods do not exist."), { status: 400 });
  await connection.query("DELETE FROM food_combo_items WHERE combo_id = ?", [comboId]);
  await connection.query("INSERT INTO food_combo_items (combo_id, food_id, quantity) VALUES ?", [items.map((item) => [comboId, Number(item.food_id), Number(item.quantity)])]);
}

router.get("/combos", async (_req, res) => {
  try {
    const [rows] = await pool.query("SELECT id FROM food_combos ORDER BY created_at DESC, id DESC");
    const data = await Promise.all(rows.map((row) => readCombo(pool, row.id)));
    return res.json({ status: "success", data });
  } catch (error) {
    console.error("Combo list error:", error.code || error.message);
    return res.status(500).json({ status: "error", message: "Could not load food combos." });
  }
});

router.post("/combos", async (req, res) => {
  const { name, description = "", image = "", price, starts_at = null, ends_at = null, items } = req.body || {};
  if (!text(name, 2, 120) || !money(price) || !validComboItems(items) || (description && !text(description, 1, 500)) || (image && !text(image, 1, 500))) {
    return res.status(400).json({ status: "error", message: "Enter valid combo details, a positive price, and at least two distinct food items." });
  }
  if (starts_at && ends_at && new Date(starts_at) > new Date(ends_at)) return res.status(400).json({ status: "error", message: "The combo end date must follow its start date." });
  let connection;
  try {
    connection = await pool.getConnection(); await connection.beginTransaction();
    const [created] = await connection.query("INSERT INTO food_combos (name, description, image, price, is_available, starts_at, ends_at, created_by, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)", [name.trim(), description.trim() || null, image.trim() || null, Number(price), starts_at, ends_at, req.user.id, req.user.id]);
    await replaceComboItems(connection, created.insertId, items);
    await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'combo.created', 'combo', ?, ?)", [req.user.id, String(created.insertId), JSON.stringify({ name: name.trim(), price: Number(price), items })]);
    const combo = await readCombo(connection, created.insertId); await connection.commit();
    return res.status(201).json({ status: "success", message: "Food combo created.", combo });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    if (error.status) return res.status(error.status).json({ status: "error", message: error.message });
    console.error("Combo creation error:", error.code || error.message);
    return res.status(500).json({ status: "error", message: "Could not create this combo." });
  } finally { connection?.release(); }
});

router.patch("/combos/:id", async (req, res) => {
  const comboId = parseId(req.params.id); if (!comboId) return res.status(404).json({ status: "error", message: "Combo not found." });
  const body = req.body || {};
  const fields = {};
  if (Object.hasOwn(body, "name")) { if (!text(body.name, 2, 120)) return res.status(400).json({ status: "error", message: "Enter a valid combo name." }); fields.name = body.name.trim(); }
  if (Object.hasOwn(body, "description")) { if (body.description !== "" && !text(body.description, 1, 500)) return res.status(400).json({ status: "error", message: "Combo description must be 500 characters or fewer." }); fields.description = body.description.trim() || null; }
  if (Object.hasOwn(body, "image")) { if (body.image !== "" && !text(body.image, 1, 500)) return res.status(400).json({ status: "error", message: "Enter a valid combo image URL." }); fields.image = body.image.trim() || null; }
  if (Object.hasOwn(body, "price")) { if (!money(body.price)) return res.status(400).json({ status: "error", message: "Combo price must be a positive amount." }); fields.price = Number(body.price); }
  if (Object.hasOwn(body, "is_available")) { if (typeof body.is_available !== "boolean") return res.status(400).json({ status: "error", message: "Availability must be boolean." }); fields.is_available = body.is_available ? 1 : 0; }
  if (Object.hasOwn(body, "starts_at")) fields.starts_at = body.starts_at || null;
  if (Object.hasOwn(body, "ends_at")) fields.ends_at = body.ends_at || null;
  if (Object.hasOwn(body, "items") && !validComboItems(body.items)) return res.status(400).json({ status: "error", message: "Choose between two and twelve distinct combo items." });
  if (!Object.keys(fields).length && !Object.hasOwn(body, "items")) return res.status(400).json({ status: "error", message: "No supported combo changes were provided." });
  let connection;
  try {
    connection = await pool.getConnection(); await connection.beginTransaction();
    const before = await readCombo(connection, comboId); if (!before) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Combo not found." }); }
    const assignments = Object.keys(fields); if (assignments.length) await connection.query(`UPDATE food_combos SET ${assignments.map((key) => `${key} = ?`).join(", ")}, updated_by = ? WHERE id = ?`, [...assignments.map((key) => fields[key]), req.user.id, comboId]);
    if (Object.hasOwn(body, "items")) await replaceComboItems(connection, comboId, body.items);
    const after = await readCombo(connection, comboId);
    await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'combo.updated', 'combo', ?, ?)", [req.user.id, String(comboId), JSON.stringify({ previous: before, new: after })]);
    await connection.commit(); return res.json({ status: "success", message: "Food combo updated.", combo: after });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    if (error.status) return res.status(error.status).json({ status: "error", message: error.message });
    console.error("Combo update error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not update this combo." });
  } finally { connection?.release(); }
});

router.delete("/combos/:id", async (req, res) => {
  const comboId = parseId(req.params.id); if (!comboId) return res.status(404).json({ status: "error", message: "Combo not found." });
  try {
    const [result] = await pool.query("UPDATE food_combos SET is_available = 0, updated_by = ? WHERE id = ?", [req.user.id, comboId]);
    if (!result.affectedRows) return res.status(404).json({ status: "error", message: "Combo not found." });
    await auditAdminAction({ actorUserId: req.user.id, action: "combo.deactivated", entityType: "combo", entityId: comboId });
    return res.json({ status: "success", message: "Combo deactivated." });
  } catch (error) { console.error("Combo deactivation error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not deactivate this combo." }); }
});

router.get("/homepage-content", async (_req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  try { const [data] = await pool.query("SELECT * FROM homepage_content ORDER BY display_order, id"); return res.json({ status: "success", data }); }
  catch (error) { console.error("Homepage content list error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not load homepage content." }); }
});

router.post("/homepage-content", async (req, res) => {
  const body = req.body || {};
  if (!text(body.content_key, 2, 80) || !text(body.title, 1, 160) || (body.subtitle && !text(body.subtitle, 1, 500)) || (body.image_url && !text(body.image_url, 1, 500)) || (body.target_url && !text(body.target_url, 1, 500))) return res.status(400).json({ status: "error", message: "Enter valid homepage content details." });
  const contentKey = body.content_key.trim();
  const livePage = LIVE_HOME_PAGE_KEYS.has(contentKey);
  let connection;
  let lockAcquired = false;
  try {
    connection = await pool.getConnection();
    if (livePage) {
      const [[lock]] = await connection.query("SELECT GET_LOCK(?, 5) AS acquired", [`foodie_home_${contentKey}`]);
      lockAcquired = Number(lock?.acquired) === 1;
      if (!lockAcquired) return res.status(409).json({ status: "error", message: "This page is being saved by another administrator. Try again." });
    }
    await connection.beginTransaction();
    let previous = null;
    if (livePage) [[previous]] = await connection.query("SELECT * FROM homepage_content WHERE content_key = ? ORDER BY display_order, id LIMIT 1 FOR UPDATE", [contentKey]);
    let contentId = previous?.id;
    let action = "homepage.content_created";
    if (contentKey === "hero") {
      const validation = validateHeroWrite(body, previous);
      if (validation.error) {
        await connection.rollback();
        return res.status(400).json({ status: "error", message: validation.error });
      }
    }
    if (previous) {
      await connection.query("UPDATE homepage_content SET title = ?, subtitle = ?, image_url = ?, target_url = ?, content_json = ?, display_order = ?, is_active = 1, starts_at = NULL, ends_at = NULL, updated_by = ? WHERE id = ?", [body.title.trim(), body.subtitle?.trim() || null, body.image_url?.trim() || null, body.target_url?.trim() || null, body.content_json ? JSON.stringify(body.content_json) : null, Number.isInteger(Number(body.display_order)) ? Number(body.display_order) : 0, req.user.id, previous.id]);
      action = "homepage.content_updated";
    } else {
      const [created] = await connection.query("INSERT INTO homepage_content (content_key, title, subtitle, image_url, target_url, content_json, display_order, is_active, starts_at, ends_at, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [contentKey, body.title.trim(), body.subtitle?.trim() || null, body.image_url?.trim() || null, body.target_url?.trim() || null, body.content_json ? JSON.stringify(body.content_json) : null, Number.isInteger(Number(body.display_order)) ? Number(body.display_order) : 0, livePage || body.is_active === true ? 1 : 0, livePage ? null : body.starts_at || null, livePage ? null : body.ends_at || null, req.user.id, req.user.id]);
      contentId = created.insertId;
    }
    const [[content]] = await connection.query("SELECT * FROM homepage_content WHERE id = ?", [contentId]);
    const auditDetails = contentKey === "hero"
      ? heroAuditDetails(body.content_json, previous, Object.keys(body).filter((key) => ["title", "subtitle", "image_url", "target_url", "content_json"].includes(key)))
      : { previous, new: content };
    await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, ?, 'homepage_content', ?, ?)", [req.user.id, action, String(contentId), JSON.stringify(auditDetails)]);
    await connection.commit();
    return res.status(previous ? 200 : 201).json({ status: "success", message: livePage ? "Changes saved and updated on your website." : "Homepage content saved.", content });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error("Homepage content save error:", error.code || error.message);
    return res.status(500).json({ status: "error", message: "Could not save homepage content. Your previous website content is unchanged." });
  } finally {
    if (lockAcquired) await connection?.query("SELECT RELEASE_LOCK(?)", [`foodie_home_${contentKey}`]).catch(() => {});
    connection?.release();
  }
});

router.patch("/homepage-content/:id", async (req, res) => {
  const contentId = parseId(req.params.id); if (!contentId) return res.status(404).json({ status: "error", message: "Homepage content not found." });
  const body = req.body || {};
  const patchValidation = validateHomepageContentPatch(body);
  if (patchValidation.error) return res.status(400).json({ status: "error", message: patchValidation.error });
  const updates = patchValidation.updates;
  const columns = Object.keys(updates); const values = columns.map((key) => key === "is_active" ? (updates[key] ? 1 : 0) : key === "content_json" && updates[key] ? JSON.stringify(updates[key]) : updates[key]);
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [[previous]] = await connection.query("SELECT * FROM homepage_content WHERE id = ? FOR UPDATE", [contentId]);
    if (!previous) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Homepage content not found." }); }
    const livePage = LIVE_HOME_PAGE_KEYS.has(previous.content_key) || LIVE_HOME_PAGE_KEYS.has(updates.content_key);
    if ((updates.content_key || previous.content_key) === "hero") {
      const candidate = {
        ...previous,
        ...updates,
        image_url: Object.hasOwn(updates, "image_url") ? updates.image_url : previous.image_url,
      };
      if (Object.hasOwn(updates, "content_json")) {
        candidate.content_json = updates.content_json;
      }
      const validation = validateHeroWrite(candidate, previous, process.env.CLOUDINARY_CLOUD_NAME);
      if (validation.error) { await connection.rollback(); return res.status(400).json({ status: "error", message: validation.error }); }
    }
    if (livePage) {
      if (!columns.includes("is_active")) { columns.push("is_active"); values.push(1); }
      else values[columns.indexOf("is_active")] = 1;
      for (const [field, value] of [["starts_at", null], ["ends_at", null]]) {
        if (!columns.includes(field)) { columns.push(field); values.push(value); }
        else values[columns.indexOf(field)] = value;
      }
    }
    const [result] = await connection.query(`UPDATE homepage_content SET ${columns.map((key) => `${key} = ?`).join(", ")}, updated_by = ? WHERE id = ?`, [...values, req.user.id, contentId]);
    if (!result.affectedRows) {
      const [[exists]] = await connection.query("SELECT id FROM homepage_content WHERE id = ?", [contentId]);
      if (!exists) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Homepage content not found." }); }
    }
    const [[content]] = await connection.query("SELECT * FROM homepage_content WHERE id = ?", [contentId]);
    const auditDetails = (updates.content_key || previous.content_key) === "hero"
      ? heroAuditDetails(updates.content_json, previous, columns)
      : { changed_fields: columns, previous, new: content };
    await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'homepage.content_updated', 'homepage_content', ?, ?)", [req.user.id, String(contentId), JSON.stringify(auditDetails)]);
    await connection.commit();
    return res.json({ status: "success", message: livePage ? "Changes saved and updated on your website." : "Homepage content updated.", content });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error("Homepage content update error:", error.code || error.message);
    return res.status(500).json({ status: "error", message: "Could not save homepage content. Your previous website content is unchanged." });
  } finally { connection?.release(); }
});

router.delete("/homepage-content/:id", async (req, res) => {
  const id = parseId(req.params.id); if (!id) return res.status(404).json({ status: "error", message: "Homepage content not found." });
  try { const [result] = await pool.query("UPDATE homepage_content SET is_active = 0, updated_by = ? WHERE id = ?", [req.user.id, id]); if (!result.affectedRows) return res.status(404).json({ status: "error", message: "Homepage content not found." }); await auditAdminAction({ actorUserId: req.user.id, action: "homepage.content_unpublished", entityType: "homepage_content", entityId: id }); return res.json({ status: "success", message: "Homepage content unpublished." }); }
  catch (error) { console.error("Homepage content unpublish error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not unpublish homepage content." }); }
});

router.get("/refunds", async (req, res) => {
  try {
    const [data] = await pool.query(`SELECT r.*, o.status AS order_status, o.total_amount AS order_total, o.payment_method, u.name AS customer_name, u.email AS customer_email
      FROM refund_requests r JOIN orders o ON o.id = r.order_id JOIN users u ON u.id = r.customer_user_id ORDER BY r.created_at DESC LIMIT 250`);
    let capabilities = { can_review: true, can_approve: true, approval_limit: null, can_record_compensation: req.user.role === "super_admin" };
    if (req.user.role !== "super_admin") {
      const [[limit]] = await pool.query("SELECT approval_limit FROM manager_refund_limits WHERE manager_user_id = ?", [req.user.id]);
      const [grants] = await pool.query("SELECT permission_key, is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key IN ('refunds.approve', 'refunds.view')", [req.user.id]);
      const grantMap = Object.fromEntries(grants.map((entry) => [entry.permission_key, Boolean(entry.is_allowed)]));
      capabilities = { can_review: grantMap["refunds.view"] === true, can_approve: grantMap["refunds.approve"] === true, approval_limit: Number(limit?.approval_limit || 0), can_record_compensation: false };
    }
    return res.json({ status: "success", data, capabilities });
  } catch (error) { console.error("Refund list error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not load refund requests." }); }
});

router.post("/refunds", async (req, res) => {
  const orderId = parseId(req.body?.order_id); const amount = Number(req.body?.amount); const reason = req.body?.reason;
  if (!orderId || !money(amount) || !text(reason, 3, 500)) return res.status(400).json({ status: "error", message: "Enter an order, a positive refund amount, and a reason." });
  let connection;
  try {
    connection = await pool.getConnection(); await connection.beginTransaction();
    const [[order]] = await connection.query("SELECT id, user_id, status, total_amount, payment_method FROM orders WHERE id = ? FOR UPDATE", [orderId]);
    if (!order) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Order not found." }); }
    if (!(["Delivered", "Completed"].includes(order.status)) || order.payment_method !== "COD") { await connection.rollback(); return res.status(400).json({ status: "error", message: "Refund tracking is available for completed Cash on Delivery orders." }); }
    const [[reserved]] = await connection.query("SELECT COALESCE(SUM(amount), 0) AS total FROM refund_requests WHERE order_id = ? AND status NOT IN ('rejected')", [orderId]);
    if (amount + Number(reserved.total) > Number(order.total_amount) + 0.001) { await connection.rollback(); return res.status(400).json({ status: "error", message: "Requested refund amounts cannot exceed the order total." }); }
    const [created] = await connection.query("INSERT INTO refund_requests (order_id, customer_user_id, requested_by, amount, reason, payment_method, status) VALUES (?, ?, ?, ?, ?, 'COD', 'requested')", [orderId, order.user_id, req.user.id, amount, reason.trim()]);
    await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'refund.requested', 'refund', ?, ?)", [req.user.id, String(created.insertId), JSON.stringify({ order_id: orderId, amount, reason: reason.trim(), payment_method: "COD" })]);
    await connection.commit(); return res.status(201).json({ status: "success", message: "Refund request recorded. No money has been transferred.", refund_id: created.insertId });
  } catch (error) { if (connection) await connection.rollback().catch(() => {}); console.error("Refund request creation error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not create the refund request." }); }
  finally { connection?.release(); }
});

router.patch("/refunds/:id/review", async (req, res) => {
  const id = parseId(req.params.id); if (!id) return res.status(404).json({ status: "error", message: "Refund request not found." });
  try {
    const [result] = await pool.query("UPDATE refund_requests SET status = 'under_review', manager_reviewed_by = ? WHERE id = ? AND status = 'requested'", [req.user.id, id]);
    if (!result.affectedRows) return res.status(409).json({ status: "error", message: "This refund is no longer awaiting review." });
    await auditAdminAction({ actorUserId: req.user.id, action: "refund.review_started", entityType: "refund", entityId: id });
    return res.json({ status: "success", message: "Refund request moved to review." });
  } catch (error) { console.error("Refund review error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not update this refund request." }); }
});

router.patch("/refunds/:id/decision", async (req, res) => {
  const id = parseId(req.params.id); const decision = req.body?.decision;
  if (!id || !["approve", "reject"].includes(decision)) return res.status(400).json({ status: "error", message: "Choose an approve or reject decision." });
  let connection;
  try {
    connection = await pool.getConnection(); await connection.beginTransaction();
    const [[refund]] = await connection.query("SELECT * FROM refund_requests WHERE id = ? FOR UPDATE", [id]);
    if (!refund || !["requested", "under_review", "awaiting_owner_approval"].includes(refund.status)) { await connection.rollback(); return res.status(409).json({ status: "error", message: "This refund request is not awaiting a decision." }); }
    let nextStatus;
    if (decision === "reject") nextStatus = "rejected";
    else if (req.user.role === "super_admin") nextStatus = "approved_pending_compensation";
    else {
      const [[limitRow]] = await connection.query("SELECT approval_limit FROM manager_refund_limits WHERE manager_user_id = ?", [req.user.id]);
      const limit = Number(limitRow?.approval_limit || 0);
      if (Number(refund.amount) > limit) nextStatus = "awaiting_owner_approval";
      else nextStatus = "approved_pending_compensation";
    }
    await connection.query("UPDATE refund_requests SET status = ?, manager_reviewed_by = IF(? = 'super_admin', manager_reviewed_by, ?), owner_approved_by = IF(? = 'super_admin' AND ? = 'approve', ?, owner_approved_by), decided_at = IF(? IN ('rejected', 'approved_pending_compensation'), NOW(), NULL) WHERE id = ?", [nextStatus, req.user.role, req.user.id, req.user.role, decision, req.user.id, nextStatus, id]);
    await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, ?, 'refund', ?, ?)", [req.user.id, nextStatus === "awaiting_owner_approval" ? "refund.escalated" : `refund.${decision}`, String(id), JSON.stringify({ previous: refund.status, new: nextStatus, amount: Number(refund.amount), payment_method: refund.payment_method })]);
    await connection.commit();
    return res.json({ status: "success", message: nextStatus === "awaiting_owner_approval" ? "Refund exceeds your approval limit and has been escalated to the Owner." : nextStatus === "approved_pending_compensation" ? "Refund approved for manual compensation. No money has been transferred." : "Refund request rejected.", refund_status: nextStatus });
  } catch (error) { if (connection) await connection.rollback().catch(() => {}); console.error("Refund decision error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not decide this refund request." }); }
  finally { connection?.release(); }
});

router.patch("/refunds/:id/compensation", superAdminMiddleware, async (req, res) => {
  const id = parseId(req.params.id); const method = req.body?.method; const reference = req.body?.reference;
  if (!id || !text(method, 2, 80) || !text(reference, 3, 160) || req.body?.confirmed_paid !== true) return res.status(400).json({ status: "error", message: "Enter the compensation method and reference, and confirm that compensation was actually paid." });
  try {
    const [result] = await pool.query("UPDATE refund_requests SET status = 'compensation_recorded', compensation_method = ?, compensation_reference = ?, compensation_recorded_by = ?, compensated_at = NOW() WHERE id = ? AND status = 'approved_pending_compensation'", [method.trim(), reference.trim(), req.user.id, id]);
    if (!result.affectedRows) return res.status(409).json({ status: "error", message: "Only an approved refund awaiting compensation can be recorded." });
    await auditAdminAction({ actorUserId: req.user.id, action: "refund.compensation_recorded", entityType: "refund", entityId: id, details: { method: method.trim(), reference: reference.trim() } });
    return res.json({ status: "success", message: "Manual compensation recorded with its reference." });
  } catch (error) { console.error("Refund compensation record error:", error.code || error.message); return res.status(500).json({ status: "error", message: "Could not record compensation." }); }
});

module.exports = router;
