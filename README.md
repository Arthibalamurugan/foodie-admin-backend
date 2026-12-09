# Foodie Admin Backend

Admin and Super Admin APIs for analytics, orders, food and category management, customer controls, coupons, settings, reviews, audit logs, role management, and food image uploads. Built with Express and MySQL.

## Requirements

- Node.js
- MySQL with the existing Foodie schema and migrations applied
- Cloudinary credentials for food image uploads

## Setup

```sh
npm ci
cp .env.example .env
npm run dev
```

The API listens on `http://localhost:5001` by default. Set `PORT` to override it. `CORS_ORIGINS` defaults to `http://localhost:5174` and accepts a comma-separated allowlist.

Both backends use the same database and `auth_sessions` table. Configure the same `JWT_SECRET` and compatible `JWT_EXPIRES_IN` values in both services. Database, JWT, Google and Cloudinary credentials must remain on the backend.

Admin authentication accepts existing administrator accounts only; registration is not exposed here. Admin and Super Admin authorization is checked from MySQL on each protected admin request. Role management and audit log reads require Super Admin access.

Schema migrations are maintained in the separate database administration workspace at `C:\ReactProjects\foodie-database-workspace`. Add or update shared migrations there; neither backend repository maintains a separate migration history.

## Commands

- `npm start` — start the API
- `npm run dev` — start with nodemon
- `npm test` — run dashboard analytics unit tests
- `npm run test:api` — run the admin API and image upload integration suites. Set `TEST_CUSTOMER_API_URL` (default `http://localhost:5000`) and `TEST_ADMIN_API_URL` (default `http://localhost:5001`). Test fixtures are cleaned up. Cloudinary upload assertions run when credentials are configured and may create temporary remote assets.
