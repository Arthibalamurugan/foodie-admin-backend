const KITCHEN_ORDER_STAGES = Object.freeze({
    incoming: Object.freeze(["Pending"]),
    preparing: Object.freeze(["Confirmed", "Preparing"]),
    ready: Object.freeze(["Ready"]),
    // Kitchen work is complete once the order leaves the kitchen. Keep it in
    // this history column after customer delivery/pickup has advanced status.
    completed: Object.freeze(["Out for Delivery", "Delivered", "Picked Up", "Completed"]),
});

module.exports = { KITCHEN_ORDER_STAGES };
