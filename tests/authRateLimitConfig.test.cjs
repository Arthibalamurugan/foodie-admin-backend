const test = require("node:test");
const assert = require("node:assert/strict");
const { readRateLimitConfig, readTrustProxy } = require("../middleware/authRateLimit");

test("admin auth limiter defaults to thirty attempts per fifteen minutes", () => {
    assert.deepEqual(readRateLimitConfig({}), { windowMs: 900000, max: 30, ipMax: 300 });
});

test("admin auth limiter accepts valid environment settings and ignores invalid values", () => {
    assert.deepEqual(readRateLimitConfig({ AUTH_RATE_LIMIT_WINDOW_MS: "60000", AUTH_RATE_LIMIT_MAX_ATTEMPTS: "35", AUTH_IP_RATE_LIMIT_MAX_ATTEMPTS: "350" }), { windowMs: 60000, max: 35, ipMax: 350 });
    assert.deepEqual(readRateLimitConfig({ AUTH_RATE_LIMIT_WINDOW_MS: "0", AUTH_RATE_LIMIT_MAX_ATTEMPTS: "nope", AUTH_IP_RATE_LIMIT_MAX_ATTEMPTS: "-1" }), { windowMs: 900000, max: 30, ipMax: 300 });
});

test("trust proxy defaults off and accepts explicit booleans, hop counts, and proxy lists", () => {
    assert.equal(readTrustProxy(undefined), false);
    assert.equal(readTrustProxy("true"), true);
    assert.equal(readTrustProxy("0"), 0);
    assert.deepEqual(readTrustProxy("loopback, 10.0.0.0/8"), ["loopback", "10.0.0.0/8"]);
});
