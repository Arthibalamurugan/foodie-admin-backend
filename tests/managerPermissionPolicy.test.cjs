const test = require("node:test");
const assert = require("node:assert/strict");
const { DEFAULT_MANAGER_PERMISSIONS, MANAGER_PERMISSION_KEYS, resolveManagerPermission } = require("../services/managerPermissionPolicy");

test("Manager defaults cover routine menu, combo, order, support, and request work without refund approval", () => {
    for (const permission of ["dashboard.manager", "foods.view", "combos.view", "combos.create", "orders.view", "customers.view", "reviews.manage", "refunds.view", "refunds.initiate"]) {
        assert.ok(DEFAULT_MANAGER_PERMISSIONS.includes(permission), `${permission} should be part of the operational default`);
    }
    assert.ok(!DEFAULT_MANAGER_PERMISSIONS.includes("refunds.approve"));
    assert.ok(!DEFAULT_MANAGER_PERMISSIONS.includes("settings.manage"));
    assert.ok(!DEFAULT_MANAGER_PERMISSIONS.includes("payouts.manage"));
});

test("Manager route policy maps new business modules to explicit permissions", () => {
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/combos", method: "GET" }), "combos.view");
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/combos", method: "POST" }), "combos.create");
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/homepage-content", method: "PATCH" }), null);
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/homepage-content/7", method: "PATCH" }), "homepage.manage");
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/refunds", method: "POST" }), "refunds.initiate");
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/refunds/12/decision", method: "PATCH" }), "refunds.approve");
    assert.ok(MANAGER_PERMISSION_KEYS.includes("homepage.manage"));
});

test("live Home Pages reads and writes retain distinct Manager permissions", () => {
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/homepage-content", method: "GET" }), "homepage.view");
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/homepage-content", method: "POST" }), "homepage.manage");
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/homepage-content/7", method: "PATCH" }), "homepage.manage");
    assert.equal(resolveManagerPermission({ baseUrl: "/api/admin/business", path: "/homepage-content/7", method: "DELETE" }), "homepage.manage");
});
