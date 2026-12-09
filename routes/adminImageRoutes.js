const express = require("express");
const pool = require("../db");
const authMiddleware = require("../middleware/authMiddleware");
const adminMiddleware = require("../middleware/adminMiddleware");
const { receiveFoodImage } = require("../middleware/foodImageUpload");
const { isCloudinaryConfigured, uploadFoodImage, destroyFoodImage } = require("../services/cloudinary");

const router = express.Router();
const FOOD_IMAGE_PUBLIC_ID = /^foodie\/foods\/[a-zA-Z0-9_-]{1,80}$/;

router.use(authMiddleware, adminMiddleware);

router.post("/", receiveFoodImage, async (req, res) => {
    if (!isCloudinaryConfigured()) {
        return res.status(503).json({ status: "error", message: "Food image uploads are not configured. Add the Cloudinary server environment variables." });
    }
    try {
        const uploaded = await uploadFoodImage(req.file.buffer);
        return res.status(201).json({
            status: "success",
            image: { url: uploaded.secure_url, public_id: uploaded.public_id },
        });
    } catch (error) {
        console.error("Food image upload error:", error.http_code || error.name || "CloudinaryError");
        return res.status(502).json({ status: "error", message: "Cloudinary could not store this image. Please try again." });
    }
});

router.delete("/", async (req, res) => {
    const publicId = req.body?.public_id;
    if (typeof publicId !== "string" || !FOOD_IMAGE_PUBLIC_ID.test(publicId)) {
        return res.status(400).json({ status: "error", message: "A valid Foodie image public ID is required." });
    }
    try {
        const [[reference]] = await pool.query("SELECT COUNT(*) AS total FROM foods WHERE cloudinary_public_id = ?", [publicId]);
        if (Number(reference.total) > 0) {
            return res.status(409).json({ status: "error", message: "This image is still used by a food item and cannot be removed." });
        }
        await destroyFoodImage(publicId);
        return res.json({ status: "success", message: "Unused food image removed." });
    } catch (error) {
        if (error.code === "CLOUDINARY_NOT_CONFIGURED") {
            return res.status(503).json({ status: "error", message: "Cloudinary is not configured on the server." });
        }
        console.error("Unused food image cleanup error:", error.http_code || error.name || "CloudinaryError");
        return res.status(502).json({ status: "error", message: "Cloudinary could not remove the unused image." });
    }
});

module.exports = router;
