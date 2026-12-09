const test = require("node:test");
const assert = require("node:assert/strict");
const { validateHomepageContentPatch, validateHeroWrite } = require("../services/homepageContentValidation");

const legacyUrl = "https://images.example.test/legacy-hero.jpg";
const legacySlide = { url: legacyUrl, public_id: null, alt: "Hero" };

test("PATCH field validation reports every route-level 400 condition", () => {
  assert.equal(validateHomepageContentPatch({ ignored: true }).error, "No supported content updates were provided.");
  assert.equal(validateHomepageContentPatch({ content_key: "x" }).error, "Content key is invalid.");
  assert.equal(validateHomepageContentPatch({ title: " " }).error, "Content title is invalid.");
  assert.equal(validateHomepageContentPatch({ is_active: "true" }).error, "Published status must be boolean.");
});

test("null optional fields and ignored extra keys do not invalidate supported PATCH fields", () => {
  const result = validateHomepageContentPatch({ title: "Hero", subtitle: null, image_url: null, target_url: null, is_active: true, extra: "ignored" });
  assert.equal(result.error, undefined);
  assert.equal(result.updates.title, "Hero");
  assert.equal(result.updates.subtitle, null);
  assert.equal(Object.hasOwn(result.updates, "extra"), false);
});

test("reproduces the saved legacy-slide request shape and accepts it on repeat saves", () => {
  const existing = { image_url: legacyUrl, content_json: { highlight: "Fresh", button_text: "Order", slides: [legacySlide] } };
  const body = {
    content_key: "hero", title: "Welcome", subtitle: null, image_url: legacyUrl,
    target_url: "#menu", content_json: { highlight: "Fresh", button_text: "Order", slides: [legacySlide] },
    display_order: 0, is_active: true,
  };
  assert.equal(validateHeroWrite(body, existing, "foodie-test-account").error, undefined);
});

test("requires slides when existing slide content is being updated", () => {
  const existing = { image_url: legacyUrl, content_json: { slides: [legacySlide] } };
  assert.equal(validateHeroWrite({ image_url: legacyUrl }, existing, "foodie-test-account").error, "Hero slides must be included when saving Hero content.");
  assert.equal(validateHeroWrite({ content_json: { highlight: "New" } }, existing, "foodie-test-account").error, "Hero slides must be included when saving Hero content.");
});

test("requires changed Hero images to be uploaded and included in slides", () => {
  const existing = { image_url: legacyUrl, content_json: { highlight: "Fresh" } };
  assert.equal(validateHeroWrite({ image_url: "https://images.example.test/new.jpg" }, existing, "foodie-test-account").error, "New Hero images must be uploaded and included as slides.");
});

test("validates the slides value as an array when PATCH content_json includes it", () => {
  const existing = { image_url: legacyUrl, content_json: {} };
  assert.equal(validateHeroWrite({ image_url: null, content_json: { slides: "[]" } }, existing, "foodie-test-account").error, "Hero slides must be an array.");
});
