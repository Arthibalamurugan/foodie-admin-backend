const MAX_HERO_SLIDES = 5;
const MAX_HERO_ALT_LENGTH = 150;
const CLOUDINARY_PUBLIC_ID = /^foodie\/homepage\/[A-Za-z0-9_-]{1,80}$/;

function plainTextAlt(value) {
  return typeof value === "string" && value.length <= MAX_HERO_ALT_LENGTH && !/[<>\u0000-\u001f\u007f]/.test(value);
}

function hasNoPublicId(slide) {
  return slide.public_id === undefined || slide.public_id === null || slide.public_id === "";
}

function cloudinaryUrlFailure(url, publicId, cloudName, slideNumber) {
  if (typeof publicId !== "string" || !CLOUDINARY_PUBLIC_ID.test(publicId)) return `Hero slide ${slideNumber} needs a valid Cloudinary public ID.`;
  if (typeof url !== "string") return `Hero slide ${slideNumber} needs a valid HTTPS Cloudinary image URL.`;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return `Hero slide ${slideNumber} image URL must use HTTPS.`;
    if (parsed.hostname !== "res.cloudinary.com" || parsed.port || parsed.username || parsed.password) return `Hero slide ${slideNumber} image URL must use this site's Cloudinary account.`;
    if (typeof cloudName !== "string" || !cloudName.trim()) return "Hero image validation is not configured with a Cloudinary account.";
    const prefix = `/${cloudName}/image/upload/`;
    if (!parsed.pathname.startsWith(prefix)) return `Hero slide ${slideNumber} image URL must use this site's Cloudinary account.`;
    const assetPath = parsed.pathname.slice(prefix.length);
    const matchesPublicId = ["jpg", "jpeg", "png", "webp"].some((extension) => {
      const suffix = `${publicId}.${extension}`;
      return assetPath === suffix || assetPath.endsWith(`/${suffix}`);
    });
    return matchesPublicId ? null : `Hero slide ${slideNumber} URL does not match its Cloudinary public ID.`;
  } catch {
    return `Hero slide ${slideNumber} needs a valid HTTPS Cloudinary image URL.`;
  }
}

function cloudinaryUrlMatchesPublicId(url, publicId, cloudName) {
  return cloudinaryUrlFailure(url, publicId, cloudName, 1) === null;
}

function parseContentJson(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try { return JSON.parse(value); } catch { return {}; }
}

function validateHeroSlides({ slides, imageUrl, existingImageUrl = null, existingContentJson = null, cloudName }) {
  if (!Array.isArray(slides)) return { error: "Hero slides must be an array." };
  if (slides.length > MAX_HERO_SLIDES) return { error: `Hero pages can have no more than ${MAX_HERO_SLIDES} slides.` };
  if ((slides[0]?.url || null) !== (imageUrl || null)) return { error: "The banner image must match the first Hero slide." };

  const previousJson = parseContentJson(existingContentJson);
  const legacyUrls = new Set();
  if (typeof existingImageUrl === "string" && existingImageUrl) legacyUrls.add(existingImageUrl);
  if (Array.isArray(previousJson.slides)) {
    for (const previousSlide of previousJson.slides) {
      if (previousSlide && typeof previousSlide.url === "string" && previousSlide.url && hasNoPublicId(previousSlide)) legacyUrls.add(previousSlide.url);
    }
  }
  const urls = new Set();
  for (let index = 0; index < slides.length; index += 1) {
    const slide = slides[index];
    if (!slide || typeof slide !== "object" || Array.isArray(slide)) return { error: `Hero slide ${index + 1} is invalid.` };
    if (typeof slide.url !== "string" || !slide.url.trim()) return { error: `Hero slide ${index + 1} needs an image URL.` };
    if (urls.has(slide.url)) return { error: "Hero slides cannot contain duplicate image URLs." };
    urls.add(slide.url);
    if (!plainTextAlt(slide.alt)) return { error: `Hero slide ${index + 1} alt text must be plain text and no more than ${MAX_HERO_ALT_LENGTH} characters.` };

    if (hasNoPublicId(slide) && legacyUrls.has(slide.url)) continue;
    const cloudinaryError = cloudinaryUrlFailure(slide.url, slide.public_id, cloudName, index + 1);
    if (cloudinaryError) return { error: cloudinaryError };
  }
  return { slides };
}

module.exports = { MAX_HERO_SLIDES, MAX_HERO_ALT_LENGTH, cloudinaryUrlMatchesPublicId, validateHeroSlides };
