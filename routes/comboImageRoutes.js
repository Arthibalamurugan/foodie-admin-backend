const express = require("express");
const pool = require("../db");
const { receiveFoodImage } = require("../middleware/foodImageUpload");
const { isCloudinaryConfigured, uploadComboImage, destroyFoodImage } = require("../services/cloudinary");

const router = express.Router();
const COMBO_IMAGE_PUBLIC_ID = /^foodie\/combos\/[a-zA-Z0-9_-]{1,80}$/;

async function uploadImage(req, res) {
    if (!isCloudinaryConfigured()) {
        return res.status(503).json({ status: "error", message: "Combo image uploads are not configured. Add the Cloudinary server environment variables." });
    }
    try {
        const uploaded = await uploadComboImage(req.file.buffer);
        return res.status(201).json({ status: "success", image: { url: uploaded.secure_url, public_id: uploaded.public_id } });
    } catch (error) {
        console.error("Combo image upload error:", error.http_code || error.name || "CloudinaryError");
        return res.status(502).json({ status: "error", message: "Cloudinary could not store this combo image. Please try again." });
    }
}

router.post("/create", receiveFoodImage, uploadImage);
router.post("/update", receiveFoodImage, uploadImage);

router.delete("/:operation", async (req, res) => {
    if (!new Set(["create", "update"]).has(req.params.operation)) {
        return res.status(404).json({ status: "error", message: "Combo image operation not found." });
    }
    const publicId = req.body?.public_id;
    if (typeof publicId !== "string" || !COMBO_IMAGE_PUBLIC_ID.test(publicId)) {
        return res.status(400).json({ status: "error", message: "A valid Foodie combo image ID is required." });
    }
    try {
        const [[reference]] = await pool.query("SELECT COUNT(*) AS total FROM food_combos WHERE LOCATE(?, image) > 0", [publicId]);
        if (Number(reference.total) > 0) {
            return res.status(409).json({ status: "error", message: "This image is still used by a food combo and cannot be removed." });
        }
        await destroyFoodImage(publicId);
        return res.json({ status: "success", message: "Unused combo image removed." });
    } catch (error) {
        if (error.code === "CLOUDINARY_NOT_CONFIGURED") {
            return res.status(503).json({ status: "error", message: "Cloudinary is not configured on the server." });
        }
        console.error("Unused combo image cleanup error:", error.code || error.http_code || error.name || "CloudinaryError");
        return res.status(502).json({ status: "error", message: "Cloudinary could not remove the unused combo image." });
    }
});

module.exports = router;
