const pool = require("../db");

const DEFAULT_SETTINGS = Object.freeze({
    delivery_fee: 40,
    platform_fee: 5,
    tax_percent: 5,
    prep_time_minutes: 25,
    restaurant_open: true,
    notifications_enabled: true,
    pause_orders: false,
    min_order_amount: 0,
    opening_hours: {
        Mon: [{ open: "00:00", close: "23:59" }], Tue: [{ open: "00:00", close: "23:59" }],
        Wed: [{ open: "00:00", close: "23:59" }], Thu: [{ open: "00:00", close: "23:59" }],
        Fri: [{ open: "00:00", close: "23:59" }], Sat: [{ open: "00:00", close: "23:59" }],
        Sun: [{ open: "00:00", close: "23:59" }],
    },
    allowed_pincodes: [],
    restaurant_latitude: null,
    restaurant_longitude: null,
    delivery_radius_km: 0,
});

function decodeSetting(value) {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value); } catch { return value; }
}

async function getAppSettings(executor = pool) {
    const [rows] = await executor.query("SELECT setting_key, setting_value FROM app_settings");
    const settings = { ...DEFAULT_SETTINGS };
    for (const row of rows) settings[row.setting_key] = decodeSetting(row.setting_value);
    return settings;
}

module.exports = { DEFAULT_SETTINGS, getAppSettings };

