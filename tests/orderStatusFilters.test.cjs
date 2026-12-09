const test = require("node:test");
const assert = require("node:assert/strict");
const { ORDER_STATUS_FILTERS, resolveOrderStatusFilter } = require("../services/orderStatusFilters");

test("Admin order filter groups map to the existing database statuses", () => {
    assert.deepEqual(ORDER_STATUS_FILTERS.all, null);
    assert.deepEqual(ORDER_STATUS_FILTERS.Pending, ["Pending"]);
    assert.deepEqual(ORDER_STATUS_FILTERS.Confirmed, ["Confirmed"]);
    assert.deepEqual(ORDER_STATUS_FILTERS.in_progress, ["Preparing", "Ready", "Out for Delivery"]);
    assert.deepEqual(ORDER_STATUS_FILTERS.completed, ["Delivered", "Picked Up", "Completed"]);
    assert.deepEqual(ORDER_STATUS_FILTERS.cancelled, ["Cancelled", "Rejected"]);
});

test("status filter resolver handles all, legacy individual statuses, and invalid filters", () => {
    assert.deepEqual(resolveOrderStatusFilter("all"), { valid: true, statuses: null });
    assert.deepEqual(resolveOrderStatusFilter(""), { valid: true, statuses: null });
    assert.deepEqual(resolveOrderStatusFilter("in_progress"), {
        valid: true,
        statuses: ["Preparing", "Ready", "Out for Delivery"],
    });
    assert.deepEqual(resolveOrderStatusFilter("Completed"), { valid: true, statuses: ["Completed"] });
    assert.deepEqual(resolveOrderStatusFilter("Not a status"), { valid: false, statuses: null });
});
