const express = require("express");
const pool = require("../db");
const { receiveFoodImage } = require("../middleware/foodImageUpload");
const { isCloudinaryConfigured, uploadHomepageImage, destroyFoodImage } = require("../services/cloudinary");

const router = express.Router();
const HOMEPAGE_IMAGE_PUBLIC_ID = /^foodie\/homepage\/[a-zA-Z0-9_-]{1,80}$/;

router.post("/", receiveFoodImage, async (req, res) => {
    if (!isCloudinaryConfigured()) {
        return res.status(503).json({ status: "error", message: "Banner image uploads are not configured. Add the Cloudinary server environment variables." });
    }
    try {
        const uploaded = await uploadHomepageImage(req.file.buffer);
        return res.status(201).json({ status: "success", image: { url: uploaded.secure_url, public_id: uploaded.public_id } });
    } catch (error) {
        console.error("Homepage image upload error:", error.http_code || error.name || "CloudinaryError");
        return res.status(502).json({ status: "error", message: "Cloudinary could not store this banner image. Please try again." });
    }
});

router.delete("/", async (req, res) => {
    const publicId = req.body?.public_id;
    if (typeof publicId !== "string" || !HOMEPAGE_IMAGE_PUBLIC_ID.test(publicId)) {
        return res.status(400).json({ status: "error", message: "A valid Foodie banner image ID is required." });
    }
    try {
        const [[reference]] = await pool.query("SELECT COUNT(*) AS total FROM homepage_content WHERE LOCATE(?, image_url) > 0", [publicId]);
        if (Number(reference.total) > 0) {
            return res.status(409).json({ status: "error", message: "This image is still used by a website page and cannot be removed." });
        }
        await destroyFoodImage(publicId);
        return res.json({ status: "success", message: "Unused banner image removed." });
    } catch (error) {
        if (error.code === "CLOUDINARY_NOT_CONFIGURED") {
            return res.status(503).json({ status: "error", message: "Cloudinary is not configured on the server." });
        }
        console.error("Unused homepage image cleanup error:", error.code || error.http_code || error.name || "CloudinaryError");
        return res.status(502).json({ status: "error", message: "Cloudinary could not remove the unused banner image." });
    }
});

module.exports = router;
