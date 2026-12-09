const jwt = require("jsonwebtoken");
const pool = require("../db");
const { hashToken } = require("../services/authSession");

const authMiddleware = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;

        // Check Authorization header
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                status: "error",
                message: "Access denied. Token required."
            });
        }

        const token = authHeader.split(" ")[1];

        // Verify token
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const [sessions] = await pool.query(
            `SELECT s.user_id, u.account_status, u.role, u.must_change_password FROM auth_sessions s
             JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > NOW()`,
            [hashToken(token)],
        );
        if (!sessions.length || Number(sessions[0].user_id) !== Number(decoded.id)) {
            return res.status(401).json({ status: "error", message: "Session expired or signed out. Please sign in again." });
        }
        if (sessions[0].account_status !== "active") {
            return res.status(403).json({ status: "error", code: "ACCOUNT_INACTIVE", message: "This account is inactive. Contact Foodie support." });
        }

        req.user = { ...decoded, role: sessions[0].role, must_change_password: Number(sessions[0].must_change_password) === 1 };
        req.authTokenHash = hashToken(token);

        if (["kitchen_staff", "manager"].includes(req.user.role) && req.user.must_change_password) {
            const path = req.originalUrl.split("?")[0];
            if (!["/api/auth/change-temporary-password", "/api/auth/logout"].includes(path)) {
                return res.status(403).json({ status: "error", code: "PASSWORD_CHANGE_REQUIRED", message: "Change your temporary password before using this account." });
            }
        }

        return next();

    } catch (error) {
        if (error.name !== "JsonWebTokenError" && error.name !== "TokenExpiredError" && error.name !== "NotBeforeError") {
            console.error("Authentication session lookup error:", error.code || error.message);
            return res.status(500).json({ status: "error", message: "Could not verify your session." });
        }
        return res.status(401).json({
            status: "error",
            message: "Invalid or expired token"
        });
    }
};

module.exports = authMiddleware;
