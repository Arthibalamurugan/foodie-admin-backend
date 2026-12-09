const cloudinary = require("cloudinary").v2;

function isCloudinaryConfigured() {
    return Boolean(
        process.env.CLOUDINARY_CLOUD_NAME &&
        process.env.CLOUDINARY_API_KEY &&
        process.env.CLOUDINARY_API_SECRET
    );
}

function configureCloudinary() {
    if (!isCloudinaryConfigured()) {
        const error = new Error("Cloudinary is not configured on the server.");
        error.code = "CLOUDINARY_NOT_CONFIGURED";
        throw error;
    }
    cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET,
        secure: true,
    });
    return cloudinary;
}

function uploadImage(buffer, folder) {
    const client = configureCloudinary();
    return new Promise((resolve, reject) => {
        const stream = client.uploader.upload_stream({
            folder,
            public_id: require("node:crypto").randomUUID(),
            resource_type: "image",
            allowed_formats: ["jpg", "png", "webp"],
            transformation: [
                { width: 1800, height: 1800, crop: "limit" },
                { quality: "auto", fetch_format: "auto" },
            ],
        }, (error, result) => error ? reject(error) : resolve(result));
        stream.end(buffer);
    });
}

function uploadFoodImage(buffer) {
    return uploadImage(buffer, "foodie/foods");
}

function uploadHomepageImage(buffer) {
    return uploadImage(buffer, "foodie/homepage");
}

function uploadComboImage(buffer) {
    return uploadImage(buffer, "foodie/combos");
}

async function destroyFoodImage(publicId) {
    const client = configureCloudinary();
    const result = await client.uploader.destroy(publicId, { resource_type: "image", invalidate: true });
    if (result.result === "ok" || result.result === "not found") return true;
    throw new Error(`Cloudinary image deletion returned ${result.result || "an unknown result"}.`);
}

module.exports = { isCloudinaryConfigured, uploadFoodImage, uploadHomepageImage, uploadComboImage, destroyFoodImage };
