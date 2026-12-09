const KITCHEN_PERMISSIONS = Object.freeze([
    { key: "kitchen.dashboard.access", name: "Access Kitchen Dashboard", description: "Open the kitchen operations dashboard.", category: "Dashboard Access", sort: 10 },
    { key: "orders.incoming.view", name: "View incoming orders", description: "See new orders awaiting kitchen action.", category: "Incoming Orders", sort: 20 },
    { key: "orders.details.view", name: "View order details", description: "See customer and item details for an order.", category: "Incoming Orders", sort: 30 },
    { key: "orders.incoming.confirm", name: "Confirm incoming orders", description: "Accept new orders for preparation.", category: "Incoming Orders", sort: 40 },
    { key: "orders.incoming.reject", name: "Reject incoming orders", description: "Reject an order that cannot be fulfilled.", category: "Incoming Orders", sort: 50 },
    { key: "orders.preparing.view", name: "View preparing orders", description: "See orders currently being prepared.", category: "Preparing Orders", sort: 60 },
    { key: "orders.preparation.update", name: "Update preparation status", description: "Update preparation progress.", category: "Preparing Orders", sort: 70 },
    { key: "orders.preparation_time.view", name: "View preparation time", description: "View the recorded preparation estimate.", category: "Preparing Orders", sort: 80 },
    { key: "orders.ready.mark", name: "Mark orders as ready", description: "Mark a prepared order ready for handover.", category: "Preparing Orders", sort: 90 },
    { key: "orders.ready.view", name: "View ready orders", description: "See orders ready for handover or pickup.", category: "Ready Orders", sort: 100 },
    { key: "orders.handover.view", name: "View handover details", description: "See delivery rider handover information.", category: "Ready Orders", sort: 110 },
    { key: "orders.handover.rider", name: "Hand over orders to riders", description: "Record an order handover to a delivery rider.", category: "Ready Orders", sort: 120 },
    { key: "orders.pickup.confirm", name: "Confirm customer pickup", description: "Confirm direct customer collection.", category: "Ready Orders", sort: 130 },
    { key: "orders.completed.view", name: "View completed orders", description: "See completed and delivered orders.", category: "Completed Orders", sort: 140 },
    { key: "orders.completed.details.view", name: "View completed order details", description: "Open details for completed orders.", category: "Completed Orders", sort: 150 },
    { key: "orders.history.view", name: "View order history", description: "Review historical kitchen orders.", category: "Completed Orders", sort: 160 },
    { key: "stock.update", name: "Update stock availability", description: "Mark menu items available or out of stock.", category: "Stock Availability", sort: 170 },
]);

const ADMIN_STAFF_MANAGEMENT_PERMISSION = Object.freeze({
    key: "kitchen_staff.manage",
    name: "Manage Kitchen Staff",
    description: "Manage Kitchen Staff accounts, permissions, and activity history.",
    category: "Staff Management",
    sort: 1000,
});

const KITCHEN_OPERATOR = Object.freeze([
    "kitchen.dashboard.access",
    "orders.incoming.view",
    "orders.details.view",
    "orders.incoming.confirm",
    "orders.preparing.view",
    "orders.preparation.update",
    "orders.ready.mark",
]);

const KITCHEN_SUPERVISOR = Object.freeze([
    ...KITCHEN_OPERATOR,
    "orders.incoming.reject",
    "orders.ready.view",
    "orders.handover.view",
    "orders.handover.rider",
    "orders.pickup.confirm",
    "orders.completed.view",
    "orders.history.view",
    "stock.update",
]);

const PRESETS = Object.freeze({ operator: KITCHEN_OPERATOR, supervisor: KITCHEN_SUPERVISOR });
const PASSWORD_REQUIREMENTS = "At least 12 characters, including uppercase, lowercase, number, and symbol.";
const KITCHEN_REJECTION_REASONS = Object.freeze([
    "Ingredients out of stock",
    "Grocery stock is limited",
    "Required food item unavailable",
    "Kitchen overloaded / Too many orders",
    "Equipment or cooking issue",
    "Restaurant temporarily unable to accept orders",
    "Other",
]);

function validateKitchenRejection(reason, explanation) {
    if (!KITCHEN_REJECTION_REASONS.includes(reason)) return { ok: false, message: "Choose a valid rejection reason." };
    if (reason === "Other") {
        if (typeof explanation !== "string" || explanation.trim().length < 3 || explanation.trim().length > 480) {
            return { ok: false, message: "An explanation between 3 and 480 characters is required for Other." };
        }
        const cleanExplanation = explanation.trim();
        return { ok: true, choice: reason, explanation: cleanExplanation, reason: `Other: ${cleanExplanation}` };
    }
    return { ok: true, choice: reason, explanation: null, reason };
}

function validatePreparationEstimate(value) {
    if ((typeof value !== "number" && typeof value !== "string") || (typeof value === "string" && !value.trim())) return { ok: false, message: "Enter a preparation estimate between 1 and 1440 minutes." };
    const minutes = Number(value);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return { ok: false, message: "Enter a preparation estimate between 1 and 1440 minutes." };
    return { ok: true, minutes };
}

function validateKitchenPassword(password) {
    if (typeof password !== "string" || password.length < 12 || password.length > 128) return false;
    return /[a-z]/.test(password) && /[A-Z]/.test(password) && /\d/.test(password) && /[^A-Za-z0-9]/.test(password);
}

function isValidStaffEmail(email) {
    return typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function permissionMapForPreset(preset) {
    const enabled = new Set(PRESETS[preset] || []);
    return Object.fromEntries(KITCHEN_PERMISSIONS.map(({ key }) => [key, enabled.has(key)]));
}

function validatePermissionSelection(preset, selection) {
    if (preset === "operator" || preset === "supervisor") {
        return { ok: true, permissions: permissionMapForPreset(preset) };
    }
    if (preset !== "custom" || !selection || typeof selection !== "object" || Array.isArray(selection)) {
        return { ok: false, message: "Choose a supported permission preset." };
    }
    const allowedKeys = new Set(KITCHEN_PERMISSIONS.map(({ key }) => key));
    if (Object.keys(selection).some((key) => !allowedKeys.has(key))) {
        return { ok: false, message: "The permission selection contains an unsupported permission." };
    }
    if (Object.values(selection).some((value) => typeof value !== "boolean")) {
        return { ok: false, message: "Every permission must be enabled or disabled." };
    }
    return {
        ok: true,
        permissions: Object.fromEntries(KITCHEN_PERMISSIONS.map(({ key }) => [key, selection[key] === true])),
    };
}

function detectPermissionPreset(selection) {
    for (const preset of ["operator", "supervisor"]) {
        const expected = permissionMapForPreset(preset);
        if (KITCHEN_PERMISSIONS.every(({ key }) => Boolean(selection[key]) === expected[key])) return preset;
    }
    return "custom";
}

module.exports = {
    ADMIN_STAFF_MANAGEMENT_PERMISSION,
    KITCHEN_PERMISSIONS,
    KITCHEN_REJECTION_REASONS,
    PASSWORD_REQUIREMENTS,
    PRESETS,
    detectPermissionPreset,
    isValidStaffEmail,
    permissionMapForPreset,
    validateKitchenPassword,
    validateKitchenRejection,
    validatePreparationEstimate,
    validatePermissionSelection,
};
