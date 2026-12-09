async function attachAddonSnapshots(executor, items) {
    if (!items.length) return items;
    const itemIds = items.map((item) => item.id);
    const [addons] = await executor.query(
        `SELECT order_item_id, addon_id_snapshot, addon_name_snapshot, price_snapshot
         FROM order_item_addons WHERE order_item_id IN (?) ORDER BY id`,
        [itemIds],
    );
    const addonsByItem = new Map(itemIds.map((id) => [String(id), []]));
    for (const addon of addons) {
        addonsByItem.get(String(addon.order_item_id))?.push({
            id: Number(addon.addon_id_snapshot),
            name: addon.addon_name_snapshot,
            price: Number(addon.price_snapshot),
        });
    }
    return items.map((item) => ({
        ...item,
        addons: addonsByItem.get(String(item.id)) || [],
    }));
}

module.exports = { attachAddonSnapshots };
