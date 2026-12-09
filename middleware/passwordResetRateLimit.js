const crypto = require("node:crypto");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const DEFAULTS = Object.freeze({ windowMs: 60 * 60 * 1000, forgotEmailMax: 3, forgotIpMax: 20, resetIpMax: 10, validateIpMax: 60 });

function positiveInteger(value, fallback) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function readPasswordResetRateLimitConfig(env = process.env) {
    return {
        windowMs: positiveInteger(env.PASSWORD_RESET_RATE_LIMIT_WINDOW_MS, DEFAULTS.windowMs),
        forgotEmailMax: positiveInteger(env.PASSWORD_RESET_FORGOT_EMAIL_MAX_ATTEMPTS, DEFAULTS.forgotEmailMax),
        forgotIpMax: positiveInteger(env.PASSWORD_RESET_FORGOT_IP_MAX_ATTEMPTS, DEFAULTS.forgotIpMax),
        resetIpMax: positiveInteger(env.PASSWORD_RESET_RESET_IP_MAX_ATTEMPTS, DEFAULTS.resetIpMax),
        validateIpMax: positiveInteger(env.PASSWORD_RESET_VALIDATE_IP_MAX_ATTEMPTS, DEFAULTS.validateIpMax),
    };
}

function genericEmailKey(req) {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    return `${ipKeyGenerator(req.ip)}:${email || crypto.createHash("sha256").update("missing-email").digest("hex")}`;
}

function makeLimiter({ windowMs, limit, keyGenerator }) {
    return rateLimit({
        windowMs,
        limit,
        skipSuccessfulRequests: false,
        standardHeaders: true,
        legacyHeaders: false,
        ...(keyGenerator ? { keyGenerator } : {}),
        handler(req, res) {
            const resetTime = req.rateLimit?.resetTime?.getTime?.();
            const retryAfterSeconds = resetTime ? Math.max(1, Math.ceil((resetTime - Date.now()) / 1000)) : Math.ceil(windowMs / 1000);
            res.set("Retry-After", String(retryAfterSeconds));
            res.status(429).json({ status: "error", message: "Too many authentication attempts. Please try again later." });
        },
    });
}

function createPasswordResetLimiters(env = process.env) {
    const config = readPasswordResetRateLimitConfig(env);
    return {
        forgotIp: makeLimiter({ windowMs: config.windowMs, limit: config.forgotIpMax }),
        forgotEmail: makeLimiter({ windowMs: config.windowMs, limit: config.forgotEmailMax, keyGenerator: genericEmailKey }),
        reset: makeLimiter({ windowMs: config.windowMs, limit: config.resetIpMax }),
        validate: makeLimiter({ windowMs: config.windowMs, limit: config.validateIpMax }),
    };
}

module.exports = { createPasswordResetLimiters, readPasswordResetRateLimitConfig };
