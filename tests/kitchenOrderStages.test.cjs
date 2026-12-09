const test = require("node:test");
const assert = require("node:assert/strict");
const { KITCHEN_ORDER_STAGES } = require("../services/kitchenOrderStages");
const { resolveCompletedOrderDateFilter } = require("../services/completedOrderDateFilter");

test("incoming and preparing retain their current order statuses", () => {
    assert.deepEqual(KITCHEN_ORDER_STAGES.incoming, ["Pending"]);
    assert.deepEqual(KITCHEN_ORDER_STAGES.preparing, ["Confirmed", "Preparing"]);
});

test("ready contains only orders still waiting for handover or pickup", () => {
    assert.deepEqual(KITCHEN_ORDER_STAGES.ready, ["Ready"]);
    assert.equal(KITCHEN_ORDER_STAGES.ready.includes("Out for Delivery"), false);
    assert.equal(KITCHEN_ORDER_STAGES.ready.includes("Picked Up"), false);
});

test("Kitchen Completed starts at rider handover and retains later delivery and pickup history", () => {
    assert.deepEqual(KITCHEN_ORDER_STAGES.completed, ["Out for Delivery", "Delivered", "Picked Up", "Completed"]);
    assert.equal(KITCHEN_ORDER_STAGES.completed.includes("Ready"), false);
    assert.equal(KITCHEN_ORDER_STAGES.completed.includes("Rejected"), false);
});

test("completed order date filter accepts valid date ranges", () => {
    assert.deepEqual(resolveCompletedOrderDateFilter("completed", "2026-12-03", "2026-12-03"), {
        valid: true, from: "2026-12-03", to: "2026-12-03",
    });
    assert.deepEqual(resolveCompletedOrderDateFilter("completed", "2026-11-30", "2026-12-03"), {
        valid: true, from: "2026-11-30", to: "2026-12-03",
    });
});

test("completed order date filter rejects invalid dates, reversed ranges, and other stages", () => {
    assert.equal(resolveCompletedOrderDateFilter("completed", "2026-02-30", "2026-02-30").valid, false);
    assert.equal(resolveCompletedOrderDateFilter("completed", "2026-12-04", "2026-12-03").valid, false);
    assert.equal(resolveCompletedOrderDateFilter("ready", "2026-12-03", "2026-12-03").valid, false);
    assert.equal(resolveCompletedOrderDateFilter("completed", "2026-12-03", undefined).valid, false);
});
