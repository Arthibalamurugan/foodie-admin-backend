const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
    FORGOT_RESPONSE,
    createPasswordResetHandlers,
    createResetToken,
    hashResetToken,
} = require("../services/passwordResetService");
const { createPasswordResetMailer } = require("../services/passwordResetMailer");
const { validateKitchenPassword } = require("../services/kitchenStaffPolicy");
const { readPasswordResetRateLimitConfig } = require("../middleware/passwordResetRateLimit");

function response() {
    return {
        statusCode: 200,
        body: null,
        headers: {},
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
        set(name, value) { this.headers[name] = value; return this; },
    };
}

function makePool({ user, resetRows, onConnectionQuery } = {}) {
    const queries = [];
    const pool = {
        queries,
        async query(sql, values = []) {
            queries.push({ sql, values });
            if (/FROM users WHERE email/.test(sql)) return [user ? [user] : []];
            if (/FROM password_reset_tokens/.test(sql)) return [resetRows || []];
            throw new Error(`Unexpected pool query: ${sql}`);
        },
        async getConnection() {
            return {
                async beginTransaction() { queries.push({ sql: "BEGIN" }); },
                async commit() { queries.push({ sql: "COMMIT" }); },
                async rollback() { queries.push({ sql: "ROLLBACK" }); },
                release() { queries.push({ sql: "RELEASE" }); },
                async query(sql, values = []) {
                    queries.push({ sql, values });
                    if (onConnectionQuery) return onConnectionQuery(sql, values, queries);
                    if (/^UPDATE users/.test(sql) || /^UPDATE password_reset_tokens/.test(sql)) return [{ affectedRows: 1 }];
                    if (/^INSERT/.test(sql) || /^DELETE/.test(sql)) return [{ affectedRows: 1 }];
                    if (/^SELECT/.test(sql)) return [[]];
                    return [{ affectedRows: 1 }];
                },
            };
        },
    };
    return pool;
}

function handlers({ pool, audience = "admin", allowedRoles = ["admin", "manager", "super_admin"], mailer = {}, minimumDelayMs = 0, schedule, wait, validatePassword = validateKitchenPassword } = {}) {
    const callbacks = [];
    const value = createPasswordResetHandlers({
        pool,
        bcrypt: { hash: async () => "bcrypt-hash" },
        mailer: { sendResetLink: async () => {}, sendGoogleSignInNotice: async () => {}, sendPasswordChanged: async () => {}, canDeliverResetLink: () => true, ...mailer },
        audience,
        allowedRoles,
        validatePassword,
        bcryptCost: 12,
        frontendUrl: "http://localhost:5174",
        env: {},
        logger: { error() {}, info() {} },
        randomBytes: () => Buffer.alloc(32, 7),
        minimumDelayMs,
        wait,
        schedule: schedule || ((callback) => callbacks.push(callback)),
    });
    return { ...value, callbacks };
}

test("reset tokens are 32 random bytes encoded base64url and only their SHA-256 hash is stored", () => {
    const token = createResetToken(() => Buffer.alloc(32, 7));
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(token, "base64url").length, 32);
    assert.equal(hashResetToken(token), crypto.createHash("sha256").update(token).digest("hex"));
    assert.equal(hashResetToken(token).length, 64);
    assert.notEqual(hashResetToken(token), token);
});

test("forgot-password uses database time for token expiry and invalidation and stores only a hash", async () => {
    const pool = makePool({ user: { id: 4, email: "foodie@example.test", password: "hash", role: "admin", account_status: "active" } });
    const service = handlers({ pool });
    const res = response();
    await service.forgotPassword({ body: { email: " FOODIE@example.test " }, ip: "127.0.0.1" }, res);
    assert.deepEqual(res.body, FORGOT_RESPONSE);
    assert.equal(pool.queries.length, 0, "account lookup and writes happen after the response");
    await service.callbacks[0]();
    const inserts = pool.queries.filter(({ sql }) => /INSERT INTO password_reset_tokens/.test(sql));
    assert.equal(inserts.length, 1);
    assert.match(inserts[0].sql, /DATE_ADD\(NOW\(\), INTERVAL 30 MINUTE\)/);
    assert.match(pool.queries.find(({ sql }) => /UPDATE password_reset_tokens/.test(sql)).sql, /expires_at > NOW\(\)/);
    assert.match(pool.queries.find(({ sql }) => /DELETE FROM password_reset_tokens/.test(sql)).sql, /DATE_SUB\(NOW\(\), INTERVAL 7 DAY\)/);
    assert.equal(inserts[0].values[0], 4);
    assert.equal(inserts[0].values[1], hashResetToken(createResetToken(() => Buffer.alloc(32, 7))));
    assert.equal(inserts[0].values.includes(createResetToken(() => Buffer.alloc(32, 7))), false);
});

test("forgot-password response is identical for active, missing, disabled, Google-only, and wrong-audience accounts", async () => {
    const cases = [
        { name: "active", user: { id: 1, email: "a@example.test", password: "hash", role: "manager", account_status: "active" } },
        { name: "missing", user: null },
        { name: "disabled", user: { id: 2, email: "b@example.test", password: "hash", role: "admin", account_status: "inactive" } },
        { name: "Google-only", user: { id: 3, email: "c@example.test", password: null, role: "super_admin", account_status: "active" } },
        { name: "disabled Google-only", user: { id: 5, email: "e@example.test", password: null, role: "super_admin", account_status: "inactive" } },
        { name: "wrong audience", user: { id: 4, email: "d@example.test", password: "hash", role: "user", account_status: "active" } },
    ];
    const outputs = [];
    let googleNoticeCount = 0;
    for (const entry of cases) {
        const service = handlers({
            pool: makePool({ user: entry.user }),
            mailer: { sendGoogleSignInNotice: async () => { googleNoticeCount += 1; } },
        });
        const res = response();
        await service.forgotPassword({ body: { email: `${entry.name}@example.test` }, ip: "127.0.0.1" }, res);
        outputs.push({ statusCode: res.statusCode, body: res.body });
        for (const callback of service.callbacks) await callback();
    }
    assert.deepEqual(outputs, cases.map(() => ({ statusCode: 200, body: FORGOT_RESPONSE })));
    assert.equal(googleNoticeCount, 1);
});

test("Kitchen Staff are excluded from email reset and keep the Super Admin temporary-password flow", async () => {
    const pool = makePool({ user: { id: 8, email: "kitchen@example.test", password: "hash", role: "kitchen_staff", account_status: "active" } });
    const service = handlers({ pool });
    const res = response();
    await service.forgotPassword({ body: { email: "kitchen@example.test" }, ip: "127.0.0.1" }, res);
    assert.deepEqual(res.body, FORGOT_RESPONSE);
    assert.equal(pool.queries.length, 0);
    await service.callbacks[0]();
    assert.equal(pool.queries.length, 1);
    assert.equal(pool.queries.some(({ sql }) => /password_reset_tokens/.test(sql)), false);
});

test("reset validates audience and expiry with SQL and revokes sessions in the same transaction", async () => {
    let used = false;
    const queries = [];
    const pool = makePool({ onConnectionQuery: async (sql, values) => {
        queries.push({ sql, values });
        if (/^SELECT/.test(sql)) return [used ? [] : [{ token_id: 9, user_id: 4, email: "foodie@example.test" }]];
        if (/UPDATE password_reset_tokens/.test(sql)) { used = true; return [{ affectedRows: 1 }]; }
        return [{ affectedRows: 1 }];
    } });
    const service = handlers({ pool, mailer: { sendPasswordChanged: async () => { throw new Error("smtp failure"); } } });
    const token = createResetToken(() => Buffer.alloc(32, 7));
    const first = response();
    await service.resetPassword({ body: { token, new_password: "CorrectHorse1!", confirm_password: "CorrectHorse1!" } }, first);
    assert.equal(first.statusCode, 200);
    assert.equal(first.body.status, "success");
    assert.ok(queries.some(({ sql }) => /t\.audience = \?/.test(sql) && /t\.expires_at > NOW\(\)/.test(sql)));
    assert.ok(queries.some(({ sql }) => /UPDATE auth_sessions SET revoked_at = NOW\(\)/.test(sql)));
    assert.ok(queries.some(({ sql }) => /UPDATE password_reset_tokens SET used_at = NOW\(\)/.test(sql) && /expires_at > NOW\(\)/.test(sql)));
    assert.equal(queries.filter(({ sql }) => /UPDATE password_reset_tokens SET used_at = NOW\(\) WHERE user_id = \? AND used_at IS NULL$/.test(sql)).length, 1, "all remaining unused tokens are invalidated, including expired ones");
    assert.ok(queries.some(({ sql }) => /SET password = \?, must_change_password = 0/.test(sql)));
    assert.ok(queries.some(({ sql, values }) => /INSERT INTO admin_audit_logs/.test(sql) && !values.some((value) => typeof value === "string" && (value.includes(token) || value.includes("CorrectHorse1!")))));
    assert.ok(pool.queries.some(({ sql }) => /BEGIN/.test(sql)));
    assert.ok(pool.queries.some(({ sql }) => /COMMIT/.test(sql)));
    assert.equal(service.callbacks.length, 1);
    await service.callbacks[0]();
    assert.equal(first.body.status, "success");
    const second = response();
    await service.resetPassword({ body: { token, new_password: "CorrectHorse1!", confirm_password: "CorrectHorse1!" } }, second);
    assert.equal(second.statusCode, 400);
    assert.equal(second.body.message, "This reset link is invalid or has expired. Request a new link and try again.");
});

test("wrong-audience tokens are reported only as invalid", async () => {
    const pool = makePool({ resetRows: [] });
    const service = handlers({ pool });
    const res = response();
    await service.validateResetToken({ query: { token: createResetToken(() => Buffer.alloc(32, 7)) } }, res);
    assert.deepEqual(res.body, { valid: false, reason: "invalid" });
    assert.deepEqual(pool.queries[0].values.slice(1, 2), ["admin"]);
});

test("admin password policy uses the shared operational-account rules", () => {
    assert.equal(validateKitchenPassword("short"), false);
    assert.equal(validateKitchenPassword("longbutlowercase1!"), false);
    assert.equal(validateKitchenPassword("CorrectHorse1!"), true);
    assert.equal(validateKitchenPassword("CorrectHorse1!".repeat(10)), false);
    assert.equal(validateKitchenPassword(null), false);
});

test("password-reset rate limits have safe defaults and accept valid overrides", () => {
    assert.deepEqual(readPasswordResetRateLimitConfig({}), { windowMs: 3600000, forgotEmailMax: 3, forgotIpMax: 20, resetIpMax: 10, validateIpMax: 60 });
    assert.deepEqual(readPasswordResetRateLimitConfig({ PASSWORD_RESET_RATE_LIMIT_WINDOW_MS: "60000", PASSWORD_RESET_FORGOT_EMAIL_MAX_ATTEMPTS: "2", PASSWORD_RESET_FORGOT_IP_MAX_ATTEMPTS: "12", PASSWORD_RESET_RESET_IP_MAX_ATTEMPTS: "5", PASSWORD_RESET_VALIDATE_IP_MAX_ATTEMPTS: "30" }), { windowMs: 60000, forgotEmailMax: 2, forgotIpMax: 12, resetIpMax: 5, validateIpMax: 30 });
    assert.equal(readPasswordResetRateLimitConfig({ PASSWORD_RESET_FORGOT_EMAIL_MAX_ATTEMPTS: "0" }).forgotEmailMax, 3);
});

test("forgot-password applies a consistent minimum response delay", async () => {
    const waits = [];
    const pool = makePool();
    const service = handlers({ pool, minimumDelayMs: 40, wait: async (ms) => waits.push(ms) });
    const res = response();
    await service.forgotPassword({ body: { email: "" }, ip: "127.0.0.1" }, res);
    assert.ok(waits.length === 1 && waits[0] > 0);
    assert.deepEqual(res.body, FORGOT_RESPONSE);
    assert.equal(pool.queries.length, 0);
});

test("development reset links are logged only when the explicit flag is enabled", async () => {
    const messages = [];
    const logger = { info: (message) => messages.push(message), error: (message) => messages.push(message) };
    const link = "http://localhost:5174/reset-password?token=secret-token";
    const disabled = createPasswordResetMailer({ env: { NODE_ENV: "development", MAIL_DEV_LOG_LINKS: "false" }, logger, mailLibrary: { createTransport() { throw new Error("should not create transport"); } } });
    await disabled.sendResetLink("person@example.test", "secret-token", "http://localhost:5174");
    assert.equal(messages.some((message) => message.includes(link) || message.includes("secret-token")), false);
    const enabled = createPasswordResetMailer({ env: { NODE_ENV: "development", MAIL_DEV_LOG_LINKS: "true" }, logger, mailLibrary: { createTransport() { throw new Error("should not create transport"); } } });
    await enabled.sendResetLink("person@example.test", "secret-token", "http://localhost:5174");
    assert.equal(messages.filter((message) => message.includes(link)).length, 1);
    const production = createPasswordResetMailer({ env: { NODE_ENV: "production", MAIL_DEV_LOG_LINKS: "true" }, logger, mailLibrary: { createTransport() { throw new Error("should not create transport"); } } });
    await production.sendResetLink("person@example.test", "secret-token", "http://localhost:5174");
    assert.equal(messages.filter((message) => message.includes(link)).length, 1);
});

test("a reset-mail failure after the response cannot change the response", async () => {
    const pool = makePool({ user: { id: 1, email: "a@example.test", password: "hash", role: "super_admin", account_status: "active" } });
    const service = handlers({ pool, mailer: { sendResetLink: async () => { throw new Error("smtp failure"); } } });
    const res = response();
    await service.forgotPassword({ body: { email: "a@example.test" }, ip: "127.0.0.1" }, res);
    assert.deepEqual(res.body, FORGOT_RESPONSE);
    assert.equal(service.callbacks.length, 1);
    await service.callbacks[0]();
    assert.deepEqual(res.body, FORGOT_RESPONSE);
});
