# CafeMenu backend

Node.js + Express API for the cafeteria QR menu and management system. Database: Neon (PostgreSQL).

## Setup

1. `npm install`
2. Copy `.env.example` to `.env` and fill in `DATABASE_URL` (from the Neon console) and a long random `JWT_SECRET`.
3. Create the tables: `npm run migrate`
4. Add sample data and table links: `npm run seed`
5. Create staff accounts (administrator, cashier, kitchen, waiter): set `NEW_USER`, `NEW_PW`, `NEW_ROLE` in the environment and run `npm run create-user`
6. Start: `npm run dev` (development) or `npm start`

## Environment variables

| Name | Purpose |
|---|---|
| `DATABASE_URL` | Neon connection string |
| `JWT_SECRET` | Secret for staff sign-in tokens (16+ characters) |
| `CLIENT_ORIGIN` | Allowed website address(es), comma separated |
| `PORT` | API port (default 5000) |
| `ALLOW_MANUAL_TABLE` | `false` forces customers to scan a QR code |
| `KEEP_WARM` | Keeps Neon awake during opening hours, e.g. `6-23`, `always` or `off` |

Host the API in the same region as the Neon database for the best speed.