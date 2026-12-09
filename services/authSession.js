const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const pool = require("../db");

function hashToken(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}

async function createAuthToken(user) {
    await pool.query("DELETE FROM auth_sessions WHERE expires_at < NOW() OR revoked_at < DATE_SUB(NOW(), INTERVAL 30 DAY)");
    const token = jwt.sign(
        { id: user.id, email: user.email, jti: crypto.randomUUID() },
        process.env.JWT_SECRET,
        { expiresIn: process.env.JWT_EXPIRES_IN || "1d" },
    );
    const decoded = jwt.decode(token);
    await pool.query(
        "INSERT INTO auth_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
        [hashToken(token), user.id, new Date(decoded.exp * 1000)],
    );
    return token;
}

module.exports = { createAuthToken, hashToken };
