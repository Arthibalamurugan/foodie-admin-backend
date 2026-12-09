const crypto = require("node:crypto");
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 30;
const DEFAULT_IP_MAX_ATTEMPTS = 300;

function positiveInteger(value, fallback) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function readRateLimitConfig(env = process.env) {
    return {
        windowMs: positiveInteger(env.AUTH_RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS),
        max: positiveInteger(env.AUTH_RATE_LIMIT_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS),
        ipMax: positiveInteger(env.AUTH_IP_RATE_LIMIT_MAX_ATTEMPTS, DEFAULT_IP_MAX_ATTEMPTS),
    };
}

function readTrustProxy(value) {
    if (value == null || value.trim() === "") return false;
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
    if (/^\d+$/.test(normalized)) return Number(normalized);
    return value.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function emailForLimit(req) {
    const submittedEmail = typeof req.body?.email === "string" ? req.body.email : "";
    if (submittedEmail) return submittedEmail.trim().toLowerCase();
    const credential = typeof req.body?.credential === "string" ? req.body.credential : "";
    const payloadPart = credential.split(".")[1];
    if (payloadPart) {
        try {
            const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
            if (typeof payload.email === "string") return payload.email.trim().toLowerCase();
        } catch { /* Invalid credentials are handled by the existing auth route. */ }
    }
    if (typeof req.user?.email === "string") return req.user.email.trim().toLowerCase();
    return crypto.createHash("sha256").update(credential || "missing-email").digest("hex");
}

function createAuthLimiter(config = readRateLimitConfig()) {
    return rateLimit({
        windowMs: config.windowMs,
        limit: config.max,
        skipSuccessfulRequests: true,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator(req) {
            return `${ipKeyGenerator(req.ip)}:${emailForLimit(req)}`;
        },
        handler(req, res) {
            const resetTime = req.rateLimit?.resetTime?.getTime?.();
            const retryAfterSeconds = resetTime
                ? Math.max(1, Math.ceil((resetTime - Date.now()) / 1000))
                : Math.ceil(config.windowMs / 1000);
            res.set("Retry-After", String(retryAfterSeconds));
            res.status(429).json({ status: "error", message: "Too many authentication attempts. Please try again later." });
        },
    });
}

function createIpLimiter(config = readRateLimitConfig()) {
    return rateLimit({
        windowMs: config.windowMs,
        limit: config.ipMax,
        skipSuccessfulRequests: true,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator(req) {
            return ipKeyGenerator(req.ip);
        },
        handler(req, res) {
            const resetTime = req.rateLimit?.resetTime?.getTime?.();
            const retryAfterSeconds = resetTime
                ? Math.max(1, Math.ceil((resetTime - Date.now()) / 1000))
                : Math.ceil(config.windowMs / 1000);
            res.set("Retry-After", String(retryAfterSeconds));
            res.status(429).json({ status: "error", message: "Too many authentication attempts. Please try again later." });
        },
    });
}

module.exports = { createAuthLimiter, createIpLimiter, readRateLimitConfig, readTrustProxy };
