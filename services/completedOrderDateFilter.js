function isValidDateOnly(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function resolveCompletedOrderDateFilter(stage, from, to) {
    if (from === undefined && to === undefined) return { valid: true, from: null, to: null };
    if (stage !== "completed" || !isValidDateOnly(from) || !isValidDateOnly(to) || from > to) {
        return { valid: false, from: null, to: null };
    }
    return { valid: true, from, to };
}

module.exports = { isValidDateOnly, resolveCompletedOrderDateFilter };
