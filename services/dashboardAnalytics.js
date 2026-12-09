const PERIOD_DAYS = Object.freeze({
    today: 1,
    yesterday: 1,
    last7: 7,
    last30: 30,
});

function shiftDate(dateValue, days) {
    if (typeof dateValue !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
        throw new TypeError("A valid YYYY-MM-DD date is required.");
    }
    const [year, month, day] = dateValue.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        throw new TypeError("A valid YYYY-MM-DD date is required.");
    }
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

function resolveDashboardPeriod(period, today) {
    const days = PERIOD_DAYS[period];
    if (!days) throw new TypeError("Choose today, yesterday, last7, or last30.");
    const offset = period === "yesterday" ? -1 : 0;
    const end = shiftDate(today, offset + 1);
    const start = shiftDate(end, -days);
    const previousEnd = start;
    const previousStart = shiftDate(previousEnd, -days);
    return {
        current: { start, end },
        previous: { start: previousStart, end: previousEnd },
    };
}

function percentageChange(current, previous) {
    const currentValue = Number(current);
    const previousValue = Number(previous);
    if (!Number.isFinite(currentValue) || !Number.isFinite(previousValue) || previousValue <= 0) return null;
    return Math.round(((currentValue - previousValue) / previousValue) * 1000) / 10;
}

function averageOrderValue(revenue, orderCount) {
    const total = Number(revenue);
    const count = Number(orderCount);
    if (!Number.isFinite(total) || !Number.isFinite(count) || count <= 0) return 0;
    return Math.round((total / count + Number.EPSILON) * 100) / 100;
}

module.exports = {
    PERIOD_DAYS,
    averageOrderValue,
    percentageChange,
    resolveDashboardPeriod,
    shiftDate,
};
