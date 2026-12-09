const ORDER_STATUS_FILTERS = Object.freeze({
    all: null,
    Pending: ["Pending"],
    Confirmed: ["Confirmed"],
    in_progress: ["Preparing", "Ready", "Out for Delivery"],
    completed: ["Delivered", "Picked Up", "Completed"],
    cancelled: ["Cancelled", "Rejected"],
    // Preserve the previous endpoint behavior for API clients using a single status.
    Preparing: ["Preparing"],
    Ready: ["Ready"],
    "Out for Delivery": ["Out for Delivery"],
    Delivered: ["Delivered"],
    "Picked Up": ["Picked Up"],
    Completed: ["Completed"],
    Cancelled: ["Cancelled"],
    Rejected: ["Rejected"],
});

function resolveOrderStatusFilter(filter) {
    if (filter === "" || filter === undefined || filter === "all") {
        return { valid: true, statuses: null };
    }

    // Keep accepting individual database statuses for existing API callers.
    if (Object.hasOwn(ORDER_STATUS_FILTERS, filter)) {
        return { valid: true, statuses: ORDER_STATUS_FILTERS[filter] };
    }

    return { valid: false, statuses: null };
}

module.exports = { ORDER_STATUS_FILTERS, resolveOrderStatusFilter };
