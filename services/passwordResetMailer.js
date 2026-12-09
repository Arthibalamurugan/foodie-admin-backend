const nodemailer = require("nodemailer");

function smtpConfig(env) {
    const port = Number(env.SMTP_PORT);
    if (!env.SMTP_HOST || !Number.isInteger(port) || port < 1 || port > 65535 || !env.SMTP_USER || !env.SMTP_PASS || !env.MAIL_FROM) return null;
    if (!["true", "false"].includes(String(env.SMTP_SECURE || "").toLowerCase())) return null;
    return { host: env.SMTP_HOST, port, secure: String(env.SMTP_SECURE).toLowerCase() === "true", auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } };
}

function createPasswordResetMailer({ env = process.env, logger = console, mailLibrary = nodemailer } = {}) {
    let transporter;
    function getTransporter() {
        if (transporter) return transporter;
        const config = smtpConfig(env);
        if (!config) return null;
        transporter = mailLibrary.createTransport(config);
        return transporter;
    }

    async function deliver(message, { link = null } = {}) {
        const transport = getTransporter();
        if (!transport) {
            if (link && env.NODE_ENV !== "production" && env.MAIL_DEV_LOG_LINKS === "true") {
                logger.info(`[password-reset] Development reset link: ${link}`);
            } else {
                logger.error("Password reset mail is not configured; no message was sent.");
            }
            return;
        }
        await transport.sendMail({ from: env.MAIL_FROM, ...message });
    }

    function frontendLink(origin, token) {
        if (!origin || typeof token !== "string") return null;
        try {
            const url = new URL("/reset-password", origin);
            url.searchParams.set("token", token);
            return url.toString();
        } catch {
            return null;
        }
    }

    return {
        canDeliverResetLink(frontendOrigin) {
            const linkCanBeBuilt = Boolean(frontendLink(frontendOrigin, "token"));
            return linkCanBeBuilt && (Boolean(smtpConfig(env)) || (env.NODE_ENV !== "production" && env.MAIL_DEV_LOG_LINKS === "true"));
        },
        reportResetUnavailable() {
            logger.error("Password reset mail is not configured; no message was sent.");
        },
        async sendResetLink(email, token, frontendOrigin) {
            const link = frontendLink(frontendOrigin, token);
            if (!link) {
                logger.error("Password reset mail is not configured; no message was sent.");
                return;
            }
            const text = `Use this link to reset your Foodie password. It expires in 30 minutes. If you did not request this, ignore this email.\n\n${link}`;
            const html = `<p>Use the link below to reset your Foodie password. It expires in 30 minutes.</p><p><a href="${link}">Reset password</a></p><p>If you did not request this, ignore this email.</p>`;
            await deliver({ to: email, subject: "Reset your Foodie password", text, html }, { link });
        },
        async sendPasswordChanged(email) {
            await deliver({ to: email, subject: "Your Foodie password was changed", text: "Your Foodie password was changed. If you did not make this change, contact Foodie support.", html: "<p>Your Foodie password was changed.</p><p>If you did not make this change, contact Foodie support.</p>" });
        },
        async sendGoogleSignInNotice(email) {
            await deliver({ to: email, subject: "Your Foodie sign-in method", text: "This account uses Google sign-in. Sign in with Google to access your Foodie account.", html: "<p>This account uses Google sign-in. Sign in with Google to access your Foodie account.</p>" });
        },
    };
}

module.exports = { createPasswordResetMailer, smtpConfig };
