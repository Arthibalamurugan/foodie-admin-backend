const pool = require("../db");

async function ensureFoodCategory(categoryName) {
    const name = String(categoryName || "").trim();
    if (!name) throw new Error("A food category is required.");
    const [existing] = await pool.query("SELECT id FROM food_categories WHERE name = ?", [name]);
    if (existing.length) return existing[0].id;
    try {
        const [created] = await pool.query("INSERT INTO food_categories (name) VALUES (?)", [name]);
        return created.insertId;
    } catch (error) {
        if (error.code !== "ER_DUP_ENTRY") throw error;
        const [raced] = await pool.query("SELECT id FROM food_categories WHERE name = ?", [name]);
        if (raced.length) return raced[0].id;
        throw error;
    }
}

module.exports = { ensureFoodCategory };

