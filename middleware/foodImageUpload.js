const multer = require("multer");

const MAX_FOOD_IMAGE_BYTES = 5 * 1024 * 1024;
const allowedMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FOOD_IMAGE_BYTES, files: 1, fields: 0 },
    fileFilter(_req, file, callback) {
        if (!allowedMimeTypes.has(file.mimetype)) {
            const error = new Error("Choose a JPEG, PNG, or WebP image.");
            error.status = 415;
            return callback(error);
        }
        return callback(null, true);
    },
});

function hasValidImageSignature(file) {
    const buffer = file?.buffer;
    if (!buffer || !file.mimetype) return false;
    if (file.mimetype === "image/jpeg") return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    if (file.mimetype === "image/png") return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (file.mimetype === "image/webp") return buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
    return false;
}

function receiveFoodImage(req, res, next) {
    upload.single("image")(req, res, (error) => {
        if (!error) {
            if (!req.file) return res.status(400).json({ status: "error", message: "Select an image to upload." });
            if (!hasValidImageSignature(req.file)) return res.status(415).json({ status: "error", message: "The selected file is not a valid JPEG, PNG, or WebP image." });
            return next();
        }
        if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
            return res.status(413).json({ status: "error", message: "Images must be 5 MB or smaller." });
        }
        if (error instanceof multer.MulterError) {
            return res.status(400).json({ status: "error", message: "Upload one image using the image field." });
        }
        return res.status(error.status || 400).json({ status: "error", message: error.message || "Could not read the selected image." });
    });
}

module.exports = { receiveFoodImage, MAX_FOOD_IMAGE_BYTES, hasValidImageSignature };
