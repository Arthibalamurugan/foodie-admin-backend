const { validateHeroSlides } = require("./heroSlides");

const PATCH_FIELDS = new Set([
  "content_key", "title", "subtitle", "image_url", "target_url",
  "display_order", "is_active", "starts_at", "ends_at", "content_json",
]);

function text(value, min, max) {
  return typeof value === "string" && value.trim().length >= min && value.trim().length <= max;
}

function validateHomepageContentPatch(body) {
  const updates = Object.fromEntries(Object.entries(body || {}).filter(([key]) => PATCH_FIELDS.has(key)));
  if (!Object.keys(updates).length) return { error: "No supported content updates were provided." };
  if (updates.content_key !== undefined && !text(updates.content_key, 2, 80)) return { error: "Content key is invalid." };
  if (updates.title !== undefined && !text(updates.title, 1, 160)) return { error: "Content title is invalid." };
  if (updates.is_active !== undefined && typeof updates.is_active !== "boolean") return { error: "Published status must be boolean." };
  return { updates };
}

function parseContentJson(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try { return JSON.parse(value); } catch { return {}; }
}

function validateHeroWrite(body, existing, cloudName) {
  const contentJson = body.content_json && typeof body.content_json === "object" && !Array.isArray(body.content_json) ? body.content_json : {};
  const previousJson = parseContentJson(existing?.content_json);
  const slidesProvided = Object.hasOwn(contentJson, "slides");
  const hadSlides = Array.isArray(previousJson.slides);
  if (slidesProvided) {
    return validateHeroSlides({
      slides: contentJson.slides,
      imageUrl: body.image_url,
      existingImageUrl: existing?.image_url || null,
      existingContentJson: existing?.content_json || null,
      cloudName,
    });
  }
  if (hadSlides && (Object.hasOwn(body, "content_json") || Object.hasOwn(body, "image_url"))) {
    return { error: "Hero slides must be included when saving Hero content." };
  }
  if (body.image_url && body.image_url !== existing?.image_url) {
    return { error: "New Hero images must be uploaded and included as slides." };
  }
  return { slides: null };
}

module.exports = { validateHomepageContentPatch, validateHeroWrite };
