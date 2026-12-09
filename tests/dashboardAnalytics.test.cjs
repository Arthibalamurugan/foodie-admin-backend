const test = require("node:test");
const assert = require("node:assert/strict");
const {
    averageOrderValue,
    percentageChange,
    resolveDashboardPeriod,
    shiftDate,
} = require("../services/dashboardAnalytics");

test("dashboard periods use inclusive date ranges and equal-length previous comparisons", () => {
    assert.deepEqual(resolveDashboardPeriod("today", "2026-12-01"), {
        current: { start: "2026-12-01", end: "2026-12-02" },
        previous: { start: "2026-11-30", end: "2026-12-01" },
    });
    assert.deepEqual(resolveDashboardPeriod("yesterday", "2026-12-01"), {
        current: { start: "2026-11-30", end: "2026-12-01" },
        previous: { start: "2026-11-29", end: "2026-11-30" },
    });
    assert.deepEqual(resolveDashboardPeriod("last7", "2026-12-01"), {
        current: { start: "2026-11-25", end: "2026-12-02" },
        previous: { start: "2026-11-18", end: "2026-11-25" },
    });
    assert.deepEqual(resolveDashboardPeriod("last30", "2026-12-01"), {
        current: { start: "2026-11-02", end: "2026-12-02" },
        previous: { start: "2026-10-03", end: "2026-11-02" },
    });
});

test("dashboard period helpers handle date boundaries and invalid inputs", () => {
    assert.equal(shiftDate("2026-03-01", -1), "2026-02-28");
    assert.throws(() => shiftDate("2026-02-30", 1), /valid YYYY-MM-DD/);
    assert.throws(() => resolveDashboardPeriod("all", "2026-12-01"), /Choose today/);
});

test("percentage comparisons are omitted without a positive previous-period baseline", () => {
    assert.equal(percentageChange(120, 100), 20);
    assert.equal(percentageChange(50, 100), -50);
    assert.equal(percentageChange(0, 0), null);
    assert.equal(percentageChange(100, 0), null);
});

test("average order value is rounded to cents and is zero without eligible orders", () => {
    assert.equal(averageOrderValue(100, 3), 33.33);
    assert.equal(averageOrderValue(100, 0), 0);
});
