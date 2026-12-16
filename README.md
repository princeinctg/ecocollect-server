# Smart Waste Collection & Recycling Platform — Backend

Express + TypeScript + MongoDB (Mongoose) API for Programming Hero
Assignment 10 (CAT0014). Three roles: **Admin**, **Operator**, **Customer**.
Workflow: `REQUESTED → APPROVED → SCHEDULED → COLLECTED → AWAITING_PAYMENT → PAID → COMPLETED`
(plus `REJECTED` / `CANCELLED` before collection). Payment status is a separate
field: `UNPAID | PENDING | PAID | FAILED`.

## Demo credentials (after seeding)

| Role     | Email                    | Password     |
|----------|--------------------------|--------------|
| Admin    | admin@smartwaste.com     | Admin123     |
| Operator | operator@smartwaste.com  | Operator123  |
| Customer | customer@smartwaste.com  | Customer123  |

## Run locally

```bash
npm install
cp .env.example .env   # fill in MONGODB_URI etc.
npm run seed           # idempotent: categories, areas, centers, demo users
npm run dev            # tsx watch, http://localhost:5000
npm run build && npm start
npm test               # vitest + supertest + mongodb-memory-server
npm run typecheck
```

## Authentication

The frontend uses **Better Auth** and sends `Authorization: Bearer <token>`.
Express verifies Better Auth JWTs against the JWKS at
`${BETTER_AUTH_URL}/api/auth/jwks` (jose). Role / `isActive` / `isBlocked`
always come from the Mongo `users` collection, never from token claims. On
first authed call a Customer record is synced/upserted (existing email keeps
its stored role — no role escalation). Public registration only creates
Customers; only Admin creates Operators.

For demo/testing without Better Auth, `POST /api/auth/login` (email/password
checked against bcrypt hashes) issues a local HS256 JWT (`JWT_SECRET`) with
the same claims. The auth middleware accepts either token type.

## Environment variables

See `.env.example`. Required: `MONGODB_URI`, `JWT_SECRET`, `CLIENT_URL`
(CORS origins, comma-separated; also Stripe redirect base).
Optional: `BETTER_AUTH_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`,
`STRIPE_CURRENCY` (default `bdt`), `GEMINI_API_KEY`, `GEMINI_MODEL`
(default `gemini-3.5-flash-lite`), `IMGBB_API_KEY`,
`CLOUDINARY_CLOUD_NAME` + `CLOUDINARY_UPLOAD_PRESET`, `PORT` (default 5000).

Payments: Stripe Checkout session is created by the backend; only the
signature-verified webhook (`POST /api/payments/webhook`, raw body) can mark
a payment/request `PAID`. Amount, currency and metadata are verified against
the stored payment; replays are idempotent; a second successful payment for
the same request is prevented; failed/expired sessions can be retried.

AI: `POST /api/ai/chat` proxies Gemini from the backend (key stays server-side).
Without `GEMINI_API_KEY` it returns a clear `503`.

Upload: `POST /api/upload/image` (authed, base64 data URL, image types only,
≤ 2MB). Uploads to ImgBB if `IMGBB_API_KEY` is set, else Cloudinary unsigned
if configured, else returns the data URL with a note.

## Deploy on Render

`render.yaml` is included (Blueprint). Create a Render Web Service from this
repo (or Blueprint), then set env vars in the dashboard:

- Build: `npm install && npm run build` · Start: `npm start`
- Health check path: `/health` · `PORT` is provided by Render (app reads `process.env.PORT`)
- `MONGODB_URI` — MongoDB Atlas connection string (allow Render egress / `0.0.0.0/0` in Atlas Network Access)
- `JWT_SECRET` — long random string (Blueprint generates one)
- `CLIENT_URL` — deployed frontend origin, e.g. `https://your-app.vercel.app` (CORS + Stripe redirects)
- `BETTER_AUTH_URL` — same frontend origin (JWKS verification)
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (point the Stripe webhook to
  `https://<render-service>.onrender.com/api/payments/webhook`, event
  `checkout.session.completed` + `checkout.session.expired`)
- `GEMINI_API_KEY`, optionally `IMGBB_API_KEY`

After first deploy, run the seed once against Atlas (`npm run seed` locally
with the production `MONGODB_URI`, or a one-off job) to create demo accounts.

## API endpoints

All responses: `{ success, data, pagination? }` / `{ success: false, message }`.
List endpoints accept `?page&limit&search&sort` plus filters noted below.

**Health / public**
- `GET /health`, `GET /ready`
- `GET /api/categories` (active only, search/sort/pagination), `GET /api/categories/:id`
- `GET /api/areas` (active only)

**Auth**
- `POST /api/auth/register` (Customer only), `POST /api/auth/login`
- `GET /api/auth/me`, `PATCH /api/auth/me` (name/phone/image)

**Customer**
- `POST /api/requests`, `GET /api/requests/my` (search/status/sort/paginate)
- `GET /api/requests/:id` (owner, assigned operator, or admin)
- `POST /api/requests/:id/cancel` (REQUESTED/APPROVED/SCHEDULED only)
- `GET /api/dashboard/customer`, `GET /api/payments/my`
- `POST /api/payments/checkout/:requestId`, `POST /api/payments/webhook` (Stripe)
- `GET /api/notifications`, `PATCH /api/notifications/:id/read`, `PATCH /api/notifications/read-all`

**Operator** (assigned requests only)
- `GET /api/operator/dashboard`, `GET /api/operator/requests`
- `POST /api/operator/requests/:id/schedule` (APPROVED → SCHEDULED)
- `POST /api/operator/requests/:id/collect` (SCHEDULED → COLLECTED → AWAITING_PAYMENT, backend final fee)
- `GET /api/operator/recycling` (PAID), `POST /api/operator/requests/:id/recycling`
  (recyclable + non-recyclable must equal actual weight)
- `POST /api/operator/requests/:id/complete` (all items PROCESSED → COMPLETED)

**Admin**
- `GET /api/admin/dashboard` (aggregation: counts, revenue, monthly
  requests/revenue, category/area/status distribution, recycled vs
  non-recycled, recycling-center performance)
- CRUD `/api/admin/categories`, `/api/admin/operators` (+ `PATCH /:id/status`),
  `/api/admin/areas`, `/api/admin/recycling-centers`
  (deleting a used record deactivates it and returns `409`)
- `GET /api/admin/requests` (search request number / customer name,
  filter status/paymentStatus, sort, paginate)
- `POST /api/admin/requests/:id/approve` `{operatorId}`,
  `POST /api/admin/requests/:id/reject` `{reason}`,
  `POST /api/admin/requests/:id/reassign` `{operatorId}`
- `GET /api/admin/customers`

**AI / upload**
- `POST /api/ai/chat` `{messages: [{role, content}]}`
- `POST /api/upload/image` `{image: "data:image/png;base64,..."}`

## Seed data

Categories (BDT/kg): Plastic 30, Paper 20, Glass 15, Metal 50, E-Waste 80,
Organic 10 — with images and examples. Areas: Dhanmondi, Mirpur, Uttara,
Mohammadpur (Dhaka). Three recycling centers. Demo users above.
