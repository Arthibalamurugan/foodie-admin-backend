const pool = require("../db");
const { destroyFoodImage } = require("./cloudinary");

async function deleteFoodImageIfUnused(publicId) {
    if (!publicId) return { deleted: false, reason: "not_cloudinary" };
    if (!/^foodie\/foods\/[a-zA-Z0-9_-]{1,80}$/.test(publicId)) return { deleted: false, reason: "invalid_public_id" };
    try {
        const [[reference]] = await pool.query("SELECT COUNT(*) AS total FROM foods WHERE cloudinary_public_id = ?", [publicId]);
        if (Number(reference.total) > 0) return { deleted: false, reason: "still_referenced" };
        await destroyFoodImage(publicId);
        return { deleted: true };
    } catch (error) {
        console.warn("Cloudinary image cleanup deferred:", error.code || error.http_code || error.name || "CloudinaryError");
        return { deleted: false, reason: error.code === "CLOUDINARY_NOT_CONFIGURED" ? "not_configured" : "cloudinary_error" };
    }
}

module.exports = { deleteFoodImageIfUnused };
