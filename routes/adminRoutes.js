const express = require("express");
const bcrypt = require("bcrypt");
const pool = require("../db");
const authMiddleware = require("../middleware/authMiddleware");
const adminMiddleware = require("../middleware/adminMiddleware");
const managerAuthorization = require("../middleware/managerAuthorization");
const superAdminMiddleware = require("../middleware/superAdminMiddleware");
const { deleteFoodImageIfUnused } = require("../services/foodAssetCleanup");
const { ensureFoodCategory } = require("../services/foodCategory");
const { getAppSettings } = require("../services/appSettings");
const { auditAdminAction } = require("../services/auditLog");
const { validateKitchenPassword, isValidStaffEmail } = require("../services/kitchenStaffPolicy");
const { DEFAULT_MANAGER_PERMISSIONS, MANAGER_PERMISSION_KEYS } = require("../services/managerPermissionPolicy");
const { attachAddonSnapshots } = require("../services/orderItemSnapshots");
const { resolveOrderStatusFilter } = require("../services/orderStatusFilters");
const { PERIOD_DAYS, averageOrderValue, percentageChange, resolveDashboardPeriod, shiftDate } = require("../services/dashboardAnalytics");

const router = express.Router();
const ORDER_STATUSES = ["Pending", "Confirmed", "Preparing", "Ready", "Out for Delivery", "Delivered", "Picked Up", "Completed", "Cancelled", "Rejected"];
const STATUS_TRANSITIONS = {
    Pending: ["Confirmed", "Rejected", "Cancelled"],
    Confirmed: ["Preparing"],
    Preparing: ["Ready"],
    Ready: ["Out for Delivery", "Picked Up"],
    "Out for Delivery": ["Delivered"],
    Delivered: ["Completed"],
    "Picked Up": ["Completed"],
    Completed: [],
    Cancelled: [],
    Rejected: [],
};

router.use(authMiddleware, adminMiddleware, managerAuthorization);

function validateFood(food, { partial = false } = {}) {
    const errors = {};
    const has = (key) => Object.hasOwn(food, key);
    if (!partial || has("name")) {
        if (typeof food.name !== "string" || !food.name.trim() || food.name.trim().length > 100) errors.name = "Name is required and must be 100 characters or fewer.";
    }
    if (!partial || has("category")) {
        if (typeof food.category !== "string" || !food.category.trim() || food.category.trim().length > 50) errors.category = "Category is required and must be 50 characters or fewer.";
    }
    if (!partial || has("price")) {
        const price = Number(food.price);
        if (food.price === "" || food.price === null || !Number.isFinite(price) || price <= 0 || price > 100000) errors.price = "Price must be greater than zero and no more than 100000.";
    }
    if (has("description") && food.description !== null && (typeof food.description !== "string" || food.description.length > 255)) errors.description = "Description must be 255 characters or fewer.";
    if (has("image") && food.image !== null && (typeof food.image !== "string" || food.image.length > 500)) errors.image = "Image URL must be 500 characters or fewer.";
    if (has("cloudinary_public_id") && food.cloudinary_public_id !== null && food.cloudinary_public_id !== "") {
        const publicIdValid = typeof food.cloudinary_public_id === "string" && /^foodie\/foods\/[a-zA-Z0-9_-]{1,80}$/.test(food.cloudinary_public_id);
        let cloudinaryUrlValid = false;
        try { cloudinaryUrlValid = new URL(food.image).hostname === "res.cloudinary.com" && new URL(food.image).protocol === "https:"; } catch { /* Invalid URLs are rejected below. */ }
        if (!publicIdValid || !cloudinaryUrlValid) errors.cloudinary_public_id = "Uploaded images must use a valid Foodie Cloudinary asset.";
    }
    if (has("rating") && food.rating !== null && food.rating !== "" && (!Number.isFinite(Number(food.rating)) || Number(food.rating) < 0 || Number(food.rating) > 5)) errors.rating = "Rating must be between 0 and 5.";
    if (has("is_available") && typeof food.is_available !== "boolean" && ![0, 1].includes(food.is_available)) errors.is_available = "Availability must be a boolean value.";
    return Object.keys(errors).length ? errors : null;
}

function normalizeFood(food) {
    return {
        name: food.name.trim(),
        category: food.category.trim(),
        description: typeof food.description === "string" && food.description.trim() ? food.description.trim() : null,
        price: Number(food.price),
        image: typeof food.image === "string" && food.image.trim() ? food.image.trim() : null,
        cloudinary_public_id: typeof food.cloudinary_public_id === "string" && food.cloudinary_public_id.trim() ? food.cloudinary_public_id.trim() : null,
        rating: food.rating === undefined || food.rating === "" || food.rating === null ? 0 : Number(food.rating),
        is_available: food.is_available === undefined ? true : Boolean(food.is_available),
    };
}

const FOOD_OPTION_TYPES = {
    variants: { table: "food_variants", entityType: "food_variant", label: "variant", allowZeroPrice: false },
    addons: { table: "food_addons", entityType: "food_addon", label: "add-on", allowZeroPrice: true },
};

function validId(value) {
    return typeof value === "string" && /^[1-9]\d*$/.test(value);
}

function validDateOnly(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split("-").map(Number);
    if (year < 1000) return false;
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function validateFoodOption(body, { creating = false, allowZeroPrice = false } = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return { errors: { body: "Provide valid option details." } };

    const allowed = ["name", "price", "is_active"];
    if (Object.keys(body).some((key) => !allowed.includes(key))) return { errors: { body: "Only name, price, and is_active can be changed." } };
    const errors = {};
    const normalized = {};

    if (creating || Object.hasOwn(body, "name")) {
        if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 80) {
            errors.name = "Name is required and must be 80 characters or fewer.";
        } else {
            normalized.name = body.name.trim();
        }
    }
    if (creating || Object.hasOwn(body, "price")) {
        const price = body.price;
        const validType = typeof price === "number" || (typeof price === "string" && price.trim() !== "");
        const numericPrice = validType ? Number(price) : Number.NaN;
        if (!Number.isFinite(numericPrice) || numericPrice > 100000 || (allowZeroPrice ? numericPrice < 0 : numericPrice <= 0)
            || Math.abs(numericPrice * 100 - Math.round(numericPrice * 100)) > 1e-8) {
            errors.price = allowZeroPrice
                ? "Price must be a non-negative amount of 100000 or less with at most two decimal places."
                : "Price must be greater than zero and no more than 100000 with at most two decimal places.";
        } else {
            normalized.price = numericPrice;
        }
    }
    if (Object.hasOwn(body, "is_active")) {
        if (typeof body.is_active !== "boolean") errors.is_active = "is_active must be a boolean.";
        else normalized.is_active = body.is_active;
    } else if (creating) {
        normalized.is_active = true;
    }

    if (!creating && !Object.keys(normalized).length && !Object.keys(errors).length) {
        errors.body = "Provide at least one option field to update.";
    }
    return { errors: Object.keys(errors).length ? errors : null, normalized };
}

async function readOrder(executor, orderId) {
    const [orders] = await executor.query(
        `SELECT o.id, o.user_id, u.name AS account_name, u.email AS customer_email,
                o.status, o.status_reason, o.estimated_prep_minutes, o.subtotal, o.discount, o.delivery_discount, o.delivery_fee,
                o.platform_fee, o.packaging_fee, o.tax_amount, o.tip, o.total_amount,
                o.customer_name, o.phone, o.address, o.city, o.pincode,
                o.delivery_option, o.delivery_instructions, o.no_cutlery,
                o.payment_method, o.payment_status, o.coupon_code, o.created_at, o.updated_at
         FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = ?`,
        [orderId],
    );
    if (!orders.length) return null;
    const [statusHistory] = await executor.query(
        `SELECT JSON_UNQUOTE(JSON_EXTRACT(details, '$.from')) AS from_status,
                JSON_UNQUOTE(JSON_EXTRACT(details, '$.to')) AS to_status, created_at
         FROM admin_audit_logs
         WHERE entity_type = 'order' AND entity_id = ? AND action = 'order.status_changed'
         ORDER BY created_at, id`,
        [String(orderId)],
    );
    const [rawItems] = await executor.query(
        `SELECT id, food_id, food_name_snapshot, base_price_snapshot,
                variant_id_snapshot, variant_name_snapshot, variant_price_snapshot,
                price_snapshot, quantity, item_subtotal, cooking_instructions
         FROM order_items WHERE order_id = ? ORDER BY id`,
        [orderId],
    );
    const items = await attachAddonSnapshots(executor, rawItems);
    const [comboRows] = await executor.query(
        `SELECT id, order_id, combo_id, combo_name_snapshot AS food_name_snapshot,
                combo_image_snapshot AS food_image, combo_price_snapshot AS price_snapshot,
                quantity, item_subtotal, included_items_snapshot, 'combo' AS item_type
         FROM order_combo_items WHERE order_id = ? ORDER BY id`, [orderId],
    );
    for (const item of comboRows) {
        if (typeof item.included_items_snapshot === "string") { try { item.included_items_snapshot = JSON.parse(item.included_items_snapshot); } catch { item.included_items_snapshot = []; } }
        items.push({ ...item, type: "combo", items: item.included_items_snapshot || [] });
    }
    return { ...orders[0], items, status_history: statusHistory };
}

router.get("/dashboard", async (req, res) => {
    const period = req.query.period === undefined ? "last7" : req.query.period;
    if (typeof period !== "string" || !Object.hasOwn(PERIOD_DAYS, period)) {
        return res.status(400).json({ status: "error", message: "Choose today, yesterday, last7, or last30." });
    }
    try {
        const [[databaseDate]] = await pool.query("SELECT DATE_FORMAT(CURRENT_DATE(), '%Y-%m-%d') AS today");
        const dateRanges = resolveDashboardPeriod(period, databaseDate.today);
        const [[summary]] = await pool.query(
            `SELECT COUNT(*) AS totalOrders,
                    COALESCE(SUM(status = 'Pending'), 0) AS pendingOrders,
                    COALESCE(SUM(status IN ('Delivered', 'Completed')), 0) AS completedOrders,
                    COALESCE(SUM(status = 'Cancelled'), 0) AS cancelledOrders,
                    COALESCE(SUM(CASE WHEN status <> 'Cancelled' THEN total_amount ELSE 0 END), 0) AS totalSales
             FROM orders`,
        );
        const [[foodSummary]] = await pool.query("SELECT COUNT(*) AS totalFoods FROM foods");
        const [[availableFoodSummary]] = await pool.query("SELECT COUNT(*) AS availableFoods FROM foods WHERE is_available = TRUE");
        const [[customerSummary]] = await pool.query("SELECT COUNT(*) AS totalCustomers FROM users WHERE role = 'user'");
        const [[revenueSummary]] = await pool.query("SELECT COALESCE(SUM(total_amount), 0) AS totalRevenue FROM orders WHERE status IN ('Delivered', 'Completed') AND payment_status <> 'Failed'");
        const [[periodStats]] = await pool.query(
            `SELECT
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? AND status IN ('Delivered', 'Completed') AND payment_status <> 'Failed' THEN total_amount ELSE 0 END), 0) AS currentRevenue,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? AND status IN ('Delivered', 'Completed') AND payment_status <> 'Failed' THEN total_amount ELSE 0 END), 0) AS previousRevenue,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END), 0) AS currentOrders,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN 1 ELSE 0 END), 0) AS previousOrders,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? AND status IN ('Delivered', 'Completed') AND payment_status <> 'Failed' THEN 1 ELSE 0 END), 0) AS currentRevenueOrders,
                COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? AND status IN ('Delivered', 'Completed') AND payment_status <> 'Failed' THEN 1 ELSE 0 END), 0) AS previousRevenueOrders
             FROM orders
             WHERE created_at >= ? AND created_at < ?`,
            [
                dateRanges.current.start, dateRanges.current.end,
                dateRanges.previous.start, dateRanges.previous.end,
                dateRanges.current.start, dateRanges.current.end,
                dateRanges.previous.start, dateRanges.previous.end,
                dateRanges.current.start, dateRanges.current.end,
                dateRanges.previous.start, dateRanges.previous.end,
                dateRanges.previous.start, dateRanges.current.end,
            ],
        );
        const currentRevenue = Number(periodStats.currentRevenue);
        const previousRevenue = Number(periodStats.previousRevenue);
        const currentRevenueOrders = Number(periodStats.currentRevenueOrders);
        const previousRevenueOrders = Number(periodStats.previousRevenueOrders);
        const currentAverageOrderValue = averageOrderValue(currentRevenue, currentRevenueOrders);
        const previousAverageOrderValue = averageOrderValue(previousRevenue, previousRevenueOrders);
        const [[activeOrderSummary]] = await pool.query(
            "SELECT COUNT(*) AS count FROM orders WHERE status IN ('Pending', 'Confirmed', 'Preparing', 'Ready')",
        );
        const [recentOrders] = await pool.query(
            `SELECT o.id, o.status, o.customer_name, o.total_amount, o.payment_method, o.created_at,
                    COALESCE(SUM(oi.quantity), 0) AS item_count
             FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
             GROUP BY o.id
             ORDER BY o.created_at DESC, o.id DESC LIMIT 8`,
        );
        const [preparationQueue] = await pool.query(
            `SELECT o.id, o.status, o.customer_name, o.created_at,
                    COALESCE(SUM(oi.quantity), 0) AS item_count,
                    COALESCE(GROUP_CONCAT(CONCAT(oi.food_name_snapshot, ' x ', oi.quantity) ORDER BY oi.id SEPARATOR ', '), '') AS items_summary
             FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
             WHERE o.status IN ('Pending', 'Confirmed', 'Preparing', 'Ready')
             GROUP BY o.id
             ORDER BY o.created_at ASC, o.id ASC LIMIT 8`,
        );
        const [statusDistribution] = await pool.query(
            "SELECT status, COUNT(*) AS count FROM orders GROUP BY status ORDER BY status",
        );
        const [monthlyRevenueRows] = await pool.query(
            `SELECT DATE_FORMAT(created_at, '%Y-%m') AS month, SUM(total_amount) AS revenue
             FROM orders WHERE status IN ('Delivered', 'Completed') AND payment_status <> 'Failed'
               AND created_at >= DATE_SUB(DATE_FORMAT(CURRENT_DATE, '%Y-%m-01'), INTERVAL 5 MONTH)
             GROUP BY DATE_FORMAT(created_at, '%Y-%m') ORDER BY month`,
        );
        const [orderTrendRows] = await pool.query(
            `SELECT DATE(created_at) AS day, COUNT(*) AS count FROM orders
             WHERE created_at >= DATE_SUB(CURRENT_DATE, INTERVAL 13 DAY)
             GROUP BY DATE(created_at) ORDER BY day`,
        );
        const hourlySeries = period === "today" || period === "yesterday";
        const [revenueRows] = await pool.query(
            hourlySeries
                ? `SELECT HOUR(created_at) AS interval_key, SUM(total_amount) AS revenue
                   FROM orders
                   WHERE created_at >= ? AND created_at < ? AND status IN ('Delivered', 'Completed') AND payment_status <> 'Failed'
                   GROUP BY HOUR(created_at) ORDER BY interval_key`
                : `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS interval_key, SUM(total_amount) AS revenue
                   FROM orders
                   WHERE created_at >= ? AND created_at < ? AND status IN ('Delivered', 'Completed') AND payment_status <> 'Failed'
                   GROUP BY DATE_FORMAT(created_at, '%Y-%m-%d') ORDER BY interval_key`,
            [dateRanges.current.start, dateRanges.current.end],
        );
        const revenueByInterval = new Map(revenueRows.map((entry) => [String(entry.interval_key), Number(entry.revenue)]));
        const revenueSeries = hourlySeries
            ? Array.from({ length: 24 }, (_, hour) => {
                const key = String(hour);
                return { key, label: `${String(hour).padStart(2, "0")}:00`, revenue: revenueByInterval.get(key) || 0 };
            })
            : Array.from({ length: PERIOD_DAYS[period] }, (_, index) => {
                const key = shiftDate(dateRanges.current.start, index);
                return { key, label: key, revenue: revenueByInterval.get(key) || 0 };
            });
        const [categoryRows] = await pool.query(
            `SELECT COALESCE(
                        NULLIF(TRIM(oi.category_name_snapshot), ''),
                        NULLIF(TRIM(fc.name), ''),
                        NULLIF(TRIM(f.category), ''),
                        'Category not recorded'
                    ) AS category,
                    SUM(oi.item_subtotal) AS revenue
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             LEFT JOIN foods f ON f.id = oi.food_id
             LEFT JOIN food_categories fc ON fc.id = f.category_id
             WHERE o.created_at >= ? AND o.created_at < ?
               AND o.status IN ('Delivered', 'Completed') AND o.payment_status <> 'Failed'
             GROUP BY COALESCE(
                 NULLIF(TRIM(oi.category_name_snapshot), ''),
                 NULLIF(TRIM(fc.name), ''),
                 NULLIF(TRIM(f.category), ''),
                 'Category not recorded'
             )
             ORDER BY revenue DESC`,
            [dateRanges.current.start, dateRanges.current.end],
        );
        const categoryRevenueTotal = categoryRows.reduce((total, entry) => total + Number(entry.revenue), 0);
        const categoryMix = categoryRows.map((entry) => ({
            category: entry.category,
            revenue: Number(entry.revenue),
            percentage: categoryRevenueTotal ? Math.round((Number(entry.revenue) / categoryRevenueTotal) * 1000) / 10 : 0,
        }));
        const [popularFoods] = await pool.query(
            `SELECT oi.food_id, oi.food_name_snapshot AS name, MAX(f.image) AS image,
                    MAX(f.price) AS current_price,
                    CASE WHEN COUNT(DISTINCT COALESCE(NULLIF(TRIM(oi.category_name_snapshot), ''), 'Category not recorded')) = 1
                         THEN MAX(COALESCE(NULLIF(TRIM(oi.category_name_snapshot), ''), 'Category not recorded'))
                         ELSE 'Multiple categories' END AS category,
                    SUM(oi.quantity) AS units_sold
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             LEFT JOIN foods f ON f.id = oi.food_id
             WHERE o.created_at >= ? AND o.created_at < ?
               AND o.status NOT IN ('Cancelled', 'Rejected')
             GROUP BY oi.food_id, oi.food_name_snapshot
             ORDER BY units_sold DESC, oi.food_id LIMIT 5`,
            [dateRanges.current.start, dateRanges.current.end],
        );
        const [unavailableFoods] = await pool.query(
            "SELECT id, name, category, price, image, is_available FROM foods WHERE is_available = FALSE ORDER BY id DESC LIMIT 5",
        );
        return res.json({
            status: "success",
            data: {
                periodSummary: {
                    key: period,
                    current: {
                        startDate: dateRanges.current.start,
                        endDate: shiftDate(dateRanges.current.end, -1),
                        revenue: currentRevenue,
                        orders: Number(periodStats.currentOrders),
                        averageOrderValue: currentAverageOrderValue,
                    },
                    previous: {
                        startDate: dateRanges.previous.start,
                        endDate: shiftDate(dateRanges.previous.end, -1),
                        revenue: previousRevenue,
                        orders: Number(periodStats.previousOrders),
                        averageOrderValue: previousAverageOrderValue,
                    },
                    change: {
                        revenue: percentageChange(currentRevenue, previousRevenue),
                        orders: percentageChange(Number(periodStats.currentOrders), Number(periodStats.previousOrders)),
                        averageOrderValue: percentageChange(currentAverageOrderValue, previousAverageOrderValue),
                    },
                },
                activeOrders: Number(activeOrderSummary.count),
                stats: {
                    totalOrders: Number(summary.totalOrders),
                    totalFoods: Number(foodSummary.totalFoods),
                    totalCustomers: Number(customerSummary.totalCustomers),
                    availableFoods: Number(availableFoodSummary.availableFoods),
                    totalRevenue: Number(revenueSummary.totalRevenue),
                    pendingOrders: Number(summary.pendingOrders),
                    completedOrders: Number(summary.completedOrders),
                    cancelledOrders: Number(summary.cancelledOrders),
                    totalSales: Number(summary.totalSales),
                },
                recentOrders,
                preparationQueue,
                unavailableFoods,
                revenueSeries,
                categoryMix,
                statusDistribution: statusDistribution.map((entry) => ({ status: entry.status, count: Number(entry.count) })),
                monthlyRevenue: monthlyRevenueRows.map((entry) => ({ month: entry.month, revenue: Number(entry.revenue) })),
                orderTrends: orderTrendRows.map((entry) => ({ day: entry.day, count: Number(entry.count) })),
                popularFoods: popularFoods.map((entry) => ({ ...entry, units_sold: Number(entry.units_sold) })),
            },
        });
    } catch (error) {
        console.error("Admin dashboard error:", error.code || "UNKNOWN", error.message);
        return res.status(500).json({ status: "error", message: "Could not load dashboard data." });
    }
});

router.get("/manager/dashboard", async (_req, res) => {
    try {
        const [[summary]] = await pool.query(
            `SELECT
                COUNT(*) AS all_orders,
                SUM(status = 'Pending') AS incoming_orders,
                SUM(status IN ('Confirmed', 'Preparing')) AS preparing_orders,
                SUM(status = 'Ready') AS ready_orders,
                SUM(status IN ('Delivered', 'Completed')) AS delivered_orders
             FROM orders
             WHERE created_at >= CURRENT_DATE()`
        );
        const [queue] = await pool.query(
            `SELECT o.id, o.status, o.delivery_option, o.customer_name, o.created_at,
                    COUNT(oi.id) AS item_count
             FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id
             WHERE o.status IN ('Pending', 'Confirmed', 'Preparing', 'Ready')
             GROUP BY o.id ORDER BY o.created_at ASC LIMIT 8`
        );
        return res.json({
            status: "success",
            data: {
                today: Object.fromEntries(Object.entries(summary).map(([key, value]) => [key, Number(value || 0)])),
                queue,
            },
        });
    } catch (error) {
        console.error("Manager dashboard error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load the operations overview." });
    }
});

router.get("/customers", async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    const where = search ? "AND (u.name LIKE ? OR u.email LIKE ? OR EXISTS (SELECT 1 FROM orders sx WHERE sx.user_id = u.id AND sx.phone LIKE ?))" : "";
    const values = search ? [`%${search}%`, `%${search}%`, `%${search}%`] : [];
    try {
        const [[count]] = await pool.query(`SELECT COUNT(*) AS total FROM users u WHERE u.role = 'user' ${where}`, values);
        const [customers] = await pool.query(
            `SELECT u.id, u.name, u.email, u.account_status, u.created_at,
                    (SELECT ox.phone FROM orders ox WHERE ox.user_id = u.id ORDER BY ox.created_at DESC, ox.id DESC LIMIT 1) AS phone,
                    COUNT(o.id) AS order_count,
                    COALESCE(SUM(CASE WHEN o.status <> 'Cancelled' THEN o.total_amount ELSE 0 END), 0) AS lifetime_spend
             FROM users u LEFT JOIN orders o ON o.user_id = u.id
             WHERE u.role = 'user' ${where}
             GROUP BY u.id, u.name, u.email ORDER BY u.id DESC LIMIT ? OFFSET ?`,
            [...values, limit, (page - 1) * limit],
        );
        return res.json({ status: "success", data: customers, pagination: { page, limit, total: Number(count.total) } });
    } catch (error) {
        console.error("Admin customer list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load customers." });
    }
});

router.get("/customers/:id", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Customer not found." });
    try {
        const [users] = await pool.query("SELECT id, name, email, role, account_status, created_at FROM users WHERE id = ? AND role = 'user'", [req.params.id]);
        if (!users.length) return res.status(404).json({ status: "error", message: "Customer not found." });
        const [orders] = await pool.query(
            `SELECT id, status, total_amount, payment_status, created_at FROM orders
             WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`,
            [req.params.id],
        );
        return res.json({ status: "success", customer: users[0], orders });
    } catch (error) {
        console.error("Admin customer details error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load customer details." });
    }
});

router.patch("/customers/:id/status", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Customer not found." });
    const accountStatus = req.body?.account_status;
    if (!["active", "inactive"].includes(accountStatus)) return res.status(400).json({ status: "error", message: "Account status must be active or inactive." });
    try {
        const [updated] = await pool.query("UPDATE users SET account_status = ? WHERE id = ? AND role = 'user'", [accountStatus, req.params.id]);
        if (!updated.affectedRows) return res.status(404).json({ status: "error", message: "Customer not found." });
        await auditAdminAction({ actorUserId: req.user.id, action: `customer.${accountStatus}`, entityType: "customer", entityId: req.params.id, details: { account_status: accountStatus } });
        return res.json({ status: "success", message: `Customer account ${accountStatus}.`, account_status: accountStatus });
    } catch (error) {
        console.error("Admin customer status update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update customer account status." });
    }
});

async function initializeManagerPermissions(connection, managerId, actorId) {
    for (const permissionKey of MANAGER_PERMISSION_KEYS) {
        await connection.query(
            `INSERT INTO user_permission_assignments (user_id, permission_key, is_allowed, granted_by)
             VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE is_allowed = VALUES(is_allowed), granted_by = VALUES(granted_by), updated_at = CURRENT_TIMESTAMP`,
            [managerId, permissionKey, DEFAULT_MANAGER_PERMISSIONS.includes(permissionKey) ? 1 : 0, actorId],
        );
    }
}

router.get("/team", superAdminMiddleware, async (_req, res) => {
    try {
        const [team] = await pool.query(
            `SELECT u.id, u.name, u.email, u.role, u.account_status, u.created_at,
                    COALESCE(l.approval_limit, 0) AS refund_approval_limit
             FROM users u LEFT JOIN manager_refund_limits l ON l.manager_user_id = u.id
             WHERE u.role IN ('admin', 'manager', 'super_admin') ORDER BY u.role DESC, u.name`,
        );
        return res.json({ status: "success", data: team });
    } catch (error) {
        console.error("Admin team list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load administrator accounts." });
    }
});

router.put("/team/:id/refund-limit", superAdminMiddleware, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Manager account not found." });
    const limit = Number(req.body?.approval_limit);
    if (!Number.isFinite(limit) || limit < 0 || limit > 10000000) return res.status(400).json({ status: "error", message: "Refund approval limit must be between 0 and 10000000." });
    let connection;
    try {
        connection = await pool.getConnection(); await connection.beginTransaction();
        const [users] = await connection.query("SELECT id, role FROM users WHERE id = ? FOR UPDATE", [req.params.id]);
        if (!users.length || !["manager", "admin"].includes(users[0].role)) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Manager account not found." }); }
        const [[previousRow]] = await connection.query("SELECT approval_limit FROM manager_refund_limits WHERE manager_user_id = ?", [req.params.id]);
        await connection.query("INSERT INTO manager_refund_limits (manager_user_id, approval_limit, updated_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE approval_limit = VALUES(approval_limit), updated_by = VALUES(updated_by)", [req.params.id, limit, req.user.id]);
        await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'manager.refund_limit_changed', 'user', ?, ?)", [req.user.id, String(req.params.id), JSON.stringify({ previous: Number(previousRow?.approval_limit || 0), new: limit })]);
        await connection.commit();
        return res.json({ status: "success", message: "Manager refund approval limit saved.", approval_limit: limit });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Manager refund limit error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not save Manager refund approval limit." });
    } finally { connection?.release(); }
});

router.post("/team", superAdminMiddleware, async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = req.body?.temporary_password;
    const status = req.body?.account_status || "active";
    if (!name || name.length > 100 || !isValidStaffEmail(email)) return res.status(400).json({ status: "error", message: "Enter a valid name and email address." });
    if (!validateKitchenPassword(password) || req.body?.confirm_password !== password) return res.status(400).json({ status: "error", message: "Enter matching temporary passwords that meet the password requirements." });
    if (!["active", "inactive"].includes(status)) return res.status(400).json({ status: "error", message: "Choose a valid account status." });
    let connection;
    try {
        const passwordHash = await bcrypt.hash(password, 12);
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [existing] = await connection.query("SELECT id FROM users WHERE email = ? LIMIT 1", [email]);
        if (existing.length) { await connection.rollback(); return res.status(409).json({ status: "error", message: "An account with this email already exists." }); }
        const [created] = await connection.query(
            "INSERT INTO users (name, email, password, role, account_status, must_change_password) VALUES (?, ?, ?, 'manager', ?, 1)",
            [name, email, passwordHash, status],
        );
        await initializeManagerPermissions(connection, created.insertId, req.user.id);
        await connection.query(
            "INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'manager.created', 'user', ?, ?)",
            [req.user.id, String(created.insertId), JSON.stringify({ name, email, role: "manager", account_status: status, must_change_password: true })],
        );
        await connection.commit();
        return res.status(201).json({ status: "success", message: "Manager account created with a temporary password.", manager: { id: created.insertId, name, email, role: "manager", account_status: status, must_change_password: true } });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: "An account with this email already exists." });
        console.error("Manager creation error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not create this Manager account." });
    } finally { connection?.release(); }
});

router.patch("/team/:id/status", superAdminMiddleware, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id) || !["active", "inactive"].includes(req.body?.account_status)) return res.status(400).json({ status: "error", message: "Choose a valid account and status." });
    if (Number(req.params.id) === Number(req.user.id)) return res.status(400).json({ status: "error", message: "You cannot deactivate your own account." });
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [rows] = await connection.query("SELECT role, account_status FROM users WHERE id = ? FOR UPDATE", [req.params.id]);
        if (!rows.length || !["manager", "admin"].includes(rows[0].role)) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Manager account not found." }); }
        const previous = rows[0].account_status;
        await connection.query("UPDATE users SET account_status = ? WHERE id = ?", [req.body.account_status, req.params.id]);
        if (req.body.account_status === "inactive") await connection.query("UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL", [req.params.id]);
        await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, ?, 'user', ?, ?)", [req.user.id, `manager.${req.body.account_status}`, String(req.params.id), JSON.stringify({ previous, new: req.body.account_status, sessions_revoked: req.body.account_status === "inactive" })]);
        await connection.commit();
        return res.json({ status: "success", message: `Manager account ${req.body.account_status}.`, account_status: req.body.account_status });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Manager account status error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update Manager account status." });
    } finally { connection?.release(); }
});

router.put("/team/:id", superAdminMiddleware, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Manager account not found." });
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!name || name.length > 100 || !isValidStaffEmail(email) || req.body?.email_confirmed_by_owner !== true) return res.status(400).json({ status: "error", message: "Enter valid profile details and confirm the email address was verified." });
    try {
        const [rows] = await pool.query("SELECT name, email, role FROM users WHERE id = ?", [req.params.id]);
        if (!rows.length || !["manager", "admin"].includes(rows[0].role)) return res.status(404).json({ status: "error", message: "Manager account not found." });
        const existing = rows[0];
        const [duplicates] = await pool.query("SELECT id FROM users WHERE email = ? AND id <> ? LIMIT 1", [email, req.params.id]);
        if (duplicates.length) return res.status(409).json({ status: "error", message: "An account with this email already exists." });
        const previous = { name: existing.name, email: existing.email };
        await pool.query("UPDATE users SET name = ?, email = ? WHERE id = ?", [name, email, req.params.id]);
        await auditAdminAction({ actorUserId: req.user.id, action: "manager.profile_updated", entityType: "user", entityId: req.params.id, details: { previous, new: { name, email } } });
        return res.json({ status: "success", message: "Manager profile updated." });
    } catch (error) {
        if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: "An account with this email already exists." });
        console.error("Manager profile update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update Manager profile." });
    }
});

router.post("/team/:id/password-reset", superAdminMiddleware, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Manager account not found." });
    const password = req.body?.temporary_password;
    if (!validateKitchenPassword(password) || req.body?.confirm_password !== password) return res.status(400).json({ status: "error", message: "Enter matching temporary passwords that meet the password requirements." });
    let connection;
    try {
        const passwordHash = await bcrypt.hash(password, 12);
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [rows] = await connection.query("SELECT role FROM users WHERE id = ? FOR UPDATE", [req.params.id]);
        if (!rows.length || !["manager", "admin"].includes(rows[0].role)) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Manager account not found." }); }
        await connection.query("UPDATE users SET password = ?, must_change_password = 1 WHERE id = ?", [passwordHash, req.params.id]);
        await connection.query("UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL", [req.params.id]);
        await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'manager.password_reset', 'user', ?, JSON_OBJECT('must_change_password', true, 'sessions_revoked', true))", [req.user.id, String(req.params.id)]);
        await connection.commit();
        return res.json({ status: "success", message: "Temporary password set; existing sessions were revoked." });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Manager password reset error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not reset this Manager password." });
    } finally { connection?.release(); }
});

router.get("/team/:id/permissions", superAdminMiddleware, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Manager account not found." });
    try {
        const [users] = await pool.query("SELECT id, role, name FROM users WHERE id = ? AND role IN ('manager', 'admin')", [req.params.id]);
        if (!users.length) return res.status(404).json({ status: "error", message: "Manager account not found." });
        const [rows] = await pool.query("SELECT permission_key, is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key IN (?)", [req.params.id, MANAGER_PERMISSION_KEYS]);
        const overrides = Object.fromEntries(rows.map((row) => [row.permission_key, Boolean(row.is_allowed)]));
        const permissions = Object.fromEntries(MANAGER_PERMISSION_KEYS.map((key) => [key, Object.hasOwn(overrides, key) ? overrides[key] : DEFAULT_MANAGER_PERMISSIONS.includes(key)]));
        return res.json({ status: "success", manager: users[0], permissions, definitions: MANAGER_PERMISSION_KEYS.map((key) => ({ key, default_allowed: DEFAULT_MANAGER_PERMISSIONS.includes(key) })) });
    } catch (error) {
        console.error("Manager permissions lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load Manager permissions." });
    }
});

router.put("/team/:id/permissions", superAdminMiddleware, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Manager account not found." });
    if (Number(req.params.id) === Number(req.user.id)) return res.status(400).json({ status: "error", message: "You cannot change your own permissions." });
    const permissions = req.body?.permissions;
    if (!permissions || typeof permissions !== "object" || Array.isArray(permissions) || Object.keys(permissions).some((key) => !MANAGER_PERMISSION_KEYS.includes(key)) || Object.values(permissions).some((value) => typeof value !== "boolean")) {
        return res.status(400).json({ status: "error", message: "Provide boolean values for supported Manager permissions." });
    }
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [users] = await connection.query("SELECT id, role FROM users WHERE id = ? FOR UPDATE", [req.params.id]);
        if (!users.length || !["manager", "admin"].includes(users[0].role)) { await connection.rollback(); return res.status(404).json({ status: "error", message: "Manager account not found." }); }
        const [oldRows] = await connection.query("SELECT permission_key, is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key IN (?)", [req.params.id, MANAGER_PERMISSION_KEYS]);
        const oldMap = Object.fromEntries(oldRows.map((row) => [row.permission_key, Boolean(row.is_allowed)]));
        const previous = Object.fromEntries(MANAGER_PERMISSION_KEYS.map((key) => [key, Object.hasOwn(oldMap, key) ? oldMap[key] : DEFAULT_MANAGER_PERMISSIONS.includes(key)]));
        const next = Object.fromEntries(MANAGER_PERMISSION_KEYS.map((key) => [key, permissions[key] ?? DEFAULT_MANAGER_PERMISSIONS.includes(key)]));
        await initializeManagerPermissions(connection, Number(req.params.id), req.user.id);
        for (const key of MANAGER_PERMISSION_KEYS) {
            await connection.query("UPDATE user_permission_assignments SET is_allowed = ?, granted_by = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND permission_key = ?", [next[key] ? 1 : 0, req.user.id, req.params.id, key]);
        }
        await connection.query("INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'manager.permissions_changed', 'user', ?, ?)", [req.user.id, String(req.params.id), JSON.stringify({ previous, new: next })]);
        await connection.commit();
        return res.json({ status: "success", message: "Manager permissions updated.", permissions: next });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Manager permissions update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update Manager permissions." });
    } finally { connection?.release(); }
});

router.patch("/team/:id/role", superAdminMiddleware, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Account not found." });
    const role = req.body?.role;
    if (!["user", "admin", "manager", "super_admin"].includes(role)) return res.status(400).json({ status: "error", message: "Choose a supported role." });
    if (Number(req.params.id) === Number(req.user.id)) return res.status(400).json({ status: "error", message: "You cannot change your own role." });
    try {
        const [targetRows] = await pool.query("SELECT role FROM users WHERE id = ?", [req.params.id]);
        if (!targetRows.length) return res.status(404).json({ status: "error", message: "Account not found." });
        const previousRole = targetRows[0].role;
        if (previousRole === "super_admin" && role !== "super_admin") {
            const [[count]] = await pool.query("SELECT COUNT(*) AS total FROM users WHERE role = 'super_admin' AND account_status = 'active'");
            if (Number(count.total) <= 1) return res.status(409).json({ status: "error", message: "At least one active Super Admin must remain." });
        }
        await pool.query("UPDATE users SET role = ? WHERE id = ?", [role, req.params.id]);
        await auditAdminAction({ actorUserId: req.user.id, action: "role.changed", entityType: "user", entityId: req.params.id, details: { from: previousRole, to: role } });
        return res.json({ status: "success", message: "Account role updated.", role });
    } catch (error) {
        console.error("Admin role update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update this account role." });
    }
});

router.get("/settings", async (req, res) => {
    try {
        const settings = await getAppSettings();
        return res.json({ status: "success", settings });
    } catch (error) {
        console.error("Admin settings lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load application settings." });
    }
});

router.put("/settings", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const allowed = [
        "delivery_fee", "platform_fee", "tax_percent", "prep_time_minutes", "restaurant_open", "notifications_enabled",
        "pause_orders", "min_order_amount", "opening_hours", "allowed_pincodes", "restaurant_latitude",
        "restaurant_longitude", "delivery_radius_km",
    ];
    const updates = Object.fromEntries(Object.entries(body).filter(([key]) => allowed.includes(key)));
    if (!Object.keys(updates).length) return res.status(400).json({ status: "error", message: "No supported settings were provided." });
    for (const key of ["delivery_fee", "platform_fee", "tax_percent", "prep_time_minutes"]) {
        if (Object.hasOwn(updates, key) && (!Number.isFinite(Number(updates[key])) || Number(updates[key]) < (key === "prep_time_minutes" ? 5 : 0) || Number(updates[key]) > (key === "tax_percent" ? 30 : key === "prep_time_minutes" ? 240 : 10000) || (key === "prep_time_minutes" && !Number.isInteger(Number(updates[key]))))) {
            return res.status(400).json({ status: "error", message: `${key} is outside its allowed range.` });
        }
        if (Object.hasOwn(updates, key)) updates[key] = Number(updates[key]);
    }
    for (const key of ["restaurant_open", "notifications_enabled"]) {
        if (Object.hasOwn(updates, key) && typeof updates[key] !== "boolean") return res.status(400).json({ status: "error", message: `${key} must be true or false.` });
    }
    for (const key of ["pause_orders"]) {
        if (Object.hasOwn(updates, key) && typeof updates[key] !== "boolean") return res.status(400).json({ status: "error", message: "Pause orders must be true or false." });
    }
    for (const key of ["min_order_amount", "delivery_radius_km"]) {
        if (Object.hasOwn(updates, key) && (!Number.isFinite(Number(updates[key])) || Number(updates[key]) < 0 || Number(updates[key]) > 100000)) {
            return res.status(400).json({ status: "error", message: `${key} must be zero or a positive amount.` });
        }
        if (Object.hasOwn(updates, key)) updates[key] = Number(updates[key]);
    }
    if (Object.hasOwn(updates, "allowed_pincodes")) {
        if (!Array.isArray(updates.allowed_pincodes)) {
            return res.status(400).json({ status: "error", message: "Allowed pincodes must be a list of 6-digit values." });
        }
        const pincodes = updates.allowed_pincodes.map((pincode) => String(pincode).trim());
        if (pincodes.some((pincode) => !/^\d{6}$/.test(pincode))) {
            return res.status(400).json({ status: "error", message: "Allowed pincodes must be a list of 6-digit values." });
        }
        updates.allowed_pincodes = [...new Set(pincodes)];
    }
    if (Object.hasOwn(updates, "opening_hours")) {
        const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
        const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
        const toMinutes = (value) => {
            const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
            return match ? Number(match[1]) * 60 + Number(match[2]) : null;
        };
        if (!updates.opening_hours || typeof updates.opening_hours !== "object" ||
            days.some((day) => !Array.isArray(updates.opening_hours[day]))) {
            return res.status(400).json({ status: "error", message: "Opening hours must include every day with valid open and close times." });
        }
        for (const day of days) {
            const slots = updates.opening_hours[day];
            if (slots.some((slot) => !slot || !timePattern.test(slot.open || "") || !timePattern.test(slot.close || "") ||
                toMinutes(slot.open) >= toMinutes(slot.close))) {
                return res.status(400).json({ status: "error", message: `${day} has invalid or overlapping time slots.` });
            }
            const orderedSlots = slots.map((slot) => ({ open: toMinutes(slot.open), close: toMinutes(slot.close) }))
                .sort((first, second) => first.open - second.open);
            if (orderedSlots.some((slot, index) => index > 0 && slot.open < orderedSlots[index - 1].close)) {
                return res.status(400).json({ status: "error", message: `${day} has invalid or overlapping time slots.` });
            }
        }
    }
    for (const key of ["restaurant_latitude", "restaurant_longitude"]) {
        if (Object.hasOwn(updates, key) && updates[key] !== null &&
            (!Number.isFinite(Number(updates[key])) || Number(updates[key]) < (key === "restaurant_latitude" ? -90 : -180) || Number(updates[key]) > (key === "restaurant_latitude" ? 90 : 180))) {
            return res.status(400).json({ status: "error", message: `${key} is invalid.` });
        }
        if (Object.hasOwn(updates, key) && updates[key] !== null) updates[key] = Number(updates[key]);
    }
    try {
        const before = await getAppSettings();
        for (const [key, value] of Object.entries(updates)) {
            await pool.query(
                `INSERT INTO app_settings (setting_key, setting_value, updated_by) VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
                [key, JSON.stringify(value), req.user.id],
            );
            await auditAdminAction({ actorUserId: req.user.id, action: "settings.updated", entityType: "setting", entityId: key, details: { from: before[key], to: value } });
        }
        return res.json({ status: "success", message: "Settings saved.", settings: await getAppSettings() });
    } catch (error) {
        console.error("Admin settings update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not save application settings." });
    }
});

function validateCouponBody(body, { partial = false } = {}) {
    const errors = {};
    const has = (key) => Object.hasOwn(body, key);
    if (!partial || has("code")) {
        if (typeof body.code !== "string" || !/^[A-Z0-9_-]{3,32}$/i.test(body.code.trim())) errors.code = "Coupon code must contain 3–32 letters, numbers, hyphen or underscore.";
    }
    if (!partial || has("type")) {
        if (!["percent", "flat"].includes(body.type)) errors.type = "Coupon type must be percent or flat.";
    }
    if (!partial || has("value")) {
        const value = Number(body.value);
        if (!Number.isFinite(value) || value <= 0 || value > (body.type === "percent" ? 100 : 100000)) errors.value = "Coupon value is outside the allowed range.";
    }
    if (has("min_order") && (!Number.isFinite(Number(body.min_order)) || Number(body.min_order) < 0 || Number(body.min_order) > 100000)) errors.min_order = "Minimum order is invalid.";
    if (has("max_discount") && body.max_discount !== null && (!Number.isFinite(Number(body.max_discount)) || Number(body.max_discount) <= 0 || Number(body.max_discount) > 100000)) errors.max_discount = "Maximum discount is invalid.";
    for (const key of ["usage_limit", "per_user_limit"]) {
        if (has(key) && body[key] !== null && (!Number.isInteger(Number(body[key])) || Number(body[key]) < 1 || Number(body[key]) > 1000000)) errors[key] = "Usage limit must be a positive whole number.";
    }
    if (has("start_date") && body.start_date !== null && Number.isNaN(Date.parse(body.start_date))) errors.start_date = "Start date is invalid.";
    if (has("end_date") && body.end_date !== null && Number.isNaN(Date.parse(body.end_date))) errors.end_date = "End date is invalid.";
    if (has("active") && typeof body.active !== "boolean") errors.active = "Active must be true or false.";
    return Object.keys(errors).length ? errors : null;
}

router.get("/coupons", async (req, res) => {
    try {
        const [coupons] = await pool.query(
            `SELECT c.*,
                    (SELECT COUNT(*) FROM coupon_usages cu WHERE cu.coupon_id = c.id) AS used_count
             FROM coupons c ORDER BY c.active DESC, c.created_at DESC`,
        );
        return res.json({ status: "success", data: coupons });
    } catch (error) {
        console.error("Admin coupon list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load coupons." });
    }
});

router.post("/coupons", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const errors = validateCouponBody(body);
    if (errors) return res.status(400).json({ status: "error", message: "Check the coupon details.", errors });
    if (body.start_date && body.end_date && Date.parse(body.start_date) > Date.parse(body.end_date)) {
        return res.status(400).json({ status: "error", message: "End date must be after the start date.", errors: { end_date: "End date must be after the start date." } });
    }
    try {
        const [result] = await pool.query(
            `INSERT INTO coupons (code, type, value, min_order, max_discount, start_date, end_date, usage_limit, per_user_limit, active, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                body.code.trim().toUpperCase(), body.type, Number(body.value), Number(body.min_order || 0),
                body.max_discount === null || body.max_discount === "" ? null : Number(body.max_discount),
                body.start_date || null, body.end_date || null,
                body.usage_limit === null || body.usage_limit === "" ? null : Number(body.usage_limit),
                body.per_user_limit === null || body.per_user_limit === "" ? null : Number(body.per_user_limit),
                body.active !== false, req.user.id,
            ],
        );
        await auditAdminAction({ actorUserId: req.user.id, action: "coupon.created", entityType: "coupon", entityId: result.insertId, details: { code: body.code.trim().toUpperCase(), type: body.type } });
        const [[coupon]] = await pool.query("SELECT * FROM coupons WHERE id = ?", [result.insertId]);
        return res.status(201).json({ status: "success", message: "Coupon created.", coupon });
    } catch (error) {
        if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: "That coupon code already exists." });
        console.error("Admin coupon create error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not create the coupon." });
    }
});

router.patch("/coupons/:id", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Coupon not found." });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const errors = validateCouponBody(body, { partial: true });
    if (errors) return res.status(400).json({ status: "error", message: "Check the coupon details.", errors });
    const allowed = ["code", "type", "value", "min_order", "max_discount", "start_date", "end_date", "usage_limit", "per_user_limit", "active"];
    const updates = Object.fromEntries(Object.entries(body).filter(([key]) => allowed.includes(key)));
    if (!Object.keys(updates).length) return res.status(400).json({ status: "error", message: "No supported coupon fields were provided." });
    if (Object.hasOwn(updates, "code")) updates.code = updates.code.trim().toUpperCase();
    for (const key of ["value", "min_order", "max_discount", "usage_limit", "per_user_limit"]) {
        if (Object.hasOwn(updates, key) && updates[key] !== null && updates[key] !== "") updates[key] = Number(updates[key]);
    }
    try {
        const fields = Object.keys(updates).map((key) => `${key} = ?`);
        const values = Object.keys(updates).map((key) => updates[key]);
        const [result] = await pool.query(`UPDATE coupons SET ${fields.join(", ")} WHERE id = ?`, [...values, req.params.id]);
        if (!result.affectedRows) return res.status(404).json({ status: "error", message: "Coupon not found." });
        await auditAdminAction({ actorUserId: req.user.id, action: "coupon.updated", entityType: "coupon", entityId: req.params.id, details: updates });
        const [[coupon]] = await pool.query("SELECT * FROM coupons WHERE id = ?", [req.params.id]);
        return res.json({ status: "success", message: "Coupon updated.", coupon });
    } catch (error) {
        if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: "That coupon code already exists." });
        console.error("Admin coupon update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update the coupon." });
    }
});

router.delete("/coupons/:id", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Coupon not found." });
    try {
        const [[coupon]] = await pool.query("SELECT code FROM coupons WHERE id = ?", [req.params.id]);
        if (!coupon) return res.status(404).json({ status: "error", message: "Coupon not found." });
        const [result] = await pool.query("DELETE FROM coupons WHERE id = ?", [req.params.id]);
        if (!result.affectedRows) return res.status(404).json({ status: "error", message: "Coupon not found." });
        await auditAdminAction({ actorUserId: req.user.id, action: "coupon.deleted", entityType: "coupon", entityId: req.params.id, details: { code: coupon.code } });
        return res.json({ status: "success", message: "Coupon deleted." });
    } catch (error) {
        if (error.code === "ER_ROW_IS_REFERENCED_2") return res.status(409).json({ status: "error", message: "This coupon has usage history and cannot be deleted. Deactivate it instead." });
        console.error("Admin coupon delete error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not delete the coupon." });
    }
});

router.get("/audit-logs", superAdminMiddleware, async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    try {
        const [[count]] = await pool.query("SELECT COUNT(*) AS total FROM admin_audit_logs");
        const [logs] = await pool.query(
            `SELECT a.id, a.action, a.entity_type, a.entity_id, a.details, a.created_at,
                    u.name AS actor_name, u.email AS actor_email
             FROM admin_audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
             ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`,
            [limit, (page - 1) * limit],
        );
        return res.json({ status: "success", data: logs, pagination: { page, limit, total: Number(count.total) } });
    } catch (error) {
        console.error("Admin audit list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load administrative activity." });
    }
});

router.get("/categories", async (req, res) => {
    try {
        const [categories] = await pool.query(
            `SELECT c.name, COUNT(f.id) AS food_count FROM food_categories c
             LEFT JOIN foods f ON f.category_id = c.id GROUP BY c.id, c.name ORDER BY c.name`,
        );
        return res.json({ status: "success", data: categories });
    } catch (error) {
        console.error("Admin category list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load categories." });
    }
});

router.post("/categories", async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name || name.length > 50) return res.status(400).json({ status: "error", message: "Category names must be between 1 and 50 characters." });
    try {
        const [created] = await pool.query("INSERT INTO food_categories (name) VALUES (?)", [name]);
        await auditAdminAction({ actorUserId: req.user.id, action: "category.created", entityType: "category", entityId: created.insertId, details: { name } });
        return res.status(201).json({ status: "success", message: "Category created.", category: { id: created.insertId, name, food_count: 0 } });
    } catch (error) {
        if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: "A category with that name already exists." });
        console.error("Admin category create error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not create this category." });
    }
});

router.patch("/categories", async (req, res) => {
    const currentName = typeof req.body?.currentName === "string" ? req.body.currentName.trim() : "";
    const nextName = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!currentName || !nextName || nextName.length > 50) {
        return res.status(400).json({ status: "error", message: "Category names must be between 1 and 50 characters." });
    }
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [[category]] = await connection.query("SELECT id FROM food_categories WHERE name = ? FOR UPDATE", [currentName]);
        if (!category) {
            await connection.rollback();
            return res.status(404).json({ status: "error", message: "Category not found." });
        }
        const [[duplicate]] = await connection.query("SELECT id FROM food_categories WHERE name = ? AND id <> ?", [nextName, category.id]);
        if (duplicate) {
            await connection.rollback();
            return res.status(409).json({ status: "error", message: "A category with that name already exists." });
        }
        let updatedFoods;
        try {
            await connection.query("UPDATE food_categories SET name = ? WHERE id = ?", [nextName, category.id]);
            [updatedFoods] = await connection.query("UPDATE foods SET category = ? WHERE category_id = ?", [nextName, category.id]);
            await connection.commit();
        } catch (error) {
            await connection.rollback();
            throw error;
        }
        await auditAdminAction({
            actorUserId: req.user.id,
            action: "category.renamed",
            entityType: "category",
            entityId: category.id,
            details: { from: currentName, to: nextName, reassigned_foods: updatedFoods.affectedRows },
        });
        return res.json({ status: "success", message: "Category updated.", updatedFoods: updatedFoods.affectedRows });
    } catch (error) {
        if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: "A category with that name already exists." });
        console.error("Admin category update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update this category." });
    } finally {
        connection?.release();
    }
});

router.delete("/categories", async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) return res.status(400).json({ status: "error", message: "A category name is required." });
    if (name.toLowerCase() === "uncategorized") return res.status(400).json({ status: "error", message: "The Uncategorized category cannot be removed." });
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [[category]] = await connection.query("SELECT id FROM food_categories WHERE name = ? FOR UPDATE", [name]);
        if (!category) {
            await connection.rollback();
            return res.status(404).json({ status: "error", message: "Category not found." });
        }
        const [[uncategorized]] = await connection.query("SELECT id FROM food_categories WHERE name = 'Uncategorized' FOR UPDATE");
        if (!uncategorized) {
            await connection.rollback();
            console.error("Admin category removal error: Uncategorized category is missing.");
            return res.status(500).json({ status: "error", message: "The fallback category is unavailable; this category was not removed." });
        }
        let updatedFoods;
        try {
            [updatedFoods] = await connection.query("UPDATE foods SET category = 'Uncategorized', category_id = ? WHERE category_id = ?", [uncategorized.id, category.id]);
            await connection.query("DELETE FROM food_categories WHERE id = ?", [category.id]);
            await connection.commit();
        } catch (error) {
            await connection.rollback();
            throw error;
        }
        await auditAdminAction({
            actorUserId: req.user.id,
            action: "category.deleted",
            entityType: "category",
            entityId: category.id,
            details: { name, reassigned_foods: updatedFoods.affectedRows },
        });
        return res.json({ status: "success", message: "Category removed; its food items were moved to Uncategorized.", updatedFoods: updatedFoods.affectedRows });
    } catch (error) {
        console.error("Admin category removal error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not remove this category." });
    } finally {
        connection?.release();
    }
});

router.get("/reviews", async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const clauses = [];
    const values = [];
    const approval = req.query.approval === "all" ? null : req.query.approval === "approved" ? 1 : 0;
    if (approval !== null) { clauses.push("r.is_approved = ?"); values.push(approval); }
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    const rating = req.query.rating === undefined || req.query.rating === "all" ? null : Number(req.query.rating);
    if (rating !== null) {
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ status: "error", message: "Rating filter must be from 1 to 5." });
        clauses.push("r.rating = ?"); values.push(rating);
    }
    if (search) {
        clauses.push("(f.name LIKE ? OR u.name LIKE ? OR u.email LIKE ? OR r.comment LIKE ? OR CAST(r.order_id AS CHAR) LIKE ?)");
        const like = `%${search}%`; values.push(like, like, like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
        const [[count]] = await pool.query(
            `SELECT COUNT(*) AS total FROM food_reviews r
             JOIN foods f ON f.id = r.food_id JOIN users u ON u.id = r.customer_id ${where}`,
            values,
        );
        const [reviews] = await pool.query(
            `SELECT r.id, r.customer_id, r.order_id, r.food_id, r.rating, r.comment, r.is_approved, r.created_at, r.updated_at,
                    f.name AS food_name, u.name AS customer_name, u.email AS customer_email
             FROM food_reviews r
             JOIN foods f ON f.id = r.food_id JOIN users u ON u.id = r.customer_id ${where}
             ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
            [...values, limit, (page - 1) * limit],
        );
        return res.json({ status: "success", data: reviews, pagination: { page, limit, total: Number(count.total) } });
    } catch (error) {
        console.error("Admin review list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load reviews." });
    }
});

router.patch("/reviews/:id/approve", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Review not found." });
    try {
        const [updated] = await pool.query("UPDATE food_reviews SET is_approved = 1 WHERE id = ?", [req.params.id]);
        if (!updated.affectedRows) return res.status(404).json({ status: "error", message: "Review not found." });
        await auditAdminAction({ actorUserId: req.user.id, action: "review.approved", entityType: "review", entityId: req.params.id });
        return res.json({ status: "success", message: "Review approved and published." });
    } catch (error) {
        console.error("Admin review approval error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not approve this review." });
    }
});

router.delete("/reviews/:id", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Review not found." });
    try {
        const [deleted] = await pool.query("DELETE FROM food_reviews WHERE id = ?", [req.params.id]);
        if (!deleted.affectedRows) return res.status(404).json({ status: "error", message: "Review not found." });
        await auditAdminAction({ actorUserId: req.user.id, action: "review.removed", entityType: "review", entityId: req.params.id });
        return res.json({ status: "success", message: "Review removed by an administrator." });
    } catch (error) {
        console.error("Admin review moderation error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not remove this review." });
    }
});

router.get("/foods", async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 100));
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    const category = typeof req.query.category === "string" ? req.query.category.trim().slice(0, 50) : "";
    const filters = [];
    const values = [];
    if (search) { filters.push("(name LIKE ? OR description LIKE ?)"); values.push(`%${search}%`, `%${search}%`); }
    if (category) { filters.push("category = ?"); values.push(category); }
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    try {
        const [[count]] = await pool.query(`SELECT COUNT(*) AS total FROM foods ${where}`, values);
        const [foods] = await pool.query(
            `SELECT id, name, category, description, price, image, cloudinary_public_id, rating, is_available, created_at
             FROM foods ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
            [...values, limit, (page - 1) * limit],
        );
        const [categoryRows] = await pool.query("SELECT DISTINCT category FROM foods WHERE category IS NOT NULL AND category <> '' ORDER BY category");
        return res.json({ status: "success", data: foods, categories: categoryRows.map((row) => row.category), pagination: { page, limit, total: Number(count.total) } });
    } catch (error) {
        console.error("Admin food list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load food items." });
    }
});

router.post("/foods", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const errors = validateFood(body);
    if (errors) return res.status(400).json({ status: "error", message: "Check the food details and try again.", errors });
    const food = normalizeFood(body);
    try {
        const categoryId = await ensureFoodCategory(food.category);
        const [result] = await pool.query(
            "INSERT INTO foods (name, category, category_id, description, price, image, cloudinary_public_id, rating, is_available) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [food.name, food.category, categoryId, food.description, food.price, food.image, food.cloudinary_public_id, food.rating, food.is_available],
        );
        const [[created]] = await pool.query("SELECT id, name, category, description, price, image, cloudinary_public_id, rating, is_available, created_at FROM foods WHERE id = ?", [result.insertId]);
        await auditAdminAction({ actorUserId: req.user.id, action: "food.created", entityType: "food", entityId: result.insertId, details: { name: food.name } });
        return res.status(201).json({ status: "success", message: "Food item created.", food: created });
    } catch (error) {
        console.error("Admin food create error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not create this food item." });
    }
});

router.put("/foods/:id", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Food item not found." });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const allowed = ["name", "category", "description", "price", "image", "cloudinary_public_id", "rating", "is_available"];
    const updates = Object.fromEntries(Object.entries(body).filter(([key]) => allowed.includes(key)));
    if (!Object.keys(updates).length) return res.status(400).json({ status: "error", message: "No valid food fields were provided." });
    const errors = validateFood(updates, { partial: true });
    if (errors) return res.status(400).json({ status: "error", message: "Check the food details and try again.", errors });
    try {
        const [existingRows] = await pool.query("SELECT id, name, category, description, price, image, cloudinary_public_id, rating, is_available FROM foods WHERE id = ?", [req.params.id]);
        if (!existingRows.length) return res.status(404).json({ status: "error", message: "Food item not found." });
        const existing = existingRows[0];
        if (Object.hasOwn(updates, "image") && !Object.hasOwn(updates, "cloudinary_public_id") && updates.image !== existing.image) {
            updates.cloudinary_public_id = null;
        }
        const food = normalizeFood({ ...existing, ...updates });
        if (Object.hasOwn(updates, "category")) {
            updates.category_id = await ensureFoodCategory(food.category);
        }
        const fields = [];
        const values = [];
        for (const key of Object.keys(updates)) {
            fields.push(`${key} = ?`);
            values.push(key === "category_id" ? updates.category_id : food[key]);
        }
        await pool.query(`UPDATE foods SET ${fields.join(", ")} WHERE id = ?`, [...values, req.params.id]);
        const [[updated]] = await pool.query("SELECT id, name, category, description, price, image, cloudinary_public_id, rating, is_available, created_at FROM foods WHERE id = ?", [req.params.id]);
        const auditDetails = { changed_fields: Object.keys(updates) };
        if (Object.hasOwn(updates, "price")) auditDetails.price = { previous: Number(existing.price), new: Number(updated.price) };
        await auditAdminAction({ actorUserId: req.user.id, action: "food.updated", entityType: "food", entityId: req.params.id, details: auditDetails });
        const cleanup = existing.cloudinary_public_id && existing.cloudinary_public_id !== updated.cloudinary_public_id
            ? await deleteFoodImageIfUnused(existing.cloudinary_public_id)
            : null;
        const cleanupWarning = cleanup && !cleanup.deleted && cleanup.reason !== "still_referenced";
        return res.json({
            status: "success",
            message: cleanupWarning ? "Food item updated. The previous Cloudinary image could not be removed." : "Food item updated.",
            food: updated,
        });
    } catch (error) {
        console.error("Admin food update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update this food item." });
    }
});

router.delete("/foods/:id", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Food item not found." });
    try {
        const [[food]] = await pool.query("SELECT cloudinary_public_id FROM foods WHERE id = ?", [req.params.id]);
        if (!food) return res.status(404).json({ status: "error", message: "Food item not found." });
        const [result] = await pool.query("DELETE FROM foods WHERE id = ?", [req.params.id]);
        if (!result.affectedRows) return res.status(404).json({ status: "error", message: "Food item not found." });
        await auditAdminAction({ actorUserId: req.user.id, action: "food.deleted", entityType: "food", entityId: req.params.id });
        const cleanup = food.cloudinary_public_id ? await deleteFoodImageIfUnused(food.cloudinary_public_id) : null;
        const cleanupWarning = cleanup && !cleanup.deleted && cleanup.reason !== "still_referenced";
        return res.json({
            status: "success",
            message: cleanupWarning ? "Food item deleted. Its Cloudinary image could not be removed." : "Food item deleted.",
        });
    } catch (error) {
        if (error.code === "ER_ROW_IS_REFERENCED_2") return res.status(409).json({ status: "error", message: "This item is part of an order and cannot be deleted. Mark it unavailable instead." });
        console.error("Admin food delete error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not delete this food item." });
    }
});

router.patch("/foods/:id/availability", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Food item not found." });
    if (typeof req.body?.is_available !== "boolean") return res.status(400).json({ status: "error", message: "is_available must be a boolean." });
    try {
        const [existing] = await pool.query("SELECT id FROM foods WHERE id = ?", [req.params.id]);
        if (!existing.length) return res.status(404).json({ status: "error", message: "Food item not found." });
        await pool.query("UPDATE foods SET is_available = ? WHERE id = ?", [req.body.is_available, req.params.id]);
        await auditAdminAction({ actorUserId: req.user.id, action: "food.availability_updated", entityType: "food", entityId: req.params.id, details: { is_available: req.body.is_available } });
        return res.json({ status: "success", message: "Availability updated." });
    } catch (error) {
        console.error("Admin food availability error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update availability." });
    }
});

router.get("/foods/:foodId/options", async (req, res) => {
    const { foodId } = req.params;
    if (!validId(foodId)) return res.status(404).json({ status: "error", message: "Food item not found." });
    try {
        const [foods] = await pool.query("SELECT id FROM foods WHERE id = ?", [foodId]);
        if (!foods.length) return res.status(404).json({ status: "error", message: "Food item not found." });
        const [variants] = await pool.query(
            "SELECT id, food_id, name, price, is_active, created_at, updated_at FROM food_variants WHERE food_id = ? ORDER BY id",
            [foodId],
        );
        const [addons] = await pool.query(
            "SELECT id, food_id, name, price, is_active, created_at, updated_at FROM food_addons WHERE food_id = ? ORDER BY id",
            [foodId],
        );
        return res.json({ status: "success", variants, addons });
    } catch (error) {
        console.error("Admin food options lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load food options." });
    }
});

for (const [kind, config] of Object.entries(FOOD_OPTION_TYPES)) {
    const collectionPath = `/foods/:foodId/${kind}`;
    const itemPath = `${collectionPath}/:optionId`;

    router.post(collectionPath, async (req, res) => {
        const { foodId } = req.params;
        if (!validId(foodId)) return res.status(404).json({ status: "error", message: "Food item not found." });
        const { errors, normalized } = validateFoodOption(req.body, { creating: true, allowZeroPrice: config.allowZeroPrice });
        if (errors) return res.status(400).json({ status: "error", message: `Check the ${config.label} details and try again.`, errors });
        try {
            const [result] = await pool.query(
                `INSERT INTO ${config.table} (food_id, name, price, is_active)
                 SELECT id, ?, ?, ? FROM foods WHERE id = ?`,
                [normalized.name, normalized.price, normalized.is_active, foodId],
            );
            if (!result.affectedRows) return res.status(404).json({ status: "error", message: "Food item not found." });
            const [[option]] = await pool.query(`SELECT id, food_id, name, price, is_active, created_at, updated_at FROM ${config.table} WHERE id = ?`, [result.insertId]);
            await auditAdminAction({
                actorUserId: req.user.id,
                action: `food.${config.label.replace("-", "_")}.created`,
                entityType: config.entityType,
                entityId: result.insertId,
                details: { food_id: foodId, name: option.name, price: Number(option.price) },
            });
            return res.status(201).json({ status: "success", message: `${config.label[0].toUpperCase()}${config.label.slice(1)} created.`, option });
        } catch (error) {
            if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: `${config.label === "add-on" ? "An" : "A"} ${config.label} with this name already exists for this food item.` });
            console.error(`Admin food ${config.label} create error:`, error.code || error.message);
            return res.status(500).json({ status: "error", message: `Could not create this ${config.label}.` });
        }
    });

    router.put(itemPath, async (req, res) => {
        const { foodId, optionId } = req.params;
        if (!validId(foodId) || !validId(optionId)) return res.status(404).json({ status: "error", message: `${config.label[0].toUpperCase()}${config.label.slice(1)} not found.` });
        const { errors, normalized } = validateFoodOption(req.body, { allowZeroPrice: config.allowZeroPrice });
        if (errors) return res.status(400).json({ status: "error", message: `Check the ${config.label} details and try again.`, errors });
        try {
            const updates = Object.keys(normalized);
            const [result] = await pool.query(
                `UPDATE ${config.table} SET ${updates.map((field) => `${field} = ?`).join(", ")} WHERE id = ? AND food_id = ?`,
                [...updates.map((field) => normalized[field]), optionId, foodId],
            );
            const [[option]] = await pool.query(
                `SELECT id, food_id, name, price, is_active, created_at, updated_at FROM ${config.table} WHERE id = ? AND food_id = ?`,
                [optionId, foodId],
            );
            if (!option) return res.status(404).json({ status: "error", message: `${config.label[0].toUpperCase()}${config.label.slice(1)} not found for this food item.` });
            if (result.affectedRows) {
                await auditAdminAction({
                    actorUserId: req.user.id,
                    action: `food.${config.label.replace("-", "_")}.updated`,
                    entityType: config.entityType,
                    entityId: optionId,
                    details: { food_id: foodId, changed_fields: updates },
                });
            }
            return res.json({ status: "success", message: `${config.label[0].toUpperCase()}${config.label.slice(1)} updated.`, option });
        } catch (error) {
            if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ status: "error", message: `${config.label === "add-on" ? "An" : "A"} ${config.label} with this name already exists for this food item.` });
            console.error(`Admin food ${config.label} update error:`, error.code || error.message);
            return res.status(500).json({ status: "error", message: `Could not update this ${config.label}.` });
        }
    });

    router.delete(itemPath, async (req, res) => {
        const { foodId, optionId } = req.params;
        if (!validId(foodId) || !validId(optionId)) return res.status(404).json({ status: "error", message: `${config.label[0].toUpperCase()}${config.label.slice(1)} not found.` });
        try {
            const [result] = await pool.query(`DELETE FROM ${config.table} WHERE id = ? AND food_id = ?`, [optionId, foodId]);
            if (!result.affectedRows) return res.status(404).json({ status: "error", message: `${config.label[0].toUpperCase()}${config.label.slice(1)} not found for this food item.` });
            await auditAdminAction({
                actorUserId: req.user.id,
                action: `food.${config.label.replace("-", "_")}.deleted`,
                entityType: config.entityType,
                entityId: optionId,
                details: { food_id: foodId },
            });
            return res.json({ status: "success", message: `${config.label[0].toUpperCase()}${config.label.slice(1)} deleted.` });
        } catch (error) {
            console.error(`Admin food ${config.label} delete error:`, error.code || error.message);
            return res.status(500).json({ status: "error", message: `Could not delete this ${config.label}.` });
        }
    });
}

router.get("/orders", async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const clauses = [];
    const values = [];
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const statusFilter = resolveOrderStatusFilter(status);
    if (!statusFilter.valid) return res.status(400).json({ status: "error", message: "Invalid order status filter." });
    if (statusFilter.statuses) {
        clauses.push("o.status IN (?)"); values.push(statusFilter.statuses);
    }
    const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
    if (search) {
        clauses.push("(CAST(o.id AS CHAR) LIKE ? OR LOWER(o.customer_name) LIKE ? OR o.phone LIKE ? OR LOWER(u.email) LIKE ?)");
        const like = `%${search.toLowerCase()}%`; values.push(like, like, like, like);
    }
    const sort = typeof req.query.sort === "string" ? req.query.sort : "newest";
    const orderBy = {
        newest: "o.created_at DESC, o.id DESC",
        oldest: "o.created_at ASC, o.id ASC",
        amount_desc: "o.total_amount DESC, o.created_at DESC, o.id DESC",
        amount_asc: "o.total_amount ASC, o.created_at DESC, o.id DESC",
    }[sort];
    if (!orderBy) return res.status(400).json({ status: "error", message: "Invalid order sorting option." });
    const from = typeof req.query.from === "string" ? req.query.from : "";
    const to = typeof req.query.to === "string" ? req.query.to : "";
    if (from && !validDateOnly(from)) return res.status(400).json({ status: "error", message: "Invalid start date." });
    if (to && !validDateOnly(to)) return res.status(400).json({ status: "error", message: "Invalid end date." });
    if (from && to && from > to) return res.status(400).json({ status: "error", message: "Start date must be on or before the end date." });
    if (from) { clauses.push("o.created_at >= ?"); values.push(`${from} 00:00:00`); }
    if (to) { clauses.push("o.created_at < DATE_ADD(?, INTERVAL 1 DAY)"); values.push(`${to} 00:00:00`); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
        const [[count]] = await pool.query(`SELECT COUNT(*) AS total FROM orders o JOIN users u ON u.id = o.user_id ${where}`, values);
        const [orders] = await pool.query(
            `SELECT o.id, o.user_id, u.email AS customer_email, o.status, o.customer_name, o.phone, o.no_cutlery,
                    o.total_amount, o.payment_method, o.payment_status, o.created_at
             FROM orders o JOIN users u ON u.id = o.user_id ${where}
             ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
            [...values, limit, (page - 1) * limit],
        );
        if (orders.length) {
            const ids = orders.map((order) => order.id);
            const [rawItems] = await pool.query(
                `SELECT id, order_id, food_name_snapshot, base_price_snapshot,
                        variant_id_snapshot, variant_name_snapshot, variant_price_snapshot,
                        price_snapshot, quantity, item_subtotal, cooking_instructions
                 FROM order_items WHERE order_id IN (?) ORDER BY id`,
                [ids],
            );
            const items = await attachAddonSnapshots(pool, rawItems);
            const grouped = new Map(ids.map((id) => [String(id), []]));
            for (const item of items) grouped.get(String(item.order_id))?.push(item);
            const [comboRows] = await pool.query(
                `SELECT id, order_id, combo_id, combo_name_snapshot AS food_name_snapshot,
                        combo_image_snapshot AS food_image, combo_price_snapshot AS price_snapshot,
                        quantity, item_subtotal, included_items_snapshot, 'combo' AS item_type
                 FROM order_combo_items WHERE order_id IN (?) ORDER BY id`, [ids],
            );
            for (const item of comboRows) {
                if (typeof item.included_items_snapshot === "string") { try { item.included_items_snapshot = JSON.parse(item.included_items_snapshot); } catch { item.included_items_snapshot = []; } }
                grouped.get(String(item.order_id))?.push({ ...item, type: "combo", items: item.included_items_snapshot || [] });
            }
            for (const order of orders) order.items = grouped.get(String(order.id)) || [];
        }
        const [statusRows] = await pool.query(
            "SELECT status, COUNT(*) AS count FROM orders GROUP BY status ORDER BY status",
        );
        return res.json({
            status: "success",
            data: orders,
            pagination: { page, limit, total: Number(count.total) },
            statusCounts: statusRows.map((entry) => ({ status: entry.status, count: Number(entry.count) })),
        });
    } catch (error) {
        console.error("Admin order list error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load orders." });
    }
});

router.get("/orders/live", async (req, res) => {
    try {
        const [pendingRows] = await pool.query("SELECT id FROM orders WHERE status = 'Pending'");
        const [orders] = await pool.query(
            `SELECT o.id, o.status, o.status_reason, o.estimated_prep_minutes, o.customer_name,
                    o.phone, o.address, o.city, o.pincode, o.delivery_instructions, o.no_cutlery,
                    o.total_amount, o.payment_status, o.created_at
             FROM orders o
             WHERE o.status IN ('Pending', 'Confirmed', 'Preparing', 'Ready', 'Out for Delivery')
             ORDER BY o.created_at DESC LIMIT 250`,
        );
        if (orders.length) {
            const ids = orders.map((order) => order.id);
            const [rawItems] = await pool.query(
                `SELECT id, order_id, food_name_snapshot, base_price_snapshot,
                        variant_id_snapshot, variant_name_snapshot, variant_price_snapshot,
                        price_snapshot, quantity, item_subtotal, cooking_instructions
                 FROM order_items WHERE order_id IN (?) ORDER BY id`,
                [ids],
            );
            const items = await attachAddonSnapshots(pool, rawItems);
            const grouped = new Map(ids.map((id) => [String(id), []]));
            for (const item of items) grouped.get(String(item.order_id))?.push(item);
            const [comboRows] = await pool.query(
                `SELECT id, order_id, combo_id, combo_name_snapshot AS food_name_snapshot,
                        combo_image_snapshot AS food_image, combo_price_snapshot AS price_snapshot,
                        quantity, item_subtotal, included_items_snapshot, 'combo' AS item_type
                 FROM order_combo_items WHERE order_id IN (?) ORDER BY id`, [ids],
            );
            for (const item of comboRows) {
                if (typeof item.included_items_snapshot === "string") { try { item.included_items_snapshot = JSON.parse(item.included_items_snapshot); } catch { item.included_items_snapshot = []; } }
                grouped.get(String(item.order_id))?.push({ ...item, type: "combo", items: item.included_items_snapshot || [] });
            }
            for (const order of orders) order.items = grouped.get(String(order.id)) || [];
        }
        return res.json({ status: "success", data: orders, pendingIds: pendingRows.map((row) => String(row.id)) });
    } catch (error) {
        console.error("Admin live orders error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not refresh live orders." });
    }
});

router.get("/orders/:id", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Order not found." });
    try {
        const order = await readOrder(pool, req.params.id);
        if (!order) return res.status(404).json({ status: "error", message: "Order not found." });
        return res.json({ status: "success", order });
    } catch (error) {
        console.error("Admin order lookup error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not load order details." });
    }
});

router.patch("/orders/:id/status", async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(404).json({ status: "error", message: "Order not found." });
    const nextStatus = req.body?.status;
    if (typeof nextStatus !== "string" || !ORDER_STATUSES.includes(nextStatus)) {
        return res.status(400).json({ status: "error", message: "Choose a valid order status." });
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    const handoverTo = typeof req.body?.handover_to === "string" ? req.body.handover_to.trim() : "";
    const fulfillmentPermission = nextStatus === "Out for Delivery" ? "orders.handover" : nextStatus === "Picked Up" ? "orders.confirm_pickup" : null;
    if (fulfillmentPermission && req.user.role !== "super_admin") {
        try {
            const [permissionRows] = await pool.query("SELECT is_allowed FROM user_permission_assignments WHERE user_id = ? AND permission_key = ? LIMIT 1", [req.user.id, fulfillmentPermission]);
            const allowed = permissionRows.length ? permissionRows[0].is_allowed === 1 || permissionRows[0].is_allowed === true : DEFAULT_MANAGER_PERMISSIONS.includes(fulfillmentPermission);
            if (!allowed) return res.status(403).json({ status: "error", code: "MANAGER_PERMISSION_REQUIRED", message: "You do not have permission to record this fulfillment event." });
        } catch (error) {
            console.error("Order fulfillment permission lookup error:", error.code || error.message);
            return res.status(500).json({ status: "error", message: "Could not verify order fulfillment permissions." });
        }
    }
    if (["Rejected", "Cancelled"].includes(nextStatus) && (reason.length < 3 || reason.length > 500)) {
        return res.status(400).json({ status: "error", message: `${nextStatus} requires a reason between 3 and 500 characters.` });
    }
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        const [rows] = await connection.query("SELECT status, delivery_option FROM orders WHERE id = ? FOR UPDATE", [req.params.id]);
        if (!rows.length) {
            await connection.rollback();
            return res.status(404).json({ status: "error", message: "Order not found." });
        }
        const currentStatus = rows[0].status;
        if (!STATUS_TRANSITIONS[currentStatus]?.includes(nextStatus)) {
            await connection.rollback();
            return res.status(400).json({ status: "error", code: "INVALID_STATUS_TRANSITION", message: `An order cannot move from ${currentStatus} to ${nextStatus}.` });
        }
        if (nextStatus === "Out for Delivery" && (rows[0].delivery_option === "pickup" || handoverTo.length < 2 || handoverTo.length > 120)) {
            await connection.rollback();
            return res.status(400).json({ status: "error", code: "HANDOVER_REQUIRED", message: "Delivery orders require the delivery person's name when recording handover." });
        }
        if (nextStatus === "Delivered" && (rows[0].delivery_option === "pickup" || req.body?.delivery_confirmed !== true)) {
            await connection.rollback();
            return res.status(400).json({ status: "error", code: "DELIVERY_CONFIRMATION_REQUIRED", message: "Confirm that the customer actually received this delivery." });
        }
        if (nextStatus === "Picked Up" && (rows[0].delivery_option !== "pickup" || req.body?.pickup_confirmed !== true)) {
            await connection.rollback();
            return res.status(400).json({ status: "error", code: "PICKUP_CONFIRMATION_REQUIRED", message: "Confirm that the customer actually collected this pickup order." });
        }
        const statusReason = ["Rejected", "Cancelled"].includes(nextStatus) ? reason : null;
        const [updated] = await connection.query("UPDATE orders SET status = ?, status_reason = ? WHERE id = ? AND status = ?", [nextStatus, statusReason, req.params.id, currentStatus]);
        if (updated.affectedRows !== 1) {
            await connection.rollback();
            return res.status(400).json({ status: "error", code: "INVALID_STATUS_TRANSITION", message: "The order status changed before this action could be applied. Refresh and try again." });
        }
        const details = { from: currentStatus, to: nextStatus, reason: statusReason, ...(nextStatus === "Out for Delivery" ? { handover_to: handoverTo } : {}), ...(nextStatus === "Delivered" ? { customer_receipt_confirmed: true } : {}), ...(nextStatus === "Picked Up" ? { customer_collection_confirmed: true } : {}) };
        await connection.query(
            "INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'order.status_changed', 'order', ?, ?)",
            [req.user.id, String(req.params.id), JSON.stringify(details)],
        );
        await connection.commit();
        const order = await readOrder(pool, req.params.id);
        return res.json({ status: "success", message: "Order status updated.", order });
    } catch (error) {
        if (connection) {
            try { await connection.rollback(); } catch { /* Preserve the original error. */ }
        }
        console.error("Admin order status update error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not update order status." });
    } finally {
        connection?.release();
    }
});

module.exports = router;
