const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const pool = require("../db");
const { shiftDate } = require("../services/dashboardAnalytics");

const API_URL = process.env.TEST_CUSTOMER_API_URL || process.env.TEST_API_URL || "http://localhost:5000";
const ADMIN_API_URL = process.env.TEST_ADMIN_API_URL || "http://localhost:5001";
const userIds = [];
const foodIds = [];
const orderIds = [];
const couponIds = [];

async function request(path, { method = "GET", token, body, idempotencyKey, service } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const baseUrl = service === "admin" || path.startsWith("/api/admin/") ? ADMIN_API_URL : API_URL;
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const responseText = await response.text();
    let responseBody;
    try { responseBody = JSON.parse(responseText); } catch { responseBody = { responseText: responseText.slice(0, 500) }; }
    return { status: response.status, body: responseBody };
}

async function createAccount(label) {
    const suffix = randomUUID();
    const credentials = {
        name: `Foodie admin test ${label}`,
        email: `foodie-admin-${label}-${suffix}@example.invalid`,
        password: `AdminTest-${suffix}-Password`,
        role: "admin",
    };
    const registration = await request("/api/auth/register", { method: "POST", body: credentials });
    assert.equal(registration.status, 201, "test account is registered as a normal user");
    assert.equal(registration.body.user.role, "user", "public registration cannot set an admin role");
    const id = registration.body.user.id;
    userIds.push(id);
    const login = await request("/api/auth/login", { method: "POST", body: credentials });
    assert.equal(login.status, 200);
    return { id, token: login.body.token, credentials };
}

(async () => {
    try {
        const [admin, customer] = await Promise.all([createAccount("admin"), createAccount("user")]);
        await pool.query("UPDATE users SET role = 'admin' WHERE id = ?", [admin.id]);
        const adminLogin = await request("/api/auth/login", {
            method: "POST",
            body: admin.credentials,
            service: "admin", 
        });
        assert.equal(adminLogin.status, 200, "promoted admin can sign in");
        assert.equal(adminLogin.body.user.role, "admin", "login response contains the database role");

        const normalToken = customer.token;
        const promotedToken = adminLogin.body.token;
        const concurrentAdminLogin = await request("/api/auth/login", { method: "POST", body: admin.credentials, service: "admin" });
        assert.equal(concurrentAdminLogin.status, 200, "same account can create a separate browser session");
        assert.equal((await request("/api/orders/my-orders", { token: promotedToken })).status, 403, "admin credentials cannot use customer order APIs");
        assert.equal((await request("/api/profile", { token: normalToken })).status, 200, "customer can load a backend-verified profile");
        const unauthorized = await request("/api/admin/dashboard");
        assert.equal(unauthorized.status, 401, "admin API requires authentication");
        const userForbidden = await request("/api/admin/dashboard", { token: normalToken });
        assert.equal(userForbidden.status, 403, "normal user cannot access admin dashboard");
        const overview = await request("/api/admin/dashboard", { token: promotedToken });
        assert.equal(overview.status, 200, "admin can access dashboard");
        assert.equal((await request("/api/admin/dashboard?period=invalid", { token: promotedToken })).status, 400, "dashboard rejects unsupported date ranges");
        for (const [period, expectedIntervals] of [["today", 24], ["yesterday", 24], ["last7", 7], ["last30", 30]]) {
            const periodOverview = await request(`/api/admin/dashboard?period=${period}`, { token: promotedToken });
            assert.equal(periodOverview.status, 200, `dashboard supports ${period}`);
            assert.equal(periodOverview.body.data.periodSummary.key, period);
            assert.equal(periodOverview.body.data.revenueSeries.length, expectedIntervals);
            assert.ok(periodOverview.body.data.revenueSeries.every((interval) => Number.isFinite(Number(interval.revenue))));
            assert.ok(["revenue", "orders", "averageOrderValue"].every((key) => Number.isFinite(Number(periodOverview.body.data.periodSummary.current[key]))));
            assert.ok(periodOverview.body.data.categoryMix.every((entry) => typeof entry.category === "string" && Number.isFinite(Number(entry.revenue))));
            assert.ok(periodOverview.body.data.popularFoods.every((food) => Number.isFinite(Number(food.units_sold)) && !Object.hasOwn(food, "sales")));
        }
        for (const key of ["totalOrders", "totalCustomers", "totalFoods", "availableFoods", "totalRevenue", "pendingOrders", "completedOrders", "cancelledOrders", "totalSales"]) {
            assert.ok(Object.hasOwn(overview.body.data.stats, key), `dashboard includes ${key}`);
        }
        assert.equal(overview.body.data.periodSummary.key, "last7", "dashboard defaults to the last seven days");
        assert.equal(typeof overview.body.data.activeOrders, "number");
        for (const key of ["revenueSeries", "preparationQueue", "categoryMix", "unavailableFoods", "popularFoods"]) {
            assert.ok(Array.isArray(overview.body.data[key]), `dashboard includes ${key}`);
        }
        const [[expectedActiveOrders]] = await pool.query(
            "SELECT COUNT(*) AS count FROM orders WHERE status IN ('Pending', 'Confirmed', 'Preparing', 'Ready')",
        );
        assert.equal(overview.body.data.activeOrders, Number(expectedActiveOrders.count), "active count includes restaurant-processing statuses only");
        assert.ok(overview.body.data.preparationQueue.every((order) => ["Pending", "Confirmed", "Preparing", "Ready"].includes(order.status)));
        for (let index = 1; index < overview.body.data.recentOrders.length; index += 1) {
            const previous = overview.body.data.recentOrders[index - 1];
            const current = overview.body.data.recentOrders[index];
            assert.ok(new Date(previous.created_at) >= new Date(current.created_at), "recent orders are sorted newest first");
        }
        for (let index = 1; index < overview.body.data.popularFoods.length; index += 1) {
            assert.ok(Number(overview.body.data.popularFoods[index - 1].units_sold) >= Number(overview.body.data.popularFoods[index].units_sold), "popular foods are ranked by units sold");
        }
        assert.ok(overview.body.data.unavailableFoods.every((food) => Number(food.is_available) === 0), "availability alerts contain unavailable foods only");
        const categoryPercentageTotal = overview.body.data.categoryMix.reduce((total, entry) => total + Number(entry.percentage), 0);
        const categoryRoundingTolerance = Math.max(0.1, overview.body.data.categoryMix.length * 0.05 + 0.01);
        assert.ok(overview.body.data.categoryMix.length === 0 || Math.abs(categoryPercentageTotal - 100) <= categoryRoundingTolerance, "category percentages represent total saved-category revenue");
        const periodSummary = overview.body.data.periodSummary;
        const categoryExpression = `COALESCE(
            NULLIF(TRIM(oi.category_name_snapshot), ''),
            NULLIF(TRIM(fc.name), ''),
            NULLIF(TRIM(f.category), ''),
            'Category not recorded'
        )`;
        const [expectedCategoryRows] = await pool.query(
            `SELECT ${categoryExpression} AS category, SUM(oi.item_subtotal) AS revenue
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             LEFT JOIN foods f ON f.id = oi.food_id
             LEFT JOIN food_categories fc ON fc.id = f.category_id
             WHERE o.created_at >= ? AND o.created_at < ?
               AND o.status IN ('Delivered', 'Completed') AND o.payment_status <> 'Failed'
             GROUP BY ${categoryExpression}
             ORDER BY revenue DESC`,
            [periodSummary.current.startDate, shiftDate(periodSummary.current.endDate, 1)],
        );
        const expectedCategoryRevenueTotal = expectedCategoryRows.reduce((total, entry) => total + Number(entry.revenue), 0);
        assert.equal(overview.body.data.categoryMix.length, expectedCategoryRows.length, "category mix includes every category resolved from snapshots or current food relationships");
        expectedCategoryRows.forEach((entry, index) => {
            const actual = overview.body.data.categoryMix[index];
            assert.equal(actual.category, entry.category, "category mix is sorted by revenue and preserves resolved category names");
            assert.equal(Number(actual.revenue), Number(entry.revenue), "category revenue matches delivered item subtotals");
            assert.equal(
                Number(actual.percentage),
                expectedCategoryRevenueTotal ? Math.round((Number(entry.revenue) / expectedCategoryRevenueTotal) * 1000) / 10 : 0,
                "category percentage is calculated from total category revenue",
            );
        });
        const [[expectedCurrentPeriod]] = await pool.query(
            `SELECT COUNT(*) AS order_count,
                    COALESCE(SUM(CASE WHEN status IN ('Delivered', 'Completed') AND payment_status <> 'Failed' THEN total_amount ELSE 0 END), 0) AS revenue,
                    COALESCE(SUM(status IN ('Delivered', 'Completed') AND payment_status <> 'Failed'), 0) AS revenue_orders
             FROM orders WHERE created_at >= ? AND created_at < ?`,
            [periodSummary.current.startDate, shiftDate(periodSummary.current.endDate, 1)],
        );
        assert.equal(periodSummary.current.orders, Number(expectedCurrentPeriod.order_count), "selected-period order KPI matches database orders");
        assert.equal(periodSummary.current.revenue, Number(expectedCurrentPeriod.revenue), "selected-period revenue uses delivered non-failed orders");
        assert.equal(
            periodSummary.current.averageOrderValue,
            Number(expectedCurrentPeriod.revenue_orders)
                ? Math.round((Number(expectedCurrentPeriod.revenue) / Number(expectedCurrentPeriod.revenue_orders) + Number.EPSILON) * 100) / 100
                : 0,
            "average order value uses the same eligible orders as revenue",
        );
        assert.equal(Object.hasOwn(overview.body.data.recentOrders[0] || {}, "password"), false, "dashboard does not return credentials");

        const customerSettingsAccess = await request("/api/admin/settings", { token: normalToken });
        assert.equal(customerSettingsAccess.status, 403, "customers cannot access admin settings");
        assert.equal((await request("/api/admin/categories")).status, 401, "category management requires authentication");
        assert.equal((await request("/api/admin/categories", { token: normalToken })).status, 403, "customers cannot manage categories");
        await pool.query("UPDATE users SET role = 'super_admin' WHERE id = ?", [admin.id]);
        const appSettings = await request("/api/admin/settings", { token: promotedToken });
        assert.equal(appSettings.status, 200, "admin can read persisted application settings");
        const originalSettings = appSettings.body.settings;
        const changedSettings = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: originalSettings,
        });
        assert.equal(changedSettings.status, 200, `admin can save validated application settings (${JSON.stringify(changedSettings.body)})`);
        const originalAllowedPincodes = Array.isArray(originalSettings.allowed_pincodes)
            ? originalSettings.allowed_pincodes
            : typeof originalSettings.allowed_pincodes === "string"
                ? originalSettings.allowed_pincodes.split(",").map((pincode) => pincode.trim()).filter(Boolean)
                : [];
        const savedPincodes = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: { allowed_pincodes: [" 600001 ", "600002", "600001"] },
        });
        assert.equal(savedPincodes.status, 200, "admin can save validated allowed pincodes");
        assert.deepEqual(savedPincodes.body.settings.allowed_pincodes, ["600001", "600002"], "pincodes are trimmed and duplicates are removed");
        const loadedPincodes = await request("/api/admin/settings", { token: promotedToken });
        assert.deepEqual(loadedPincodes.body.settings.allowed_pincodes, ["600001", "600002"], "allowed pincodes persist when settings are fetched again");
        const invalidPincodes = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: { allowed_pincodes: ["60000x"] },
        });
        assert.equal(invalidPincodes.status, 400, "invalid allowed pincodes are rejected");
        const restoredPincodes = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: { allowed_pincodes: originalAllowedPincodes },
        });
        assert.equal(restoredPincodes.status, 200, "original allowed pincodes are restored");
        const closedSchedule = Object.fromEntries(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => [day, []]));
        const closedHours = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: { opening_hours: closedSchedule },
        });
        assert.equal(closedHours.status, 200, "closed-day schedule can be saved");
        const splitSchedule = { ...closedSchedule, Mon: [{ open: "11:00", close: "14:00" }, { open: "18:00", close: "22:00" }] };
        const splitHours = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: { opening_hours: splitSchedule },
        });
        assert.equal(splitHours.status, 200, "multiple time slots can be saved");
        const invalidEqualHours = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: { opening_hours: { ...closedSchedule, Mon: [{ open: "12:00", close: "12:00" }] } },
        });
        assert.equal(invalidEqualHours.status, 400, "equal opening and closing times are rejected");
        const invalidOverlapHours = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: { opening_hours: { ...closedSchedule, Mon: [{ open: "11:00", close: "14:00" }, { open: "13:00", close: "18:00" }] } },
        });
        assert.equal(invalidOverlapHours.status, 400, "overlapping time slots are rejected");
        const restoredHours = await request("/api/admin/settings", {
            method: "PUT", token: promotedToken,
            body: { opening_hours: originalSettings.opening_hours },
        });
        assert.equal(restoredHours.status, 200, "existing opening-hours settings can be restored");
        const couponCreate = await request("/api/admin/coupons", {
            method: "POST", token: promotedToken,
            body: { code: `PHASE2_${randomUUID().replaceAll("-", "").slice(0, 8)}`, type: "percent", value: 10, min_order: 100, max_discount: 50, usage_limit: 10, per_user_limit: 2, active: true },
        });
        assert.equal(couponCreate.status, 201, "admin can create a coupon");
        couponIds.push(couponCreate.body.coupon.id);
        const couponCode = couponCreate.body.coupon.code;
        const couponList = await request("/api/admin/coupons", { token: promotedToken });
        assert.equal(couponList.status, 200, "admin can list coupons");
        assert.ok(couponList.body.data.some((coupon) => coupon.code === couponCode), "created coupon appears in the list");
        const couponUpdate = await request(`/api/admin/coupons/${couponCreate.body.coupon.id}`, {
            method: "PATCH", token: promotedToken, body: { active: false },
        });
        assert.equal(couponUpdate.status, 200, "admin can deactivate a coupon");
        assert.equal(couponUpdate.body.coupon.active, 0, "coupon active state is persisted");
        assert.equal((await request("/api/config")).body.config.delivery_fee, Number(originalSettings.delivery_fee), "public checkout config reflects persisted fees");
        const team = await request("/api/admin/team", { token: promotedToken });
        assert.equal(team.status, 200, "Super Admin can load administrator access controls");
        assert.equal((await request("/api/admin/audit-logs", { token: promotedToken })).status, 200, "Super Admin can inspect audit logs");
        assert.equal((await request("/api/admin/team", { token: normalToken })).status, 403, "customers cannot access administrator role controls");
        assert.equal((await request(`/api/admin/team/${customer.id}/role`, { method: "PATCH", token: promotedToken, body: { role: "admin" } })).status, 200, "Super Admin can grant admin access");
        assert.equal((await request("/api/profile", { token: normalToken })).status, 403, "promoted admin cannot use customer-only APIs");
        assert.equal((await request(`/api/admin/team/${customer.id}/role`, { method: "PATCH", token: promotedToken, body: { role: "user" } })).status, 200, "Super Admin can revoke admin access");
        assert.equal((await request("/api/profile", { token: normalToken })).status, 200, "restored customer regains customer API access");
        assert.equal((await request(`/api/admin/customers/${customer.id}/status`, { method: "PATCH", token: promotedToken, body: { account_status: "inactive" } })).status, 200, "admin can deactivate a customer");
        assert.equal((await request("/api/profile", { token: normalToken })).status, 403, "deactivated account cannot use protected customer APIs");
        assert.equal((await request("/api/auth/login", { method: "POST", body: customer.credentials })).status, 403, "deactivated customer cannot authenticate");
        assert.equal((await request(`/api/admin/customers/${customer.id}/status`, { method: "PATCH", token: promotedToken, body: { account_status: "active" } })).status, 200, "admin can reactivate a customer");
        assert.equal((await request("/api/profile", { token: normalToken })).status, 200, "reactivated account regains its existing valid session");

        const rejectedFood = await request("/api/admin/foods", {
            method: "POST", token: promotedToken,
            body: { name: "Bad price", category: "Test", price: -1 },
        });
        assert.equal(rejectedFood.status, 400, "invalid food prices are rejected");

        const testCategory = `T${randomUUID()}`;
        const categoryCreated = await request("/api/admin/categories", { method: "POST", token: promotedToken, body: { name: testCategory } });
        assert.equal(categoryCreated.status, 201, "admin can create a category");
        assert.equal((await request("/api/admin/categories", { method: "POST", token: promotedToken, body: { name: "   " } })).status, 400, "blank category names are rejected");
        assert.equal((await request("/api/admin/categories", { method: "POST", token: promotedToken, body: { name: "A".repeat(51) } })).status, 400, "overlong category names are rejected");
        assert.equal((await request("/api/admin/categories", { method: "POST", token: promotedToken, body: { name: testCategory.toLowerCase() } })).status, 409, "duplicate category names are rejected case-insensitively");
        const categoryId = categoryCreated.body.category.id;
        const [[createdCategoryAudit]] = await pool.query(
            "SELECT COUNT(*) AS total FROM admin_audit_logs WHERE actor_user_id = ? AND action = 'category.created' AND entity_id = ?",
            [admin.id, String(categoryId)],
        );
        assert.equal(Number(createdCategoryAudit.total), 1, "category creation is audited");

        const createdFood = await request("/api/admin/foods", {
            method: "POST", token: promotedToken,
            body: { name: `Admin test ${randomUUID()}`, category: testCategory, description: "Admin CRUD fixture", price: 23.5, image: "https://example.invalid/food.jpg", rating: 4.5 },
        });
        assert.equal(createdFood.status, 201, "admin can create a food item");
        const foodId = createdFood.body.food.id;
        foodIds.push(foodId);
        assert.equal(Number(createdFood.body.food.price), 23.5);
        assert.equal(createdFood.body.food.image, "https://example.invalid/food.jpg", "existing image URL is returned and persisted");
        const plainPublicFood = await request(`/api/foods/${foodId}`);
        assert.equal(plainPublicFood.status, 200, "customer can load a food detail without authentication");
        assert.deepEqual(plainPublicFood.body.data.variants, [], "foods without options expose an empty variant list");
        assert.deepEqual(plainPublicFood.body.data.addons, [], "foods without options expose an empty add-on list");
        const plainPublicMenu = await request("/api/foods");
        const plainMenuItem = plainPublicMenu.body.data.find((food) => food.id === foodId);
        assert.equal(Number(plainMenuItem.has_variants), 0, "menu marks foods without enabled variants");
        assert.equal(Number(plainMenuItem.has_addons), 0, "menu marks foods without enabled add-ons");

        const optionsPath = `/api/admin/foods/${foodId}/options`;
        assert.equal((await request(optionsPath)).status, 401, "food options require authentication");
        assert.equal((await request(optionsPath, { token: normalToken })).status, 403, "customers cannot view admin food options");
        assert.equal((await request(optionsPath, { token: promotedToken })).status, 200, "admin can load food options");
        assert.equal((await request("/api/admin/foods/2147483647/options", { token: promotedToken })).status, 404, "options cannot be loaded for an unknown food");
        assert.equal((await request(`/api/admin/foods/${foodId}/variants`, { method: "POST", token: normalToken, body: { name: "Small", price: 20 } })).status, 403, "customers cannot create variants");
        assert.equal((await request(`/api/admin/foods/${foodId}/addons`, { method: "POST", body: { name: "Extra sauce", price: 0 } })).status, 401, "add-on creation requires authentication");
        assert.equal((await request(`/api/admin/foods/2147483647/variants`, { method: "POST", token: promotedToken, body: { name: "Small", price: 20 } })).status, 404, "variants cannot be associated with an unknown food");

        const variantPath = `/api/admin/foods/${foodId}/variants`;
        assert.equal((await request(variantPath, { method: "POST", token: promotedToken, body: { name: " ", price: -1 } })).status, 400, "blank variant names and negative prices are rejected");
        assert.equal((await request(variantPath, { method: "POST", token: promotedToken, body: { name: "Free", price: 0 } })).status, 400, "variant prices must be greater than zero");
        const createdVariant = await request(variantPath, { method: "POST", token: promotedToken, body: { name: "Small", price: 23.5 } });
        assert.equal(createdVariant.status, 201, "admin can create a food variant");
        assert.equal(Number(createdVariant.body.option.price), 23.5, "variant price is stored as the absolute unit price");
        const variantId = createdVariant.body.option.id;
        const duplicateVariant = await request(variantPath, { method: "POST", token: promotedToken, body: { name: "small", price: 24 } });
        assert.equal(duplicateVariant.status, 409, "duplicate variant names are rejected case-insensitively");
        const secondVariant = await request(variantPath, { method: "POST", token: promotedToken, body: { name: "Large", price: 35 } });
        assert.equal(secondVariant.status, 201);
        assert.equal((await request(`${variantPath}/${variantId}`, { method: "PUT", token: promotedToken, body: { name: "Large" } })).status, 409, "editing a variant to a duplicate name is rejected");
        assert.equal((await request(`${variantPath}/${variantId}`, { method: "PUT", token: promotedToken, body: { price: -5 } })).status, 400, "invalid variant price updates are rejected");
        const updatedVariant = await request(`${variantPath}/${variantId}`, { method: "PUT", token: promotedToken, body: { name: "Small Plus", price: 27.5 } });
        assert.equal(updatedVariant.status, 200, "admin can edit a variant");
        assert.equal(Number(updatedVariant.body.option.price), 27.5);
        assert.equal((await request(`/api/admin/foods/2147483647/variants/${variantId}`, { method: "PUT", token: promotedToken, body: { is_active: false } })).status, 404, "a variant cannot be edited through another food association");
        const disabledVariant = await request(`${variantPath}/${variantId}`, { method: "PUT", token: promotedToken, body: { is_active: false } });
        assert.equal(disabledVariant.status, 200, "admin can disable a variant");
        assert.equal(Boolean(disabledVariant.body.option.is_active), false);
        const enabledVariant = await request(`${variantPath}/${variantId}`, { method: "PUT", token: promotedToken, body: { is_active: true } });
        assert.equal(Boolean(enabledVariant.body.option.is_active), true, "admin can re-enable a variant");
        assert.equal((await request(`${variantPath}/${variantId}`, { method: "DELETE", token: normalToken })).status, 403, "customers cannot delete variants");
        assert.equal((await request(`${variantPath}/${variantId}`, { method: "DELETE", token: promotedToken })).status, 200, "admin can delete a variant");
        assert.equal((await request(`${variantPath}/${variantId}`, { method: "DELETE", token: promotedToken })).status, 404, "deleted variants are not found");

        const addonPath = `/api/admin/foods/${foodId}/addons`;
        assert.equal((await request(addonPath, { method: "POST", token: promotedToken, body: { name: "Extra cheese", price: -0.01 } })).status, 400, "negative add-on prices are rejected");
        const createdAddon = await request(addonPath, { method: "POST", token: promotedToken, body: { name: "Extra cheese", price: 0 } });
        assert.equal(createdAddon.status, 201, "admin can create an add-on and zero-price options are allowed");
        const addonId = createdAddon.body.option.id;
        assert.equal((await request(addonPath, { method: "POST", token: promotedToken, body: { name: "extra cheese", price: 10 } })).status, 409, "duplicate add-on names are rejected case-insensitively");
        const updatedAddon = await request(`${addonPath}/${addonId}`, { method: "PUT", token: promotedToken, body: { name: "Extra cheese", price: 8.5 } });
        assert.equal(updatedAddon.status, 200, "admin can edit an add-on");
        assert.equal(Number(updatedAddon.body.option.price), 8.5);
        const disabledAddon = await request(`${addonPath}/${addonId}`, { method: "PUT", token: promotedToken, body: { is_active: false } });
        assert.equal(disabledAddon.status, 200, "admin can disable an add-on");
        assert.equal(Boolean(disabledAddon.body.option.is_active), false);
        assert.equal((await request(`${addonPath}/${addonId}`, { method: "DELETE", token: promotedToken })).status, 200, "admin can delete an add-on");
        const [[variantAudit]] = await pool.query(
            "SELECT COUNT(*) AS total FROM admin_audit_logs WHERE actor_user_id = ? AND action IN ('food.variant.created', 'food.variant.updated', 'food.variant.deleted') AND entity_id = ?",
            [admin.id, String(variantId)],
        );
        assert.ok(Number(variantAudit.total) >= 3, "variant create, update and delete actions are audited");
        const [[addonAudit]] = await pool.query(
            "SELECT COUNT(*) AS total FROM admin_audit_logs WHERE actor_user_id = ? AND action IN ('food.add_on.created', 'food.add_on.updated', 'food.add_on.deleted') AND entity_id = ?",
            [admin.id, String(addonId)],
        );
        assert.ok(Number(addonAudit.total) >= 3, "add-on create, update and delete actions are audited");
        const updatedOptions = await request(optionsPath, { token: promotedToken });
        assert.equal(updatedOptions.body.variants.length, 1, "food options endpoint returns remaining variants");
        assert.equal(updatedOptions.body.addons.length, 0, "food options endpoint returns remaining add-ons");
        assert.equal((await request(`${variantPath}/${secondVariant.body.option.id}`, { method: "DELETE", token: promotedToken })).status, 200);

        const publicVariant = await request(variantPath, { method: "POST", token: promotedToken, body: { name: "Visible variant", price: 30 } });
        const hiddenVariant = await request(variantPath, { method: "POST", token: promotedToken, body: { name: "Hidden variant", price: 35, is_active: false } });
        const publicAddon = await request(addonPath, { method: "POST", token: promotedToken, body: { name: "Visible add-on", price: 5 } });
        const hiddenAddon = await request(addonPath, { method: "POST", token: promotedToken, body: { name: "Hidden add-on", price: 8, is_active: false } });
        assert.equal(publicVariant.status, 201);
        assert.equal(hiddenVariant.status, 201);
        assert.equal(publicAddon.status, 201);
        assert.equal(hiddenAddon.status, 201);
        const customerFoodDetail = await request(`/api/foods/${foodId}`);
        assert.deepEqual(customerFoodDetail.body.data.variants.map((option) => option.name), ["Visible variant"], "public food details return enabled variants only");
        assert.deepEqual(customerFoodDetail.body.data.addons.map((option) => option.name), ["Visible add-on"], "public food details return enabled add-ons only");
        const publicMenuWithOptions = await request("/api/foods");
        const menuItemWithOptions = publicMenuWithOptions.body.data.find((food) => food.id === foodId);
        assert.equal(Number(menuItemWithOptions.has_variants), 1);
        assert.equal(Number(menuItemWithOptions.has_addons), 1);
        for (const [path, option] of [[variantPath, publicVariant], [variantPath, hiddenVariant], [addonPath, publicAddon], [addonPath, hiddenAddon]]) {
            assert.equal((await request(`${path}/${option.body.option.id}`, { method: "DELETE", token: promotedToken })).status, 200);
        }

        const normalWrite = await request("/api/admin/foods", { method: "POST", token: normalToken, body: { name: "No", category: "No", price: 1 } });
        assert.equal(normalWrite.status, 403, "normal user cannot create food");
        const legacyFoodWrite = await request("/api/foods", { method: "POST", token: normalToken, body: { name: "No", category: "No", price: 1 } });
        assert.equal(legacyFoodWrite.status, 404, "customer API does not mount admin food writes");
        const legacyUnauthenticated = await request("/api/foods", { method: "POST", body: { name: "No", category: "No", price: 1 } });
        assert.equal(legacyUnauthenticated.status, 404, "customer API does not mount admin food writes for unauthenticated callers");
        const listedFood = await request(`/api/admin/foods?search=${encodeURIComponent("Admin test")}`, { token: promotedToken });
        assert.ok(listedFood.body.data.some((food) => food.id === foodId), "admin can search all food items");

        const customerList = await request(`/api/admin/customers?search=${encodeURIComponent(customer.credentials.email)}`, { token: promotedToken });
        assert.equal(customerList.status, 200, "admin can load customer management data");
        assert.ok(customerList.body.data.some((entry) => entry.email === customer.credentials.email), "customer management searches registered customers");
        const categoryList = await request("/api/admin/categories", { token: promotedToken });
        assert.ok(categoryList.body.data.some((entry) => entry.name === testCategory), "admin can list menu categories");
        assert.equal((await request("/api/admin/categories", { method: "PATCH", token: promotedToken, body: { currentName: testCategory, name: "Uncategorized" } })).status, 409, "renaming to a duplicate category is rejected");
        const renamedCategory = `${testCategory} v2`;
        assert.equal((await request("/api/admin/categories", { method: "PATCH", token: promotedToken, body: { currentName: testCategory, name: renamedCategory } })).status, 200, "admin can rename a category");
        const [[renamedCategoryAudit]] = await pool.query(
            "SELECT COUNT(*) AS total FROM admin_audit_logs WHERE actor_user_id = ? AND action = 'category.renamed' AND entity_id = ?",
            [admin.id, String(categoryId)],
        );
        assert.equal(Number(renamedCategoryAudit.total), 1, "category rename is audited");
        assert.equal((await request("/api/admin/categories", { method: "DELETE", token: promotedToken, body: { name: renamedCategory } })).status, 200, "admin can remove a category");
        const [[deletedCategoryAudit]] = await pool.query(
            "SELECT COUNT(*) AS total FROM admin_audit_logs WHERE actor_user_id = ? AND action = 'category.deleted' AND entity_id = ?",
            [admin.id, String(categoryId)],
        );
        assert.equal(Number(deletedCategoryAudit.total), 1, "category removal is audited");
        const [[categoryFood]] = await pool.query("SELECT category FROM foods WHERE id = ?", [foodId]);
        assert.equal(categoryFood.category, "Uncategorized", "removed category food items are preserved under Uncategorized");

        const updatedFood = await request(`/api/admin/foods/${foodId}`, {
            method: "PUT", token: promotedToken,
            body: { name: "Admin test updated", price: 28, description: "Updated fixture" },
        });
        assert.equal(updatedFood.status, 200, "admin can update food details");
        assert.equal(Number(updatedFood.body.food.price), 28);
        assert.equal((await request(`/api/admin/foods/${foodId}/availability`, { method: "PATCH", body: { is_available: false } })).status, 401, "availability changes require authentication");
        assert.equal((await request(`/api/admin/foods/${foodId}/availability`, { method: "PATCH", token: normalToken, body: { is_available: false } })).status, 403, "customers cannot change food availability");
        assert.equal((await request(`/api/admin/foods/${foodId}/availability`, { method: "PATCH", token: promotedToken, body: { is_available: "false" } })).status, 400, "availability must be a boolean");
        const availability = await request(`/api/admin/foods/${foodId}/availability`, {
            method: "PATCH", token: promotedToken, body: { is_available: false },
        });
        assert.equal(availability.status, 200, "admin can update food availability");
        const [[availabilityAudit]] = await pool.query(
            "SELECT COUNT(*) AS total FROM admin_audit_logs WHERE actor_user_id = ? AND action = 'food.availability_updated' AND entity_id = ?",
            [admin.id, String(foodId)],
        );
        assert.equal(Number(availabilityAudit.total), 1, "sold-out changes are audited");

        const foodsResponse = await request("/api/foods", { token: normalToken });
        const availableFood = foodsResponse.body.data.find((food) => food.is_available);
        assert.ok(availableFood, "menu has an available food for order workflow");
        const currentConfig = (await request("/api/config")).body.config;
        const longPrepConsent = Number(currentConfig.prep_time_minutes) >= 40
            ? {
                accepted: true,
                preparationTimeMinutes: Number(currentConfig.prep_time_minutes),
                ruleVersion: 1,
            }
            : undefined;
        const longPrepConsentFields = longPrepConsent ? { longPrepConsent } : {};

        const idempotencyKey = randomUUID();
        const actualPending = await request("/api/orders", {
            method: "POST", token: normalToken,
            body: {
                customerName: "Admin Integration Test", phone: "9876543210", address: "10 Admin Test Street",
                city: "Chennai", pincode: "600001", deliveryOption: "standard", paymentMethod: "COD",
                items: [{ foodId: availableFood.id, quantity: 1 }],
                ...longPrepConsentFields,
            },
            idempotencyKey,
        });
        assert.equal(actualPending.status, 201, `customer can create an order for admin workflow (${JSON.stringify(actualPending.body)})`);
        const orderId = actualPending.body.order.id;
        orderIds.push(orderId);

        const allOrders = await request("/api/admin/orders?search=Admin%20Integration%20Test", { token: promotedToken });
        assert.equal(allOrders.status, 200, "admin can search customer orders");
        assert.ok(allOrders.body.data.some((order) => order.id === orderId), "searched admin orders include fixture");
        const [expectedStatusCounts] = await pool.query("SELECT status, COUNT(*) AS count FROM orders GROUP BY status ORDER BY status");
        assert.deepEqual(
            allOrders.body.statusCounts,
            expectedStatusCounts.map((entry) => ({ status: entry.status, count: Number(entry.count) })),
            "status counts include all database orders, independent of search and pagination",
        );
        const paginatedOrders = await request("/api/admin/orders?search=Admin%20Integration%20Test&limit=1&page=2", { token: promotedToken });
        assert.deepEqual(paginatedOrders.body.statusCounts, allOrders.body.statusCounts, "summary counts do not depend on the displayed page");
        const detailedOrder = await request(`/api/admin/orders/${orderId}`, { token: promotedToken });
        assert.equal(detailedOrder.status, 200, "admin can view full order details");
        assert.ok(detailedOrder.body.order.items.length);
        assert.deepEqual(detailedOrder.body.order.status_history, [], "new pending order has no fabricated status changes");

        const customerStatusWrite = await request(`/api/admin/orders/${orderId}/status`, { method: "PATCH", token: normalToken, body: { status: "Confirmed" } });
        assert.equal(customerStatusWrite.status, 403, "customer cannot change order status");
        const missingRejectReason = await request(`/api/admin/orders/${orderId}/status`, { method: "PATCH", token: promotedToken, body: { status: "Rejected" } });
        assert.equal(missingRejectReason.status, 400, "rejection without a reason is rejected");
        const confirmed = await request(`/api/admin/orders/${orderId}/status`, { method: "PATCH", token: promotedToken, body: { status: "Confirmed" } });
        assert.equal(confirmed.status, 200, "admin can confirm pending orders");
        assert.equal(confirmed.body.order.status_history.at(-1).to_status, "Confirmed", "status update response includes the newly recorded timeline event");
        const skippedStatus = await request(`/api/admin/orders/${orderId}/status`, { method: "PATCH", token: promotedToken, body: { status: "Delivered" } });
        assert.equal(skippedStatus.status, 400, "admin cannot skip required order status transitions");
        const cancelConfirmedOrder = await request(`/api/admin/orders/${orderId}/status`, {
            method: "PATCH", token: promotedToken, body: { status: "Cancelled", reason: "No longer needed" },
        });
        assert.equal(cancelConfirmedOrder.status, 400, "admin cannot cancel a confirmed order");
        const startPreparing = await request(`/api/admin/orders/${orderId}/status`, { method: "PATCH", token: promotedToken, body: { status: "Preparing" } });
        assert.equal(startPreparing.status, 200, "admin can begin preparing a confirmed order");
        const cancelPreparingOrder = await request(`/api/admin/orders/${orderId}/status`, {
            method: "PATCH", token: promotedToken, body: { status: "Cancelled", reason: "No longer needed" },
        });
        assert.equal(cancelPreparingOrder.status, 400, "admin cannot cancel a preparing order");
        for (const status of ["Ready", "Out for Delivery", "Delivered"]) {
            const extra = status === "Out for Delivery" ? { handover_to: "Integration Test Rider" } : status === "Delivered" ? { delivery_confirmed: true } : {};
            const update = await request(`/api/admin/orders/${orderId}/status`, { method: "PATCH", token: promotedToken, body: { status, ...extra } });
            assert.equal(update.status, 200, `admin can transition to ${status}`);
        }
        const orderWithStatusHistory = await request(`/api/admin/orders/${orderId}`, { token: promotedToken });
        assert.deepEqual(
            orderWithStatusHistory.body.order.status_history.map((event) => event.to_status),
            ["Confirmed", "Preparing", "Ready", "Out for Delivery", "Delivered"],
            "order details return recorded status transitions in order",
        );
        assert.ok(orderWithStatusHistory.body.order.status_history.every((event) => event.created_at), "recorded status transitions include their audit timestamps");
        const customerHistoryAfterProgress = await request("/api/orders/my-orders", { token: normalToken });
        assert.equal(customerHistoryAfterProgress.body.orders.find((order) => order.id === orderId).status, "Delivered", "customer orders API returns the latest admin status for polling");
        const reopenDelivered = await request(`/api/admin/orders/${orderId}/status`, { method: "PATCH", token: promotedToken, body: { status: "Pending" } });
        assert.equal(reopenDelivered.status, 400, "delivered order cannot be reopened");

        const cancelledFixture = await request("/api/orders", {
            method: "POST", token: normalToken,
            body: {
                customerName: "Admin Integration Test", phone: "9876543210", address: "10 Admin Test Street",
                city: "Chennai", pincode: "600001", deliveryOption: "standard", paymentMethod: "COD",
                items: [{ foodId: availableFood.id, quantity: 1 }],
                ...longPrepConsentFields,
            },
            idempotencyKey: randomUUID(),
        });
        assert.equal(cancelledFixture.status, 201);
        orderIds.push(cancelledFixture.body.order.id);
        const missingCancelReason = await request(`/api/admin/orders/${cancelledFixture.body.order.id}/status`, { method: "PATCH", token: promotedToken, body: { status: "Cancelled" } });
        assert.equal(missingCancelReason.status, 400, "admin cancellation without a reason is rejected");
        const cancelStatus = await request(`/api/admin/orders/${cancelledFixture.body.order.id}/status`, { method: "PATCH", token: promotedToken, body: { status: "Cancelled", reason: "Restaurant closing" } });
        assert.equal(cancelStatus.status, 200, "admin can cancel an eligible pending order");
        const cancelledOrderDetails = await request(`/api/admin/orders/${cancelledFixture.body.order.id}`, { token: promotedToken });
        assert.equal(cancelledOrderDetails.body.order.status_history.at(-1).to_status, "Cancelled", "cancelled order history includes the recorded cancellation");
        assert.equal(cancelledOrderDetails.body.order.status_reason, "Restaurant closing", "cancelled order details retain the reason");
        const changeCancelled = await request(`/api/admin/orders/${cancelledFixture.body.order.id}/status`, { method: "PATCH", token: promotedToken, body: { status: "Confirmed" } });
        assert.equal(changeCancelled.status, 400, "cancelled order cannot transition to another status");

        const rejectedFixture = await request("/api/orders", {
            method: "POST", token: normalToken,
            body: {
                customerName: "Admin Integration Test", phone: "9876543210", address: "10 Admin Test Street",
                city: "Chennai", pincode: "600001", deliveryOption: "standard", paymentMethod: "COD",
                items: [{ foodId: availableFood.id, quantity: 1 }],
                ...longPrepConsentFields,
            },
            idempotencyKey: randomUUID(),
        });
        assert.equal(rejectedFixture.status, 201);
        orderIds.push(rejectedFixture.body.order.id);
        const rejected = await request(`/api/admin/orders/${rejectedFixture.body.order.id}/status`, {
            method: "PATCH", token: promotedToken, body: { status: "Rejected", reason: "Item unavailable" },
        });
        assert.equal(rejected.status, 200, "admin can reject a pending order with a reason");
        assert.equal(rejected.body.order.status_reason, "Item unavailable", "rejection reason is stored with the order");
        const rejectedOrderDetails = await request(`/api/admin/orders/${rejectedFixture.body.order.id}`, { token: promotedToken });
        assert.equal(rejectedOrderDetails.body.order.status_history.at(-1).to_status, "Rejected", "rejected order history includes the recorded rejection");
        assert.equal(rejectedOrderDetails.body.order.status_reason, "Item unavailable", "rejected order details retain the reason");
        const customerOrders = await request("/api/orders/my-orders", { token: normalToken });
        assert.equal(customerOrders.body.orders.find((order) => order.id === rejectedFixture.body.order.id).status_reason, "Item unavailable", "customer tracking data includes the rejection reason");

        const rejectedOrderId = rejectedFixture.body.order.id;
        const combinedOrderFilter = await request(
            `/api/admin/orders?search=${rejectedOrderId}&status=Rejected&from=2000-01-01&to=2099-12-31&sort=oldest&limit=1&page=1`,
            { token: promotedToken },
        );
        assert.equal(combinedOrderFilter.status, 200, "admin search, status, date, and sorting filters can be combined");
        assert.deepEqual(combinedOrderFilter.body.data.map((order) => order.id), [rejectedOrderId], "combined order filters return the matching real order");
        assert.equal(combinedOrderFilter.body.pagination.total, 1, "filtered pagination reports the matching result count");
        const filteredPageTwo = await request(
            `/api/admin/orders?search=${rejectedOrderId}&status=Rejected&from=2000-01-01&to=2099-12-31&sort=oldest&limit=1&page=2`,
            { token: promotedToken },
        );
        assert.equal(filteredPageTwo.status, 200, "pagination can request a later page after filtering");
        assert.deepEqual(filteredPageTwo.body.data, [], "filtered result has no extra order on page two");
        assert.equal(filteredPageTwo.body.pagination.total, 1, "later pages retain the filtered total");
        const unsupportedSort = await request("/api/admin/orders?sort=customer_name", { token: promotedToken });
        assert.equal(unsupportedSort.status, 400, "unrecognized sorting fields are rejected");
        const impossibleDate = await request("/api/admin/orders?from=2025-02-30", { token: promotedToken });
        assert.equal(impossibleDate.status, 400, "impossible calendar dates are rejected");
        const reversedDateRange = await request("/api/admin/orders?from=2025-04-02&to=2025-04-01", { token: promotedToken });
        assert.equal(reversedDateRange.status, 400, "reversed date ranges are rejected");
        for (const [sort, direction] of [["newest", 1], ["oldest", -1]]) {
            const sortedOrders = await request(`/api/admin/orders?search=Admin%20Integration%20Test&sort=${sort}`, { token: promotedToken });
            assert.equal(sortedOrders.status, 200, `${sort}-first sorting is supported`);
            for (let index = 1; index < sortedOrders.body.data.length; index += 1) {
                const previous = sortedOrders.body.data[index - 1];
                const current = sortedOrders.body.data[index];
                const timeDifference = new Date(previous.created_at).getTime() - new Date(current.created_at).getTime();
                assert.ok(timeDifference * direction >= 0 && (timeDifference !== 0 || (previous.id - current.id) * direction >= 0), `${sort}-first results are ordered by timestamp and id`);
            }
        }
        for (const [sort, direction] of [["amount_desc", 1], ["amount_asc", -1]]) {
            const sortedOrders = await request(`/api/admin/orders?search=Admin%20Integration%20Test&sort=${sort}`, { token: promotedToken });
            assert.equal(sortedOrders.status, 200, `${sort} amount sorting is supported`);
            for (let index = 1; index < sortedOrders.body.data.length; index += 1) {
                const previousAmount = Number(sortedOrders.body.data[index - 1].total_amount);
                const currentAmount = Number(sortedOrders.body.data[index].total_amount);
                assert.ok((previousAmount - currentAmount) * direction >= 0, `${sort} results are ordered by total amount`);
            }
        }

        const concurrentFixture = await request("/api/orders", {
            method: "POST", token: normalToken,
            body: {
                customerName: "Admin Integration Test", phone: "9876543210", address: "10 Admin Test Street",
                city: "Chennai", pincode: "600001", deliveryOption: "standard", paymentMethod: "COD",
                items: [{ foodId: availableFood.id, quantity: 1 }],
                ...longPrepConsentFields,
            },
            idempotencyKey: randomUUID(),
        });
        assert.equal(concurrentFixture.status, 201);
        orderIds.push(concurrentFixture.body.order.id);
        const concurrentUpdates = await Promise.all([
            request(`/api/admin/orders/${concurrentFixture.body.order.id}/status`, { method: "PATCH", token: promotedToken, body: { status: "Confirmed" } }),
            request(`/api/admin/orders/${concurrentFixture.body.order.id}/status`, { method: "PATCH", token: promotedToken, body: { status: "Rejected", reason: "Unable to fulfil" } }),
        ]);
        assert.deepEqual(concurrentUpdates.map((entry) => entry.status).sort(), [200, 400], "row locking permits only one concurrent transition");

        const dashboardAfter = await request("/api/admin/dashboard", { token: promotedToken });
        const [[sales]] = await pool.query("SELECT COALESCE(SUM(CASE WHEN status <> 'Cancelled' THEN total_amount ELSE 0 END), 0) AS sales FROM orders");
        assert.equal(Number(dashboardAfter.body.data.stats.totalSales), Number(sales.sales), "dashboard sales exclude cancelled orders");

        const deletedFood = await request(`/api/admin/foods/${foodId}`, { method: "DELETE", token: promotedToken });
        assert.equal(deletedFood.status, 200, "admin can delete an unreferenced food item");
        foodIds.splice(foodIds.indexOf(foodId), 1);

        const signedOut = await request("/api/auth/logout", { method: "POST", token: promotedToken, service: "admin" });
        assert.equal(signedOut.status, 200, "logout revokes the current login session");
        assert.equal((await request("/api/admin/dashboard", { token: promotedToken })).status, 401, "revoked admin session cannot access APIs");
        assert.equal((await request("/api/admin/dashboard", { token: concurrentAdminLogin.body.token })).status, 200, "signing out one session leaves a second session active");

        console.log("Admin API integration checks passed: RBAC, Super Admin controls, account status, settings, audit logs, sessions, analytics, food CRUD, variants, add-ons, availability, and order management.");
    } catch (error) {
        console.error("Admin API integration check failed:", error.message);
        process.exitCode = 1;
    } finally {
        try {
            if (orderIds.length) {
                await pool.query("DELETE FROM order_items WHERE order_id IN (?)", [orderIds]);
                await pool.query("DELETE FROM orders WHERE id IN (?)", [orderIds]);
            }
            if (couponIds.length) {
                await pool.query("DELETE FROM coupon_usages WHERE coupon_id IN (?)", [couponIds]);
                await pool.query("DELETE FROM coupons WHERE id IN (?)", [couponIds]);
            }
            if (foodIds.length) await pool.query("DELETE FROM foods WHERE id IN (?)", [foodIds]);
            if (userIds.length) await pool.query("DELETE FROM users WHERE id IN (?)", [userIds]);
        } catch (error) {
            console.error("Admin test cleanup failed:", error.code || error.message);
            process.exitCode = 1;
        }
        await pool.end();
    }
})();
