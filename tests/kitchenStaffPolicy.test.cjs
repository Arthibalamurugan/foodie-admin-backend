const test = require("node:test");
const assert = require("node:assert/strict");
const {
    KITCHEN_PERMISSIONS,
    detectPermissionPreset,
    isValidStaffEmail,
    permissionMapForPreset,
    KITCHEN_REJECTION_REASONS,
    validateKitchenPassword,
    validateKitchenRejection,
    validatePreparationEstimate,
    validatePermissionSelection,
} = require("../services/kitchenStaffPolicy");

test("Kitchen Staff passwords meet strength and length requirements", () => {
    assert.equal(validateKitchenPassword("KitchenStaff1!"), true);
    assert.equal(validateKitchenPassword("short1!A"), false);
    assert.equal(validateKitchenPassword("alllowercase1!"), false);
    assert.equal(validateKitchenPassword("ALLUPPERCASE1!"), false);
    assert.equal(validateKitchenPassword("NoDigitsHere!!"), false);
    assert.equal(validateKitchenPassword("NoSymbolHere123"), false);
    assert.equal(validateKitchenPassword(`Aa1!${"x".repeat(125)}`), false);
});

test("Kitchen Staff email validation accepts valid addresses and rejects malformed input", () => {
    assert.equal(isValidStaffEmail("kitchen@example.com"), true);
    assert.equal(isValidStaffEmail("missing-at.example.com"), false);
    assert.equal(isValidStaffEmail("kitchen@localhost"), false);
    assert.equal(isValidStaffEmail(`a${"x".repeat(250)}@example.com`), false);
});

test("operator and supervisor presets are explicit and custom permissions retain false values", () => {
    const operator = permissionMapForPreset("operator");
    const supervisor = permissionMapForPreset("supervisor");
    assert.equal(Object.keys(operator).length, KITCHEN_PERMISSIONS.length);
    assert.equal(operator["orders.incoming.confirm"], true);
    assert.equal(operator["orders.incoming.reject"], false);
    assert.equal(supervisor["orders.incoming.reject"], true);
    assert.equal(supervisor["orders.history.view"], true);
    assert.equal(supervisor["orders.completed.details.view"], false);
    assert.equal(detectPermissionPreset(operator), "operator");
    assert.equal(detectPermissionPreset(supervisor), "supervisor");

    const selection = validatePermissionSelection("custom", { "orders.incoming.view": true });
    assert.equal(selection.ok, true);
    assert.equal(selection.permissions["orders.incoming.view"], true);
    assert.equal(selection.permissions["orders.history.view"], false);
});

test("custom permission validation rejects unknown keys, non-booleans, and invalid presets", () => {
    assert.equal(validatePermissionSelection("custom", { "orders.unknown": true }).ok, false);
    assert.equal(validatePermissionSelection("custom", { "orders.incoming.view": 1 }).ok, false);
    assert.equal(validatePermissionSelection("custom", []).ok, false);
    assert.equal(validatePermissionSelection("admin", {}).ok, false);
});

test("predefined kitchen rejection reasons are accepted and Other requires a written explanation", () => {
    for (const reason of KITCHEN_REJECTION_REASONS.filter((item) => item !== "Other")) {
        assert.deepEqual(validateKitchenRejection(reason), { ok: true, choice: reason, explanation: null, reason });
    }
    assert.equal(validateKitchenRejection("Other").ok, false);
    assert.equal(validateKitchenRejection("Other", "  ").ok, false);
    assert.equal(validateKitchenRejection("Other", "No stock").reason, "Other: No stock");
    assert.equal(validateKitchenRejection("Other", "x".repeat(481)).ok, false);
    assert.equal(validateKitchenRejection("Made up reason").ok, false);
});

test("preparation estimates accept preset and custom whole minutes within the backend range", () => {
    for (const minutes of [10, 15, 20, 30, 45, 1440]) assert.deepEqual(validatePreparationEstimate(minutes), { ok: true, minutes });
    assert.equal(validatePreparationEstimate("25").minutes, 25);
    for (const invalid of [0, -1, 1.5, 1441, "", null, "15.5", true, {}]) assert.equal(validatePreparationEstimate(invalid).ok, false);
});
