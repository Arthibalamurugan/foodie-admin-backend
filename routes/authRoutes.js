const express = require("express");
const bcrypt = require("bcrypt");
const router = express.Router();
const { createAuthLimiter, createIpLimiter } = require("../middleware/authRateLimit");
const authLimiter = createAuthLimiter();
const authIpLimiter = createIpLimiter();
const { OAuth2Client } = require("google-auth-library");
const authMiddleware = require("../middleware/authMiddleware");
const { createAuthToken } = require("../services/authSession");
const { auditAdminAction } = require("../services/auditLog");
const { recordKitchenStaffActivity } = require("../services/kitchenStaffActivity");
const { validateKitchenPassword } = require("../services/kitchenStaffPolicy");
const { createPasswordResetMailer } = require("../services/passwordResetMailer");
const { createPasswordResetHandlers } = require("../services/passwordResetService");
const { createPasswordResetLimiters } = require("../middleware/passwordResetRateLimit");

const pool = require("../db");
const passwordResetMailer = createPasswordResetMailer();
const passwordResetHandlers = createPasswordResetHandlers({
    pool,
    bcrypt,
    mailer: passwordResetMailer,
    audience: "admin",
    allowedRoles: ["admin", "manager", "super_admin"],
    validatePassword: validateKitchenPassword,
    bcryptCost: 12,
    frontendUrl: process.env.ADMIN_FRONTEND_URL,
});
const passwordResetLimiters = createPasswordResetLimiters();

const googleClient = new OAuth2Client(
    process.env.GOOGLE_CLIENT_ID
);

router.post("/forgot-password", passwordResetLimiters.forgotIp, passwordResetLimiters.forgotEmail, passwordResetHandlers.forgotPassword);
router.get("/reset-password/validate", passwordResetLimiters.validate, passwordResetHandlers.validateResetToken);
router.post("/reset-password", passwordResetLimiters.reset, passwordResetHandlers.resetPassword);

// POST - User Login
router.post("/login", authLimiter, authIpLimiter, async (req, res) => {
    try {
        const { email, password } = req.body;

        // 1. Validate input
        if (!email || !password) {
            return res.status(400).json({
                status: "error",
                message: "Email and password are required"
            });
        }

        if (typeof email !== "string" || typeof password !== "string") {
            return res.status(400).json({
                status: "error",
                message: "Invalid input"
            });
        }

        const normalizedEmail = email.trim().toLowerCase();

        // 2. Find user by email
        const [users] = await pool.query(
            "SELECT * FROM users WHERE email = ?",
            [normalizedEmail]
        );

        if (users.length === 0) {
            return res.status(401).json({
                status: "error",
                message: "Invalid email or password"
            });
        }

        const user = users[0];

        // 3. Compare entered password with hashed password
        const isPasswordValid = await bcrypt.compare(
            password,
            user.password
        );

        if (!isPasswordValid) {
            return res.status(401).json({
                status: "error",
                message: "Invalid email or password"
            });
        }

        if (user.account_status !== "active") {
            return res.status(403).json({ status: "error", code: "ACCOUNT_INACTIVE", message: "This account is inactive. Contact Foodie support." });
        }

        const accountTypeRoles = {
            owner: ["super_admin"],
            manager: ["manager", "admin"],
            kitchen_staff: ["kitchen_staff"],
        };
        if (req.body?.account_type && (!accountTypeRoles[req.body.account_type] || !accountTypeRoles[req.body.account_type].includes(user.role))) {
            return res.status(403).json({ status: "error", code: "ACCOUNT_TYPE_MISMATCH", message: "The selected account type does not match this account." });
        }
        if (!["admin", "manager", "super_admin", "kitchen_staff"].includes(user.role)) {
            return res.status(403).json({ status: "error", message: "Admin access required." });
        }
        // 4. Generate JWT token
        const token = await createAuthToken(user);
        await pool.query("UPDATE users SET last_login_at = NOW() WHERE id = ?", [user.id]);
        if (["admin", "super_admin"].includes(user.role)) {
            await auditAdminAction({ actorUserId: user.id, action: "admin.login", entityType: "session", details: { role: user.role } });
        } else if (user.role === "kitchen_staff") {
            await recordKitchenStaffActivity({ actorUserId: user.id, staffId: user.id, action: "kitchen_staff.login" });
        }

        // 5. Login success response
        res.json({
            status: "success",
            message: "Login successful",
            token: token,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role,
                must_change_password: Boolean(user.must_change_password),
            }
        });

    } catch (error) {
        console.error("Login error:", error.message);

        res.status(500).json({
            status: "error",
            message: "Login failed"
        });
    }
});
// POST - Google Login
router.post("/google", authLimiter, authIpLimiter, async (req, res) => {
    try {
        const { credential } = req.body;

        if (!credential) {
            return res.status(400).json({
                status: "error",
                message: "Google credential is required"
            });
        }

        // 1. Verify Google ID token
        const ticket = await googleClient.verifyIdToken({
            idToken: credential,
            audience: process.env.GOOGLE_CLIENT_ID
        });

        const payload = ticket.getPayload();

        const googleId = payload.sub;
        const name = payload.name;
        const email = payload.email;
        const emailVerified = payload.email_verified;

        if (!email || !emailVerified) {
            return res.status(401).json({
                status: "error",
                message: "Google email is not verified"
            });
        }

        // 2. Check whether user already exists
        const [users] = await pool.query(
            "SELECT * FROM users WHERE email = ?",
            [email.toLowerCase()]
        );

        let user;

        if (users.length > 0) {
            user = users[0];
            if (!["admin", "super_admin"].includes(user.role) || (req.body?.account_type && (req.body.account_type !== "owner" || user.role !== "super_admin"))) {
                return res.status(403).json({ status: "error", message: "Admin access required." });
            }
            if (user.account_status !== "active") {
                return res.status(403).json({ status: "error", code: "ACCOUNT_INACTIVE", message: "This account is inactive. Contact Foodie support." });
            }

            // Link Google ID if not already linked
            if (!user.google_id) {
                await pool.query(
                    "UPDATE users SET google_id = ? WHERE id = ?",
                    [googleId, user.id]
                );
            }
        } else {
            return res.status(403).json({ status: "error", message: "An existing administrator account is required." });
        }

        // 4. Generate Foodie JWT
        const token = await createAuthToken(user);
        if (["admin", "super_admin"].includes(user.role)) {
            await auditAdminAction({ actorUserId: user.id, action: "admin.login", entityType: "session", details: { role: user.role, provider: "google" } });
        }

        // 5. Response
        res.json({
            status: "success",
            message: "Google login successful",
            token,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role
            }
        });

    } catch (error) {
        console.error("Google login error:", error.message);

        res.status(401).json({
            status: "error",
            message: "Google authentication failed"
        });
    }
});

router.post("/logout", authMiddleware, async (req, res) => {
    try {
        await pool.query("UPDATE auth_sessions SET revoked_at = NOW() WHERE token_hash = ? AND revoked_at IS NULL", [req.authTokenHash]);
        if (req.user.role === "kitchen_staff") {
            await recordKitchenStaffActivity({ actorUserId: req.user.id, staffId: req.user.id, action: "kitchen_staff.logout" });
        }
        return res.json({ status: "success", message: "Signed out successfully." });
    } catch (error) {
        console.error("Logout error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not end this session." });
    }
});

router.post("/change-temporary-password", authMiddleware, authLimiter, authIpLimiter, async (req, res) => {
    if (!["kitchen_staff", "manager"].includes(req.user.role)) return res.status(403).json({ status: "error", message: "This password change is only for operational staff accounts." });
    if (!req.user.must_change_password) return res.status(409).json({ status: "error", message: "No temporary password change is required." });
    const password = req.body?.new_password;
    if (!validateKitchenPassword(password)) return res.status(400).json({ status: "error", message: "Password must be at least 12 characters and include uppercase, lowercase, number, and symbol characters." });
    if (req.body?.confirm_password !== password) return res.status(400).json({ status: "error", message: "Passwords do not match." });
    let connection;
    try {
        const passwordHash = await bcrypt.hash(password, 12);
        connection = await pool.getConnection();
        await connection.beginTransaction();
        await connection.query("UPDATE users SET password = ?, must_change_password = 0 WHERE id = ? AND role = ?", [passwordHash, req.user.id, req.user.role]);
        await connection.query("UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = ? AND token_hash <> ? AND revoked_at IS NULL", [req.user.id, req.authTokenHash]);
        if (req.user.role === "kitchen_staff") {
            await recordKitchenStaffActivity({ connection, actorUserId: req.user.id, staffId: req.user.id, action: "kitchen_staff.temporary_password_changed", details: { other_sessions_revoked: true } });
        } else {
            await connection.query(
                "INSERT INTO admin_audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, 'manager.temporary_password_changed', 'user', ?, JSON_OBJECT('other_sessions_revoked', true))",
                [req.user.id, String(req.user.id)],
            );
        }
        await connection.commit();
        return res.json({ status: "success", message: "Password changed. You may continue or sign in again." });
    } catch (error) {
        if (connection) await connection.rollback().catch(() => {});
        console.error("Temporary staff password change error:", error.code || error.message);
        return res.status(500).json({ status: "error", message: "Could not change the temporary password." });
    } finally {
        connection?.release();
    }
});

module.exports = router;

