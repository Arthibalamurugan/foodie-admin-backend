const MANAGER_PERMISSION_KEYS = Object.freeze([
    "dashboard.manager", "homepage.view", "homepage.manage", "foods.view", "foods.create", "foods.update",
    "foods.update_price", "foods.delete", "stock.update", "categories.manage", "combos.view", "combos.create",
    "combos.update", "combos.delete", "coupons.view", "coupons.manage", "orders.view", "orders.manage",
    "orders.accept", "orders.reject", "orders.update_status", "orders.handover", "orders.confirm_pickup",
    "customers.view", "reviews.manage", "refunds.view", "refunds.initiate", "refunds.approve", "reports.view",
]);
const DEFAULT_MANAGER_PERMISSIONS = Object.freeze([
    "dashboard.manager", "foods.view", "foods.create", "foods.update", "foods.update_price", "foods.delete", "stock.update",
    "categories.manage", "combos.view", "combos.create", "combos.update", "combos.delete", "coupons.view", "coupons.manage",
    "orders.view", "orders.manage", "orders.accept", "orders.reject", "orders.update_status", "orders.handover", "orders.confirm_pickup",
    "customers.view", "reviews.manage", "refunds.view", "refunds.initiate", "reports.view", "homepage.view",
]);

const ROUTE_RULES = [
    [/^\/permissions$/, "dashboard.manager", ["GET"]],
    [/^\/manager\/dashboard$/, "dashboard.manager", ["GET"]],
    [/^\/foods$/, "foods.view", ["GET"]],
    [/^\/foods$/, "foods.create", ["POST"]],
    [/^\/foods\/\d+$/, "foods.update", ["PUT"]],
    [/^\/foods\/\d+$/, "foods.delete", ["DELETE"]],
    [/^\/foods\/\d+\/availability$/, "stock.update", ["PATCH"]],
    [/^\/foods\/\d+\/options$/, "foods.view", ["GET"]],
    [/^\/food-images(?:\/)?$/, "foods.update", ["POST", "DELETE"]],
    [/^\/homepage-images(?:\/)?$/, "homepage.manage", ["POST", "DELETE"]],
    [/^\/combo-images\/create$/, "combos.create", ["POST", "DELETE"]],
    [/^\/combo-images\/update$/, "combos.update", ["POST", "DELETE"]],
    [/^\/categories$/, "categories.manage", ["GET", "POST", "PATCH", "DELETE"]],
    [/^\/coupons$/, "coupons.view", ["GET"]],
    [/^\/coupons$/, "coupons.manage", ["POST"]],
    [/^\/coupons\/\d+$/, "coupons.manage", ["PATCH", "DELETE"]],
    [/^\/orders$/, "orders.view", ["GET"]],
    [/^\/orders\/live$/, "orders.view", ["GET"]],
    [/^\/orders\/\d+$/, "orders.view", ["GET"]],
    [/^\/orders\/\d+\/status$/, "orders.update_status", ["PATCH"]],
    [/^\/customers$/, "customers.view", ["GET"]],
    [/^\/customers\/\d+$/, "customers.view", ["GET"]],
    [/^\/reviews$/, "reviews.manage", ["GET"]],
    [/^\/reviews\/\d+\/approve$/, "reviews.manage", ["PATCH"]],
    [/^\/reviews\/\d+$/, "reviews.manage", ["DELETE"]],
    [/^\/combos$/, "combos.view", ["GET"]],
    [/^\/combos$/, "combos.create", ["POST"]],
    [/^\/combos\/\d+$/, "combos.update", ["PATCH"]],
    [/^\/combos\/\d+$/, "combos.delete", ["DELETE"]],
    [/^\/homepage-content$/, "homepage.view", ["GET"]],
    [/^\/homepage-content$/, "homepage.manage", ["POST"]],
    [/^\/homepage-content\/\d+$/, "homepage.manage", ["PATCH", "DELETE"]],
    [/^\/refunds$/, "refunds.view", ["GET"]],
    [/^\/refunds$/, "refunds.initiate", ["POST"]],
    [/^\/refunds\/\d+\/review$/, "refunds.view", ["PATCH"]],
    [/^\/refunds\/\d+\/decision$/, "refunds.approve", ["PATCH"]],
];

function resolveManagerPermission(req) {
    const imageRoute = req.baseUrl?.includes("combo-images") ? "/combo-images" : req.baseUrl?.includes("homepage-images") ? "/homepage-images" : req.baseUrl?.includes("food-images") ? "/food-images" : "";
    const route = `${imageRoute}${req.path}`;
    return ROUTE_RULES.find(([pattern, _permission, methods]) => pattern.test(route) && methods.includes(req.method))?.[1] || null;
}

module.exports = { DEFAULT_MANAGER_PERMISSIONS, MANAGER_PERMISSION_KEYS, resolveManagerPermission };
