const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");

const FORGOT_RESPONSE = Object.freeze({ status: "success", message: "If an eligible account exists, a password reset link will be sent." });
const INVALID_TOKEN_RESPONSE = Object.freeze({ status: "error", message: "This reset link is invalid or has expired. Request a new link and try again." });
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function createResetToken(randomBytes = crypto.randomBytes) {
    return randomBytes(32).toString("base64url");
}

function hashResetToken(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}

function normalizeEmail(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function tokenHashFrom(value) {
    return typeof value === "string" && TOKEN_PATTERN.test(value) ? hashResetToken(value) : null;
}

function createPasswordResetHandlers({
    pool,
    bcrypt,
    mailer,
    audience,
    allowedRoles,
    validatePassword,
    bcryptCost,
    frontendUrl,
    env = process.env,
    logger = console,
    randomBytes = crypto.randomBytes,
    minimumDelayMs = 250,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    schedule = (callback) => setImmediate(callback),
}) {
    const roleSql = allowedRoles.map(() => "?").join(", ");

    function safeAfterResponse(task) {
        try {
            schedule(() => {
                return Promise.resolve().then(task).catch(() => logger.error("Password reset notification could not be sent."));
            });
        } catch {
            logger.error("Password reset notification could not be sent.");
        }
    }

    async function ensureMinimumDelay(startedAt) {
        const remaining = minimumDelayMs - (performance.now() - startedAt);
        if (remaining > 0) await wait(remaining);
    }

    async function processForgotPassword(email, requestedIp) {
        let notification;
        try {
            if (email) {
                const [rows] = await pool.query("SELECT id, email, password, role, account_status FROM users WHERE email = ? LIMIT 1", [email]);
                const user = rows[0];
                if (user && allowedRoles.includes(user.role) && user.account_status === "active") {
                    if (user.password == null) {
                        notification = () => mailer.sendGoogleSignInNotice(user.email);
                    } else {
                        if (typeof mailer.canDeliverResetLink === "function" && !mailer.canDeliverResetLink(frontendUrl)) {
                            notification = () => mailer.reportResetUnavailable();
                        } else {
                            const rawToken = createResetToken(randomBytes);
                            const tokenHash = hashResetToken(rawToken);
                            let connection;
                            try {
                                connection = await pool.getConnection();
                                await connection.beginTransaction();
                                await connection.query(
                                    "DELETE FROM password_reset_tokens WHERE user_id = ? AND created_at < DATE_SUB(NOW(), INTERVAL 7 DAY) AND (used_at IS NOT NULL OR expires_at <= NOW())",
                                    [user.id],
                                );
                                await connection.query(
                                    "UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL AND expires_at > NOW()",
                                    [user.id],
                                );
                                await connection.query(
                                    "INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, requested_ip, audience) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 30 MINUTE), ?, ?)",
                                    [user.id, tokenHash, requestedIp, audience],
                                );
                                await connection.commit();
                                notification = () => mailer.sendResetLink(user.email, rawToken, frontendUrl);
                            } catch (error) {
                                if (connection) await connection.rollback().catch(() => {});
                                throw error;
                            } finally {
                                connection?.release();
                            }
                        }
                    }
                }
            }
        } catch {
            logger.error("Password reset request could not be processed.");
            notification = undefined;
        }

        if (notification) {
            try {
                await notification();
            } catch {
                logger.error("Password reset notification could not be sent.");
            }
        }
    }

    async function forgotPassword(req, res) {
        const startedAt = performance.now();
        const email = normalizeEmail(req.body?.email);
        const requestedIp = typeof req.ip === "string" ? req.ip : null;
        await ensureMinimumDelay(startedAt).catch(() => {});
        res.status(200).json(FORGOT_RESPONSE);
        safeAfterResponse(() => processForgotPassword(email, requestedIp));
    }

    async function validateResetToken(req, res) {
        const tokenHash = tokenHashFrom(req.query?.token);
        if (!tokenHash) return res.status(200).json({ valid: false, reason: "invalid" });
        try {
            const [rows] = await pool.query(
                `SELECT t.id FROM password_reset_tokens t JOIN users u ON u.id = t.user_id
                 WHERE t.token_hash = ? AND t.audience = ? AND t.used_at IS NULL AND t.expires_at > NOW()
                 AND u.account_status = 'active' AND u.password IS NOT NULL AND u.role IN (${roleSql}) LIMIT 1`,
                [tokenHash, audience, ...allowedRoles],
            );
            return res.status(200).json(rows.length ? { valid: true } : { valid: false, reason: "invalid" });
        } catch {
            logger.error("Password reset token validation could not be completed.");
            return res.status(200).json({ valid: false, reason: "invalid" });
        }
    }

    async function resetPassword(req, res) {
        const tokenHash = tokenHashFrom(req.body?.token);
        const password = req.body?.new_password;
        if (!tokenHash) return res.status(400).json(INVALID_TOKEN_RESPONSE);
        if (typeof password !== "string" || !validatePassword(password)) {
            return res.status(400).json({ status: "error", message: "Password does not meet the requirements." });
        }
        if (req.body?.confirm_password !== password) {
            return res.status(400).json({ status: "error", message: "Passwords do not match." });
        }

        let connection;
        let email;
        try {
            connection = await pool.getConnection();
            await connection.beginTransaction();
            const [rows] = await connection.query(
                `SELECT t.id AS token_id, u.id AS user_id, u.email FROM password_reset_tokens t JOIN users u ON u.id = t.user_id
                 WHERE t.token_hash = ? AND t.audience = ? AND t.used_at IS NULL AND t.expires_at > NOW()
                 AND u.account_status = 'active' AND u.password IS NOT NULL AND u.role IN (${roleSql}) LIMIT 1 FOR UPDATE`,
                [tokenHash, audience, ...allowedRoles],
            );
            if (!rows.length) {
                await connection.rollback();
                return res.status(400).json(INVALID_TOKEN_RESPONSE);
            }
            const reset = rows[0];
            const passwordHash = await bcrypt.hash(password, bcryptCost);
            const [updatedUser] = await connection.query(
                `UPDATE users SET password = ?, must_change_password = 0 WHERE id = ? AND account_status = 'active' AND role IN (${roleSql}) AND password IS NOT NULL`,
                [passwordHash, reset.user_id, ...allowedRoles],
            );
            if (updatedUser.affectedRows !== 1) {
                await connection.rollback();
                return res.status(400).json(INVALID_TOKEN_RESPONSE);
            }
            const [usedToken] = await connection.query(
                "UPDATE password_reset_tokens SET used_at = NOW() WHERE id = ? AND audience = ? AND used_at IS NULL AND expires_at > NOW()",
                [reset.token_id, audience],
            );
            if (usedToken.affectedRows !== 1) {
                await connection.rollback();
                return res.status(400).json(INVALID_TOKEN_RESPONSE);
            }
            await connection.query(
                "UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL",
                [reset.user_id],
            );
            await connection.query("UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL", [reset.user_id]);
            await connection.query(
                "INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (NULL, 'user.password_reset', 'user', ?, ?)",
                [String(reset.user_id), JSON.stringify({ audience, sessions_revoked: true })],
            );
            await connection.commit();
            email = reset.email;
        } catch {
            if (connection) await connection.rollback().catch(() => {});
            logger.error("Password reset could not be completed.");
            return res.status(500).json({ status: "error", message: "Password reset could not be completed. Please try again." });
        } finally {
            connection?.release();
        }
        res.json({ status: "success", message: "Your password was changed. You can now sign in." });
        safeAfterResponse(() => mailer.sendPasswordChanged(email));
    }

    return { forgotPassword, validateResetToken, resetPassword };
}

module.exports = {
    FORGOT_RESPONSE,
    INVALID_TOKEN_RESPONSE,
    createPasswordResetHandlers,
    createResetToken,
    hashResetToken,
    normalizeEmail,
    tokenHashFrom,
};
