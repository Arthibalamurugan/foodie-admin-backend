const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const express = require("express");

const values = new Map();
const fakePool = {
    async query(sql, params = []) {
        const query = sql.replace(/\s+/g, " ").trim();
        if (query.startsWith("SELECT setting_key, setting_value FROM app_settings")) {
            return [[...values].map(([setting_key, setting_value]) => ({ setting_key, setting_value })), []];
        }
        if (query.startsWith("INSERT INTO app_settings")) {
            values.set(params[0], JSON.stringify(JSON.parse(params[1])));
            return [{ affectedRows: 1 }, []];
        }
        throw new Error(`Unexpected SQL in restaurant availability settings test: ${query}`);
    },
};

function replaceModule(relativePath, exportsValue) {
    const filename = require.resolve(relativePath);
    const module = new Module(filename);
    module.filename = filename;
    module.loaded = true;
    module.exports = exportsValue;
    require.cache[filename] = module;
}

replaceModule("../db", fakePool);
replaceModule("../middleware/authMiddleware", (req, _res, next) => { req.user = { id: 17, role: "admin" }; next(); });
replaceModule("../middleware/adminMiddleware", (_req, _res, next) => next());
replaceModule("../middleware/managerAuthorization", (_req, _res, next) => next());
replaceModule("../services/auditLog", { auditAdminAction: async () => {} });

const adminRoutes = require("../routes/adminRoutes");
const app = express();
app.use(express.json());
app.use("/api/admin", adminRoutes);
let server;
let apiUrl;

test.before(async () => {
    values.clear();
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    apiUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
});

test("Admin Online/Offline setting persists through the existing settings API", async () => {
    const before = await fetch(`${apiUrl}/api/admin/settings`).then((response) => response.json());
    assert.equal(before.settings.restaurant_open, true, "existing default stays Online when no setting is stored");

    const offline = await fetch(`${apiUrl}/api/admin/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ restaurant_open: false, pause_orders: false }),
    });
    assert.equal(offline.status, 200);
    assert.equal((await offline.json()).settings.restaurant_open, false);

    const afterRefresh = await fetch(`${apiUrl}/api/admin/settings`).then((response) => response.json());
    assert.equal(afterRefresh.settings.restaurant_open, false, "GET after save returns the persisted Offline state");

    const online = await fetch(`${apiUrl}/api/admin/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ restaurant_open: true, pause_orders: false }),
    });
    assert.equal(online.status, 200);
    const afterReopen = await fetch(`${apiUrl}/api/admin/settings`).then((response) => response.json());
    assert.equal(afterReopen.settings.restaurant_open, true, "GET after reopening returns Online");
});
