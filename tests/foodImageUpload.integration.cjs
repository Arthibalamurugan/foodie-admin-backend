const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const pool = require("../db");

const API_URL = process.env.TEST_CUSTOMER_API_URL || process.env.TEST_API_URL || "http://localhost:5000";
const ADMIN_API_URL = process.env.TEST_ADMIN_API_URL || "http://localhost:5001";
const userIds = [];
const foodIds = [];
const uploadedPublicIds = new Set();
const testPasswords = new Map();
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8WQAAAAASUVORK5CYII=", "base64");

async function request(path, { method = "GET", token, body, form, service } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const baseUrl = service === "admin" || path.startsWith("/api/admin/") ? ADMIN_API_URL : API_URL;
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: form || (body === undefined ? undefined : JSON.stringify(body)),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
}

function imageForm(bytes = tinyPng, type = "image/png", name = "food.png") {
    const form = new FormData();
    form.append("image", new Blob([bytes], { type }), name);
    return form;
}

async function createAccount(label) {
    const suffix = randomUUID();
    const account = {
        name: `Food image test ${label}`,
        email: `foodie-image-${label}-${suffix}@example.invalid`,
        password: `FoodImage-${suffix}-Password`,
    };
    const registered = await request("/api/auth/register", { method: "POST", body: account });
    assert.equal(registered.status, 201, "test account registers");
    const id = registered.body.user.id;
    userIds.push(id);
    testPasswords.set(account.email, account.password);
    const loggedIn = await request("/api/auth/login", { method: "POST", body: { email: account.email, password: account.password } });
    assert.equal(loggedIn.status, 200, "test account signs in");
    return { id, email: account.email, token: loggedIn.body.token };
}

async function upload(token, form = imageForm()) {
    const result = await request("/api/admin/food-images", { method: "POST", token, form });
    if (result.status === 201) uploadedPublicIds.add(result.body.image.public_id);
    return result;
}

async function cleanup(adminToken) {
    for (const foodId of foodIds) {
        try { await request(`/api/admin/foods/${foodId}`, { method: "DELETE", token: adminToken }); } catch { /* Continue cleaning other fixtures. */ }
    }
    for (const publicId of uploadedPublicIds) {
        try { await request("/api/admin/food-images", { method: "DELETE", token: adminToken, body: { public_id: publicId } }); } catch { /* Best-effort cleanup for test assets. */ }
    }
    if (userIds.length) await pool.query("DELETE FROM users WHERE id IN (?)", [userIds]);
}

(async () => {
    let adminToken;
    try {
        const unauthenticated = await upload(null);
        assert.equal(unauthenticated.status, 401, "upload requires authentication");
        const customer = await createAccount("customer");
        const admin = await createAccount("admin");
        await pool.query("UPDATE users SET role = 'admin' WHERE id = ?", [admin.id]);
        // Tokens include the role at login time; re-login after the database role change.
        const adminPassword = testPasswords.get(admin.email);
        const adminLogin = await request("/api/auth/login", { method: "POST", body: { email: admin.email, password: adminPassword }, service: "admin" });
        assert.equal(adminLogin.status, 200, "admin can sign in after promotion");
        adminToken = adminLogin.body.token;

        const nonAdminUpload = await upload(customer.token);
        assert.equal(nonAdminUpload.status, 403, "normal users cannot upload food images");
        const invalidMime = await upload(adminToken, imageForm(Buffer.from("GIF89a"), "image/gif", "food.gif"));
        assert.equal(invalidMime.status, 415, "unsupported file types are rejected");
        const invalidSignature = await upload(adminToken, imageForm(Buffer.from("not an image"), "image/png"));
        assert.equal(invalidSignature.status, 415, "spoofed image MIME types are rejected");
        const oversized = await upload(adminToken, imageForm(Buffer.alloc(MAX_IMAGE_BYTES + 1), "image/png"));
        assert.equal(oversized.status, 413, "images over 5 MB are rejected");

        const urlFood = await request("/api/admin/foods", { method: "POST", token: adminToken, body: { name: `URL image test ${randomUUID()}`, category: "Integration", price: 12, image: "https://images.example.invalid/legacy.jpg" } });
        assert.equal(urlFood.status, 201, "legacy URL-based food images remain supported");
        const urlFoodId = urlFood.body.food.id;
        foodIds.push(urlFoodId);
        assert.equal(urlFood.body.food.image, "https://images.example.invalid/legacy.jpg", "URL image is persisted by admin food CRUD");
        assert.equal((await request(`/api/foods/${urlFoodId}`)).body.data.image, "https://images.example.invalid/legacy.jpg", "public food API serves the legacy URL");
        const updatedUrlFood = await request(`/api/admin/foods/${urlFoodId}`, { method: "PUT", token: adminToken, body: { image: "https://images.example.invalid/replacement.jpg" } });
        assert.equal(updatedUrlFood.body.food.image, "https://images.example.invalid/replacement.jpg", "URL-based image replacement remains supported");
        assert.equal(updatedUrlFood.body.food.cloudinary_public_id, null, "external URL edits clear stale Cloudinary asset references");

        const configured = Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
        const validUpload = await upload(adminToken);
        if (!configured) {
            assert.equal(validUpload.status, 503, "valid upload reports missing server Cloudinary configuration");
            console.log("Food image upload checks passed: authorization, MIME/signature/size validation, URL persistence/replacement, and missing-configuration handling. Cloudinary upload/replacement/deletion skipped because credentials are not configured.");
            return;
        }

        assert.equal(validUpload.status, 201, "admin uploads a valid image to Cloudinary");
        const firstImage = validUpload.body.image;
        assert.equal(new URL(firstImage.url).hostname, "res.cloudinary.com", "Cloudinary returns a secure image URL");
        const baseFood = { name: `Food image test ${randomUUID()}`, category: "Integration", price: 12, image: firstImage.url, cloudinary_public_id: firstImage.public_id };
        const created = await request("/api/admin/foods", { method: "POST", token: adminToken, body: baseFood });
        assert.equal(created.status, 201, "uploaded image can be saved on a food item");
        const foodId = created.body.food.id;
        foodIds.push(foodId);
        assert.equal(created.body.food.image, firstImage.url, "image URL is persisted");
        assert.equal(created.body.food.cloudinary_public_id, firstImage.public_id, "Cloudinary public ID is persisted");
        const publicFood = await request(`/api/foods/${foodId}`);
        assert.equal(publicFood.body.data.image, firstImage.url, "customer food API serves the uploaded image URL");
        assert.equal(Object.hasOwn(publicFood.body.data, "cloudinary_public_id"), false, "public food API does not expose asset management metadata");
        assert.equal((await request("/api/admin/food-images", { method: "DELETE", token: adminToken, body: { public_id: firstImage.public_id } })).status, 409, "referenced assets cannot be removed directly");

        const secondUpload = await upload(adminToken);
        assert.equal(secondUpload.status, 201, "admin uploads a replacement image");
        const replacement = await request(`/api/admin/foods/${foodId}`, { method: "PUT", token: adminToken, body: { image: secondUpload.body.image.url, cloudinary_public_id: secondUpload.body.image.public_id } });
        assert.equal(replacement.status, 200, "food image can be replaced");
        assert.equal(replacement.body.food.image, secondUpload.body.image.url, "replacement URL is persisted");
        assert.equal((await request(`/api/admin/foods/${foodId}`, { method: "DELETE", token: adminToken })).status, 200, "food item and its unshared image can be deleted");
        foodIds.splice(foodIds.indexOf(foodId), 1);

        console.log("Food image upload checks passed: Cloudinary upload, persistence, replacement, deletion, and URL compatibility.");
    } catch (error) {
        console.error("Food image upload checks failed:", error);
        process.exitCode = 1;
    } finally {
        try { if (adminToken) await cleanup(adminToken); } catch (error) { console.error("Food image test cleanup failed:", error.message); process.exitCode = 1; }
        await pool.end();
    }
})();

