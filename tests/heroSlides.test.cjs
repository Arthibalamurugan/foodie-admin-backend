const test = require("node:test");
const assert = require("node:assert/strict");
const { cloudinaryUrlMatchesPublicId, validateHeroSlides } = require("../services/heroSlides");

const cloudName = "foodie-test-account";
const publicId = "foodie/homepage/slide_01";
const url = `https://res.cloudinary.com/${cloudName}/image/upload/c_limit,h_1800,w_1800,q_auto,f_auto/v123456/${publicId}.jpg`;
const validSlide = { url, public_id: publicId, alt: "Food on a plate" };

function validate(slides, overrides = {}) {
  return validateHeroSlides({ slides, imageUrl: slides[0]?.url || null, cloudName, ...overrides });
}

test("accepts secure URLs for this Cloudinary account when public IDs match", () => {
  assert.equal(cloudinaryUrlMatchesPublicId(url, publicId, cloudName), true);
  assert.deepEqual(validate([validSlide]).slides, [validSlide]);
});

test("rejects HTTP, other accounts, mismatched IDs, and non-homepage assets with specific messages", () => {
  assert.equal(cloudinaryUrlMatchesPublicId(url.replace("https:", "http:"), publicId, cloudName), false);
  assert.equal(cloudinaryUrlMatchesPublicId(url.replace(cloudName, "another-account"), publicId, cloudName), false);
  assert.equal(cloudinaryUrlMatchesPublicId(url, "foodie/homepage/other", cloudName), false);
  assert.equal(cloudinaryUrlMatchesPublicId(url, "foodie/foods/slide_01", cloudName), false);
  assert.equal(validate([{ ...validSlide, url: url.replace("https:", "http:") }]).error, "Hero slide 1 image URL must use HTTPS.");
  assert.equal(validate([{ ...validSlide, url: url.replace(cloudName, "another-account") }]).error, "Hero slide 1 image URL must use this site's Cloudinary account.");
  assert.equal(validate([{ ...validSlide, public_id: "foodie/homepage/other" }]).error, "Hero slide 1 URL does not match its Cloudinary public ID.");
  assert.equal(validate([{ ...validSlide, public_id: "foodie/foods/slide_01" }]).error, "Hero slide 1 needs a valid Cloudinary public ID.");
});

test("returns specific errors for malformed slide arrays, entries, URLs, and account configuration", () => {
  assert.equal(validateHeroSlides({ slides: "[]", imageUrl: null }).error, "Hero slides must be an array.");
  assert.equal(validate([null]).error, "Hero slide 1 is invalid.");
  assert.equal(validate([{ ...validSlide, url: " " }]).error, "Hero slide 1 needs an image URL.");
  assert.equal(validate([{ ...validSlide, public_id: undefined }]).error, "Hero slide 1 needs a valid Cloudinary public ID.");
  assert.equal(validate([validSlide], { cloudName: "" }).error, "Hero image validation is not configured with a Cloudinary account.");
});

test("limits arrays to five and rejects duplicate URLs", () => {
  const five = Array.from({ length: 5 }, (_, index) => ({ ...validSlide, url: `https://res.cloudinary.com/${cloudName}/image/upload/v1/foodie/homepage/slide_${index}.jpg`, public_id: `foodie/homepage/slide_${index}` }));
  assert.equal(validate(five).slides.length, 5);
  assert.match(validate([...five, validSlide]).error, /no more than 5/);
  assert.match(validate([validSlide, validSlide]).error, /duplicate/);
});

test("requires plain alt text no longer than 150 characters", () => {
  assert.equal(validate([{ ...validSlide, alt: "" }]).error, undefined);
  assert.match(validate([{ ...validSlide, alt: "x".repeat(151) }]).error, /150 characters/);
  assert.match(validate([{ ...validSlide, alt: "<b>Food</b>" }]).error, /plain text/);
});

test("accepts the exact stored legacy image without a public ID in any position", () => {
  const legacyUrl = "https://images.example.test/legacy-hero.jpg";
  const legacy = { url: legacyUrl, alt: "Legacy banner" };
  const existingContentJson = { highlight: "Fresh", button_text: "Order" };
  assert.equal(validate([legacy], { imageUrl: legacyUrl, existingImageUrl: legacyUrl, existingContentJson }).error, undefined);
  assert.equal(validate([validSlide, legacy], { imageUrl: validSlide.url, existingImageUrl: legacyUrl, existingContentJson }).error, undefined);
  const persistedSlides = { slides: [validSlide, legacy] };
  assert.equal(validate([legacy], { imageUrl: legacyUrl, existingImageUrl: legacyUrl, existingContentJson: { slides: [legacy] } }).error, undefined);
  assert.equal(validate([validSlide, legacy], { imageUrl: validSlide.url, existingImageUrl: validSlide.url, existingContentJson: persistedSlides }).error, undefined);
  assert.equal(validate([{ ...legacy, url: `${legacyUrl}?v=2` }], { imageUrl: `${legacyUrl}?v=2`, existingImageUrl: legacyUrl, existingContentJson }).error, "Hero slide 1 needs a valid Cloudinary public ID.");
});

test("requires image_url to match slide one, or be null for an empty array", () => {
  assert.equal(validate([validSlide], { imageUrl: "https://example.test/other.jpg" }).error, "The banner image must match the first Hero slide.");
  assert.equal(validate([], { imageUrl: null }).error, undefined);
  assert.match(validate([], { imageUrl: "https://example.test/old.jpg" }).error, /first Hero slide/);
});
