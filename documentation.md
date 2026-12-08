# Stay Finder — Backend Documentation

A short-stay / Airbnb-style booking platform backend. This document captures the architecture, data model, authentication flow, and the full REST surface (end-user + admin panel).

> **Status:** Admin panel backend is implemented. See [backend_data.md](backend_data.md) for endpoint-level request/response detail.

---

## 1. Tech Stack

| Layer | Choice |
| --- | --- |
| Runtime | Node.js (ES modules, `"type": "module"`) |
| Framework | Express 5 |
| Database | MongoDB via Mongoose 8 |
| Auth | JWT (`jsonwebtoken`) + bcrypt for admin password hashing |
| File Storage | AWS S3 (presigned PUT URLs via `@aws-sdk/s3-request-presigner`) |
| Payments | Razorpay SDK (wired in `services/razorpay.service.js`) |
| SMS / OTP | Custom util `utils/sendOtpSms.js` |
| KYC | Meon (Aadhaar + PAN) + IPV (face-match) |
| Logging | Winston + Morgan |
| Misc | `compression`, `cors`, `cookie-parser`, `express-rate-limit`, `dayjs`, `uuid` |

Entry point: [index.js](index.js). Default port: `9000`.

CORS allow-list: `https://stay-finder-admin-panel.netlify.app`, `https://api.stayfinderindia.net`, `https://api.stayfinder.com`, `https://api.stayfinder.in`, plus anything in `process.env.FRONTEND_URLS` (comma-separated). Local addresses (`localhost`, `127.0.0.1`, `192.168.x.x`, any port) only when `NODE_ENV=development`. Security headers via `helmet`.

In dev (`NODE_ENV !== 'production'`) **any** `http://localhost:<port>` or `http://127.0.0.1:<port>` origin is allowed automatically. Allowed methods: `GET, POST, PUT, DELETE, PATCH, OPTIONS`. Allowed headers: `Content-Type, Authorization`. Credentials enabled.

---

## 2. High-Level Architecture

```
client (mobile / web / admin panel)
        │
        ▼
   Express app  ──► routes/*  ──► controllers/*  ──► models/* (Mongoose)
        │                         │
        │                         └─► services/*  (booking, payment)
        │
        ├─► utils/* (createToken, sendOtpSms, logger, error, pagination, auditLogger)
        ├─► middlewares/* (auth, asyncHandler, rateLimit)
        ├─► scripts/* (seed scripts, one-offs)
        └─► config/* (db, s3, stockImages)
```

Folder map:

- [controllers/](controllers/) — request handlers (one per resource, plus admin)
- [routes/](routes/) — Express routers
- [models/](models/) — Mongoose schemas
- [services/](services/) — booking & payment business logic
- [middlewares/](middlewares/) — `authenticate`, `authenticateAdmin`, `authenticateAny`, `authorizeRoles`, `authorizeAdminRoles`, `asyncHandler`
- [middlewares/rateLimit.js](middlewares/rateLimit.js) — request limits (OTP, sign-up, admin sign-in, payment orders)
- [config/](config/) — DB connection, S3 client, stock images
- [constants/enums.js](constants/enums.js) — STATES, AMENITIES, roles, suggested destinations
- [utils/](utils/) — JWT minting, error classes, logger, OTP helpers, pagination, audit logger
- [scripts/](scripts/) — one-off scripts (e.g. seed super-admin)

API base path: `/api/v1`.

---

## 3. Data Model

### 3.1 User — [models/user.model.js](models/user.model.js)
Mobile-first user. Created during OTP verification + registration.

Key fields:
- `phone` (unique, required) — login identity
- `email` (unique, sparse — multiple nulls allowed)
- `name`, `dateOfBirth`
- `roles: [String]` — enum `['guest', 'host', 'admin']`, default `['guest']`
- `status` — enum `['active', 'suspended', 'deleted']`, default `'active'`, indexed
- `suspendedAt`, `suspensionReason`
- `profile`: `{ age, gender, location }`
- `preferences`: `Map<String, String>`
- `language` — app UI language, enum `['en', 'kn', 'te', 'ta', 'hi']` (`LANGUAGES` in constants/enums.js), default `'en'`. Returned in the `user` object of `/auth/otp/verify` and `/auth/register`, and by `GET /users/me`.
- `recentlyViewed: [{ listing: ObjectId(Listing), viewedAt }]`
- `hostProfile`: `{ payoutDetails: { bankName, accountNumber, ifsc }, documents: [String], wishlistIds: [ObjectId(Wishlist)] }`
- `aadhaar: Boolean`, `face: Boolean`, `faceUrl`, `faceMatchPercent`
- `meonKyc`: nested object with `aadhaar`, `pan`, `status` enum (`not_started` → `verified`/`failed`), `redirectUrl`, `lastInitiatedAt`, `lastResponse`, `completedAt`

The `authenticate` middleware rejects requests from users whose `status` is `suspended` or `deleted`.

### 3.2 Admin — [models/admin.model.js](models/admin.model.js)
Separate collection from `User`. Used by the admin panel.

Fields:
- `email` (unique, required), `password` (bcrypt hash, required)
- `phone`, `name`
- `role` — enum `['super_admin', 'admin', 'support']`, default `'admin'`
- `status` — enum `['active', 'suspended']`, default `'active'`
- `lastLoginAt`
- timestamps

Admins are seeded via [scripts/seedSuperAdmin.js](scripts/seedSuperAdmin.js). There is no public signup.

### 3.3 Listing — [models/listing.model.js](models/listing.model.js)
`hostId` is an `ObjectId` ref to **`User`** (must have the `host` role). `createdByAdminId` records which admin created the listing on behalf of the host.

Fields: `hostId` (ref User), `createdByAdminId` (ref Admin), `title`, `description`, `imageUrls[]`, `address`, `city`, `state` (enum STATES), `pincode`, `amenities[]` (enum AMENITIES), `location` (GeoJSON Point + 2dsphere index), `pricePerNight`, `currency` (default `INR`), `bedrooms`, `houseRules[]`, `safetyAndProperty[]`.

**Capacity model** (changed — no longer per-category caps):
- `maxGuests` (required, min 1) — the single shared cap; a booking's `adults + children` must not exceed it.
- `maxInfants` (default 0) — infants do **not** count toward `maxGuests`; capped separately.
- `maxPets` (default 0) — pets do **not** count toward `maxGuests`; `0` means pets not allowed.

So a listing with `maxGuests: 4` accepts any people mix summing to ≤ 4 (4 adults, or 2 adults + 2 children, etc.). There is no fixed adults/children split. Booking-time rules also require **at least 1 adult**.

Moderation fields:
- `status` — enum `['active', 'paused', 'draft', 'pending_review', 'approved', 'rejected']`, default `'active'`, indexed
- `rejectionReason`, `approvedAt`, `approvedByAdminId`

### 3.4 Booking — [models/booking.model.js](models/booking.model.js)
`listingId` → Listing, `guestId` → User, `checkInDate`, `checkOutDate`, `guests {adults, children, infants, pets}`, `message`.

Status fields:
- `status` — enum `['pending', 'accepted', 'rejected', 'cancelled_by_guest', 'cancelled_by_admin', 'completed', 'no_show']`, default `'pending'`, indexed
- `rejectionReason`, `cancellationReason`, `cancelledAt`, `cancelledByAdminId`, `completedAt`

### 3.5 Wishlist & Favorite — [models/wishlist.model.js](models/wishlist.model.js), [models/favorite.model.js](models/favorite.model.js)
- Wishlist: `name`, `user` — unique per `(user, name)`.
- Favorite: `wishlist`, `listing`, `user` — unique per `(wishlist, listing)`; indexed on `(user, listing)`.

### 3.6 Feedback — [models/feedback.model.js](models/feedback.model.js)
`listing`, `user`, `rating (1–5)`, `reviewText`, `createdAt`. One feedback per `(user, listing)` enforced at controller level via upsert.

### 3.7 FeaturedArea — [models/featured.model.js](models/featured.model.js)
Curated geo-areas on the homepage. `name`, `location` (Point + 2dsphere), `radiusKm` (default 3), `imageUrl`.

### 3.8 Suggestion — [models/suggestion.model.js](models/suggestion.model.js)
Suggested destinations carousel. `place`, `location` (Point), `imageUrl`, `isActive`, `meta` (Map).

### 3.9 Payment — [models/payment.model.js](models/payment.model.js)
Expanded model.

Fields:
- `userId` (ref User, indexed), `bookingId` (ref Booking, indexed)
- `amount`, `currency` (default `INR`)
- `status` — enum `['created', 'captured', 'failed', 'refunded', 'partially_refunded']`, default `'created'`, indexed
- `provider` (default `'razorpay'`), `razorpayOrderId`, `razorpayPaymentId`, `razorpaySignature`
- `refundedAmount` (sent back; failed refunds not counted), `refundOwedPaise` (failed and not yet sent again), `refundsRev` (bumped on every refund change), `refunds[]: { refundId (null if Razorpay refused to start it), amount, reason, status, bearer (host|platform, admin refunds of a booking), createdAt, failedAt, processedByAdminId }`. Changed only through [services/paymentRefunds.service.js](services/paymentRefunds.service.js)
- `failureReason`, `capturedAt`, `meta`, timestamps

### 3.10 OtpSession — [models/otpSession.model.js](models/otpSession.model.js)
`sessionId` (uuid), `phone`, `otpHash` (bcrypt), `status` (`pending|verified|consumed|expired`), `attempts`, `verifiedAt`, `expiresAt` (TTL index — auto-deletes at expiry).

### 3.11 AuditLog — [models/auditLog.model.js](models/auditLog.model.js)
Append-only log of admin actions.

Fields:
- `actorAdminId` (ref Admin, indexed), `actorEmail`
- `action` (e.g. `user.suspend`, `listing.approve`), indexed
- `target: { model, id }`
- `payload` (request body / diff)
- `ip`, `userAgent`
- `createdAt` only (no updates)

Written automatically by [utils/auditLogger.js](utils/auditLogger.js) `writeAudit(req, { action, target, payload })`. Audit failures are swallowed (logged but never fail the underlying action).

---

## 4. Authentication & Authorization

### 4.1 End-User Auth (phone OTP)
Every step normalises the phone to 10 digits ([utils/phone.js](utils/phone.js)): `+91 98765 43210`, `919876543210`, `09876543210` and `9876543210` are the same number. Anything else gets `422 { code: 'invalid_phone' }` and no SMS. Store-review numbers come from `REVIEW_LOGINS` ([utils/reviewLogins.js](utils/reviewLogins.js)); they skip SMS and accept their fixed code.

1. `POST /auth/otp` — start OTP. Expires prior pending sessions for the number, hashes a random 6-digit OTP (`crypto.randomInt`), stores an `OtpSession`, sends SMS to the normalised number. Returns `{ sessionId, expiresInMinutes }`.
2. `POST /auth/otp/verify` — caller passes `{ sessionId, phone, otp }`. Each call uses up one of 5 attempts before the code is checked (atomically, so parallel guesses can't share an attempt); then `otp_incorrect` with `attemptsLeft`, and `429 too_many_attempts` once they run out. On success the server marks the session `verified` and either:
   - returns `{ data: { token, isNew: false, user } }` if a `User` exists for the phone, or
   - returns `{ data: { isNew: true, required: ['name','dateOfBirth','email'], phone } }` (no token yet).
3. `POST /auth/register` — for new users; submits the required fields with the verified `sessionId`, plus optional `language` (unsupported values become `'en'`). Server creates the `User`, consumes the session, and returns `{ data: { token, isNew: true, user } }`.

JWT payload (user): `{ userId, userRoles, email }`. TTL 30 days. Signed with `process.env.JWT_SECRET`. See [utils/createToken.js](utils/createToken.js).

### 4.2 Admin Auth (email + password)
- `POST /admin/login` — `{ email, password }` → `{ token, admin }`. Sets `jwt` httpOnly cookie (sameSite=strict, 30d).
- `POST /admin/logout` — clears the cookie (this browser only).
- **Ending sessions.** Admin tokens carry `tv` (the admin's `tokenVersion`; missing counts as 0). Raising the version (own password change, `POST /admin/me/sign-out-everywhere`, a super admin's password reset) makes every older token get 401 `session_revoked`. Suspending an admin blocks them at once (403) without a version change.
- **No public signup.** Admins are created via [scripts/seedSuperAdmin.js](scripts/seedSuperAdmin.js) (super-admins) or `POST /admin/admins` (super-admin only).

JWT payload (admin): `{ userId: admin._id, userRoles: 'admin', email }`.

### 4.3 Middlewares — [middlewares/authMiddleware.js](middlewares/authMiddleware.js)
- `authenticate` — reads `Authorization: Bearer …`, verifies JWT, loads `User` by `decoded.userId`. Rejects suspended/deleted users. Sets `req.user`, `req.userId`.
- `authorizeRoles(...allowedRoles)` — checks `req.user.roles` overlap (used for `host`-only endpoints).
- `authenticateAdmin` — reads cookie `jwt` or `Authorization: Bearer …`, verifies, loads `Admin` by `decoded.userId`. Rejects suspended admins. Sets `req.admin`, `req.adminId`, `req.adminRole`.
- `authorizeAdminRoles(...allowedRoles)` — restricts to specific admin roles (`super_admin`, `admin`, `support`).
- `authenticateAny` — accepts **either** an admin token or a user token. Tries `Admin.findById(decoded.userId)` first, falls back to `User`. Sets `req.admin`/`req.adminId` OR `req.user`/`req.userId`. Used on shared-read endpoints (e.g. `GET /suggested-destinations`) that both the admin panel and the user app need to call.

### 4.4 Seeding the first admin
```powershell
$env:SEED_ADMIN_EMAIL='admin@stayfinder.com'
$env:SEED_ADMIN_PASSWORD='SomeStrongPass!'
$env:SEED_ADMIN_ROLE='super_admin'   # optional, defaults to super_admin
node scripts/seedSuperAdmin.js
```

Idempotent: if the email already exists, the script logs and exits without overwriting.

---

## 5. REST Surface

All paths under `/api/v1`. Auth column:
- `none` = public
- `user` = `authenticate`
- `admin` = `authenticateAdmin`
- `super_admin` etc. = `authenticateAdmin + authorizeAdminRoles(...)`
- `host` = `authenticate + authorizeRoles('host')`

### 5.1 Auth — [routes/auth.routes.js](routes/auth.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/auth/otp` | none (rate-limited) | Start OTP |
| POST | `/auth/otp/verify` | none (rate-limited) | Verify OTP, login or signal new-user |
| POST | `/auth/register` | none | Create user after verified OTP |

### 5.2 Users — [routes/user.routes.js](routes/user.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/users/me` | user | Current user document |
| GET | `/users/me/wishlists/overview` | user | Recently viewed + wishlists with cover images |
| PATCH | `/users/me/:id` | user | Self-update (name/email/DoB/language) — `:id` is ignored, uses `req.userId`. Unsupported `language` → 400 `invalid_language` |
| DELETE | `/users/me` | user | Delete own account. A host with guests booked or staying (paid, check-out after today) gets 409 `host_has_active_stays` and must wait until those stays end. Otherwise the account is deleted and the host's listings hidden for good |

### 5.3 Listings — [routes/listing.routes.js](routes/listing.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/listings` | admin | Create listing for a host (`hostId` required in body) |
| PATCH | `/listings/:id` | admin | Update |
| DELETE | `/listings/:id` | admin | Delete. A listing with any booking other than never-paid checkouts (expired, failed) gets 409 `listing_has_bookings`: pause it instead. The host's `DELETE /listings/me/:id` has the same rule |
| GET | `/listings` | user | Paginated list (`?page&limit&sort&q&status`) |
| GET | `/listings/me` | user | Listings where `hostId == req.userId` |
| GET | `/listings/nearby` | user | `$geoNear` |
| POST | `/listings/search` | user | Geo search with filters |
| GET | `/listings/recently-viewed` | user | Recently viewed |
| GET | `/listings/:id` | user | Detail + blockedDates + feedback summary + top reviews + `cancellationTerms` {policy, checkInTimeIst, rules} for a booking made now |
| GET | `/cancellation-policies` | public | `{ checkInTimeIst, policies: [{ id: flexible\|moderate\|strict, rules: [{ hoursBefore, refundPct }] }] }`, the terms a booking made now gets (for the host's policy picker) |

### 5.4 Bookings — [routes/booking.routes.js](routes/booking.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/bookings/order` | user | Razorpay flow — create pending booking + order |
| POST | `/bookings/verify` | user | Verify Razorpay signature, confirm booking |
| POST | `/bookings/:bookingId/cancel` | user | Cancel + refund per policy |
| GET | `/bookings/history` | user | Upcoming + previous bookings |
| GET | `/bookings` | user | Scoped to caller; paginated |
| GET | `/bookings/:id` | user | Detail |
| PUT | `/bookings/:id` | user | Update (legacy) |
| DELETE | `/bookings/:id` | user | Delete (legacy) |

> The old `POST /bookings` (random-amount payment, no signature check) has been **removed**. All booking creation goes through `/bookings/order` + `/bookings/verify`.

### 5.5 Wishlists / Favorites — [routes/wishlist.routes.js](routes/wishlist.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/wishlists/favorite` | user | Toggle favorite |
| POST | `/wishlists` | user | Create wishlist |
| GET | `/wishlists` | user | Caller's wishlists |
| GET | `/wishlists/:id` | user | Favorites in a wishlist |
| PATCH | `/wishlists/:id` | user | Rename |
| DELETE | `/wishlists/:id` | user | Delete |

### 5.6 Featured Areas — [routes/featured.routes.js](routes/featured.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/featured-areas` | admin | Create |
| GET | `/featured-areas` | none | Public listing |
| GET | `/featured-areas/:id` | none | Detail |

### 5.7 Suggested Destinations — [routes/suggestion.routes.js](routes/suggestion.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/suggested-destinations` | user OR admin | Paginated list (uses `authenticateAny`) |
| GET | `/suggested-destinations/:id` | user OR admin | Detail (uses `authenticateAny`) |
| POST | `/suggested-destinations` | admin | Create |
| POST | `/suggested-destinations/bulk` | admin | Bulk create |
| PUT | `/suggested-destinations/:id` | admin | Update |
| DELETE | `/suggested-destinations/:id` | admin | Delete |

### 5.8 Feedback — [routes/feedback.routes.js](routes/feedback.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/feedbacks/:listingId` | user | Add/update own feedback |
| GET | `/feedbacks/:listingId` | user | All reviews for a listing |
| GET | `/feedbacks/:listingId/average` | user | Average rating |
| PUT | `/feedbacks/:listingId` | user | Update own feedback |
| DELETE | `/feedbacks/:listingId` | user | Delete own feedback |

### 5.9 KYC (Meon Aadhaar/PAN) — [routes/kyc.routes.js](routes/kyc.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/identity-verifications/callback` | none | Meon redirect handler |
| GET | `/identity-verifications/generate-token` | user | Get Meon client token |
| POST | `/identity-verifications/get-digilocker-url` | user | Generate DigiLocker URL |
| POST | `/identity-verifications/retrieve-aadhaar` | user | Pull Aadhaar after DigiLocker grant |
| POST | `/identity-verifications/face-match` | user | Match face to Aadhaar photo |
| GET | `/identity-verifications/generate-aadhar-url` | user | Initiate Aadhaar KYC |

### 5.10 IPV (face token) — [routes/ipv.routes.js](routes/ipv.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/ipv-verifications/webhook-ipv` | none | IPV provider webhook |
| POST | `/ipv-verifications/generate-face-token` | user | Mint face token |
| GET | `/ipv-verifications/export-ipv` | user | Export captured data |

### 5.11 Uploads — [routes/upload.routes.js](routes/upload.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/uploads/presign` | super_admin/admin | S3 presigned PUT URLs for listing images. `filesMeta: [{ fileName, contentType }]`, at most 20; types `image/jpeg`, `png`, `webp`, `gif`, `heic` only (else 400 `unsupported_image_type` / `too_many_files`). The stored name takes the extension of its type |
| POST | `/uploads/me/presign` | user | The same, into the host's own folder |
| POST | `/uploads/me/avatar` | user | Profile photo (jpeg, png, webp) |
| POST | `/uploads/me/property-proof` | user | Private property document (pdf, jpeg, png) |

A host's listing (`POST /listings/me`, `PATCH /listings/me/:id`) may only use photos from the host's own upload folder or photos already on that listing, at most 30 (else 422).

### 5.12 Payments
There are no `/payments` endpoints: payments are created by booking and plan orders (5.4, 5.12a) and confirmed by verify or the webhook (5.12b). The old unmounted `/payments` routes were removed.

### 5.12a Subscriptions — [routes/subscription.routes.js](routes/subscription.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/subscriptions/plan` | user | `plans`: the host plans on sale now, in the admin's order (price, GST, length, monthly price, recommended). `plan`: the default one, for older apps |
| POST | `/subscriptions/order` | user | Razorpay order for the plan named by `planId` (none = the default plan; off sale or unknown = `UNKNOWN_PLAN`). Needs KYC; when the plan is required, also complete tax details (`tax_profile_required`). Reuses an open order for the same plan at the same price |
| POST | `/subscriptions/verify` | user | Verify + activate; a renewal adds a full term after the current end |
| GET | `/subscriptions/me` | user | Host plan status: `status`, `activeUntil`, `canRenew`, `renewFrom`, `required`, `legacyPremiumUntil` |

The old guest Premium plan (`premium_monthly`) is no longer sold; existing buyers keep it until it ends.

### 5.12c Host money — [routes/host.routes.js](routes/host.routes.js), [routes/invoice.routes.js](routes/invoice.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET/PUT | `/users/me/host-tax-profile` | user | PAN, GST status/GSTIN or yearly declaration, billing address, host terms, bank account. PAN and account number are stored encrypted and returned masked |
| GET | `/listings/me/earnings-preview?pricePerNight=&listingId=` | user | What the host earns per night after commission and tax |
| GET | `/hosts/me/bookings?scope=upcoming\|past` | host | Confirmed bookings at the host's listings with what they earn from each |
| GET | `/hosts/me/earnings` | host | Due / upcoming / in payout / paid totals, lines, payouts |
| POST | `/uploads/me/property-proof` | user | Private upload for a property document (key saved as `propertyProofKey` on the listing) |
| POST | `/bookings/quote` | user | Exact price before ordering (room, GST, total) and `cancellation` {policy, checkInTimeIst, checkInAt, rules, deadlines: [{ until, refundPct }]}: cancel at or before `until` to get `refundPct` % back, most generous first; after the last, nothing. `/bookings/order`, `GET /bookings/:id` and the cancel preview return the same `cancellation`, from the terms stored on the booking |
| GET | `/invoices/link?kind=host_plan\|stay\|commission\|credit_note&id=&number=` | user | 15-minute link to one of the user's invoices |
| GET | `/invoices/view?t=` | link token | The printable invoice page |

### 5.12b Webhook — [routes/webhook.routes.js](routes/webhook.routes.js)
| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| POST | `/payments/razorpay/webhook` | Razorpay (HMAC) | Out-of-band payment / refund events |

### 5.13 Admin endpoints — [routes/admin.routes.js](routes/admin.routes.js)

New for hosting money (see section 7b):
| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET / PATCH | `/admin/settings` | any / super_admin | Host plan, commission, tax rates, payout timing, company details, SAC codes. Every change audited. Also `hostPlanQuotes[].activeHosts` (per plan bought) and `hostsOnPlan` {total, bought, givenOnly}: hosts with a plan running now, each once, including time given by admins |
| POST | `/admin/users/:id/grant-premium` | admin+ | Free host-plan days, added after any existing time |
| POST | `/admin/users/:id/revoke-host-plan` | admin+ | End a host's plan now |
| GET | `/admin/users/:id/host-tax-profile` | any | Masked tax and bank details |
| POST | `/admin/users/:id/host-tax-profile/reveal` | admin+ | Full PAN and account number (reason required, audited) |
| POST | `/admin/users/:id/payout-account/verify` | admin+ | Mark the bank account checked |
| PATCH | `/admin/users/:id/commission`, `/admin/listings/:id/commission` | admin+ | Commission override (`null` removes it) |
| GET | `/admin/listings/:id/commission` | any | Which rate applies and why |
| GET | `/admin/listings/:id/property-proof` | any | 5-minute link to the uploaded document (audited) |
| GET | `/admin/payouts/due`, `/admin/payouts`, `/admin/payouts/:id` | any | What hosts are owed; payouts. Due rows add `account` (active/suspended/deleted/missing), email, photo, bank name. The list takes `q` (host, UTR or payout id) and adds `waitingDays` and `bankChanged` (the export skips those) |
| GET | `/admin/payouts/upcoming` | any | Per host: earnings not due yet, `nextDueOn`, `lastDueOn`, bank readiness |
| GET | `/admin/payouts/summary` | any | Due (ready / blocked / owing back), coming up, waiting for transfer (with oldest and changed-bank count), paid (all and last 30 days), cancelled |
| POST | `/admin/payouts`, `/:id/mark-paid`, `/:id/cancel` | admin+ | Create / settle / cancel a payout |
| GET | `/admin/payouts/export.csv` | super_admin | Pending payouts with full bank details (audited) |
| GET | `/admin/users/:id/earnings` | any | A host's balances |
| GET | `/admin/reports/gst\|tcs\|tds?month=YYYY-MM` | super_admin | Monthly tax reports as CSV (audited) |
| GET | `/admin/invoices/link` | any | Link to any invoice or credit note |
| POST | `/admin/bookings/:id/cancel` | admin+ | Now refunds: `refundMode` `full` (default), `policy` or `none` |

See [backend_data.md](backend_data.md) for full request/response detail. Summary:

| Method | Path | Auth |
| --- | --- | --- |
| POST | `/admin/login` | none |
| POST | `/admin/logout` | admin |
| GET | `/admin/me` | admin |
| PATCH | `/admin/me` | admin | { name?, phone?, password?, currentPassword? }. A new password (8+) needs the current one: 422 `wrong_password`, `weak_password` or `same_password`. Changing it signs out every other session and returns a fresh `token` for this browser |
| POST | `/admin/me/sign-out-everywhere` | admin | Ends every session of this admin and returns `data.token` for this browser. Admin tokens carry `tv`, checked against `Admin.tokenVersion` (a missing value counts as 0); a stale one gets 401 `session_revoked`. A super admin's password reset also ends that admin's sessions |
| GET | `/admin/dashboard/overview` | admin | Users, listings, money taken net of refunds, reviews; `bookings` {total, today, upcoming (confirmed, old accepted), completed (with no-shows), cancelled (all cancel statuses, old rejected), unpaid (pending_payment, expired, failed, old pending)}: the four groups add up to total |
| GET | `/admin/search?q=` | admin (any role) | The top-bar search: up to 5 each of `users` (name, phone in any format, email, id; deleted accounts by their original phone and email), `listings` (title, city, id), `bookings` (id, Razorpay ids, or a matching guest), `payments` (id or Razorpay ids). At least 2 characters; regex characters are literal; fields are an allowlist |
| GET | `/admin/attention` | admin (any role) | The bell: `{ total, items: [{ key, count, href }] }` for listings waiting for review, KYC needing a decision, refunds owed, hosts ready to be paid and payouts waiting for their transfer. Each count uses the same rule as the page it links to; only items with something waiting are listed |
| GET | `/admin/admins/summary` | super_admin | total, active, suspended, byRole {active, suspended}, signedInThisWeek, activeThisWeek (signed in or acted), neverSignedIn |
| GET | `/admin/admins` | super_admin | Super admins first. Query: q (name, email, phone), role, status. Each row adds `activity` {lastActionAt, totalActions, actions7Days, privateData30Days} from the audit log |
| POST | `/admin/admins` | super_admin | { email, password (8+), name?, phone?, role }. 409 `admin_exists` when the email is taken in any letter case |
| PATCH | `/admin/admins/:id` | super_admin | { name?, phone?, role?, status?, password?, reason? }. 409 `self_change` for your own role or status; 409 `last_super_admin` when it would leave no active super admin. The audit entry records role/status/name/phone from → to and `passwordReset: true`, never the password |
| DELETE | `/admin/admins/:id` | super_admin | 409 `self_change` / `last_super_admin` as above. The admin's audit history is kept |
| GET | `/admin/users` | admin | Tabs via `view` (all, hosts, guests, kyc_in_progress, kyc_failed, suspended, deleted; "all" leaves out deleted accounts except when searching), `q` (name, phone, email, old phone/email of deleted accounts, or id), `kyc`, `plan`, `sort`. Rows carry `kyc` (judged by the aadhaar and face flags), `activity` and `hostPlan`, and no Aadhaar, PAN or selfie data |
| GET | `/admin/users/summary` | admin | Tab counts, KYC breakdown, hosts with an active plan, new users this week, sign-ups per day for 30 days |
| GET | `/admin/users/:id` | admin | `{ user (no identity documents or selfie; tax and bank details have their own endpoint), stats: { bookings, paidBookings, listingsOwned, reviews }, kyc: { state, aadhaar, face, faceFailed } }`. `kyc.state` uses the Users list's rule, not the provider's status |
| PATCH | `/admin/users/:id` | super_admin/admin | A status change to suspended or deleted follows the same rules as the suspend and delete endpoints below (`upcomingBookings` in the body) |
| GET | `/admin/users/:id/host-impact` | admin | What suspending or deleting would touch: liveListings, listings, upcoming (paid stays starting after today), upcomingPaidPaise, inProgress (always kept), owedPaise (unpaid earnings, always still payable) |
| POST | `/admin/users/:id/suspend` | super_admin/admin | { reason, upcomingBookings?: 'keep' \| 'cancel' }. Hides the host's listings (`hostInactive: 'suspended'`). When the host has upcoming paid stays, `upcomingBookings` is required, else 422 `upcoming_bookings_choice_required` with `impact`; 'cancel' cancels each with a full refund. Returns `closure` {listingsHidden, upcoming, upcomingBookings, cancelled, failedToCancel[], inProgressKept} |
| POST | `/admin/users/:id/activate` | super_admin/admin | Shows the listings hidden by a suspension again (`listingsShown`). Cancelled bookings stay cancelled |
| DELETE | `/admin/users/:id` | super_admin/admin | Same choice and `closure` as suspend (`upcomingBookings` in the body or query); listings are hidden for good (`hostInactive: 'deleted'`) |
| POST | `/admin/users/:id/upgrade-to-host` | super_admin/admin |
| POST | `/admin/users/:id/downgrade-from-host` | super_admin/admin |
| POST | `/admin/users/:id/grant-premium` | super_admin/admin |
| GET | `/admin/users/:id/subscription` | admin |
| GET | `/admin/users/:id/bookings` | admin |
| POST | `/admin/hosts` | super_admin/admin |
| PATCH | `/admin/hosts/:id` | super_admin/admin |
| GET | `/admin/listings` | admin | Tabs via `view`: all, review (pending_review), live (guests can see it), hidden_no_plan (approved but the host has no plan while one is required), paused, rejected, draft. `q` searches title, city, state, address, pincode, host name/phone/email and listing id. `city`, `state`, `minPrice`, `maxPrice`, `hostId`, `missing=any`, `sort` (incl. `waiting`); `status` replaces the tab. Rows carry `missing` (property_proof, photos, description, location), `photoCount` (at most 4 image URLs sent), `visibleToGuests`, `hiddenByPlan` and `stats` (bookings, upcoming, rating, reviews); no property-proof key or address |
| GET | `/admin/listings/summary` | admin | Tab counts, review queue (waiting, oldest, without proof), top 5 cities and nightly prices of live listings, new in 30 days |
| GET | `/admin/listings/cities` | admin | City suggestions for the filter: `q` (text typed), `state`. Up to 8, grouped ignoring case and spaces, cities starting with the text first, then by number of listings. Each: `city`, `count`, `states` |
| GET | `/admin/listings/:id` | admin | `listing` (as the edit form reads it), `stats` (paid bookings only: bookings, upcoming, cancelled, guest paid, refunded, commission, nights booked in the last 90 days, ratings by star), `review` (checks before approving, `visibleToGuests`, `hiddenByPlan`, `hostPlanMissing`), `host` (original phone/email for deleted accounts, KYC, listings by status), `recentBookings`, `recentReviews`, `history` (admin actions from the audit log) |
| POST | `/admin/listings/:id/approve` | super_admin/admin |
| POST | `/admin/listings/:id/reject` | super_admin/admin |
| POST | `/admin/listings/:id/pause` | super_admin/admin |
| POST | `/admin/listings/:id/activate` | super_admin/admin |
| GET | `/admin/bookings` | admin | Tabs via `view`: all (paid bookings), upcoming, staying, completed, cancelled, unpaid (payment attempts never finished). `q` searches guest, host, listing title or city, booking id and Razorpay ids. `dates=booked|stay` with `from`/`to`, `listingId`, `guestId`, `hostId`, `sort`; `status` (one exact status) replaces the tab. Rows carry `stage`, `nights`, `money`, `payout` |
| GET | `/admin/bookings/summary` | admin | Tab counts, today's check-ins and check-outs, last 30 days (paid, refunded, commission, checkouts started), refunds failed or unprocessed after 2 days, paid per day |
| GET | `/admin/bookings/:id` | admin | `{ booking, stage, nights, daysToCheckIn, listing, guest (with their booking counts), host, payment (with refunds), earnings (with payout), review, refundNeedsAttention, cancel: { allowed, paid, stayStarted, earningLocked, options: what full / policy / none would refund and leave the host if cancelled now }, cancelledBy, history }`. A deleted account shows its original phone and email; no signature or listing internals; history is null unless super_admin/admin |
| POST | `/admin/bookings/:id/cancel` | super_admin/admin |
| GET | `/admin/payments` | admin | Tabs `view`: all (Razorpay payments) / bookings / plans / refunded / owed (a refund failed and hasn't been sent again) / failed / test (old records with no Razorpay id). Rows carry `refundOwedPaise`; a failed refund counts as stuck only while it is owed. `q` searches payer, Razorpay ids, payment or booking id; `userId`, `bookingId`, `from`, `to`, `sort`; `status` replaces the tab. Rows are an allowlist (no signature) with `kind`, payer, booking and listing, plan label, refund state |
| GET | `/admin/payments/summary` | admin | Tab counts; last 30 days taken (by capture date), refunded (by refund date), net, bookings vs plans; refunds stuck; taken per day |
| GET | `/admin/payments/:id` | admin | `{ payment (no signature value; refunds with bearer and failedAt), kind, signatureVerified, user, refund: { refundablePaise, blockedReason, needsBearer, failedRefundPaise, owedPaise }, booking (listing, host, money split, host payout state), plan (window, invoice, credit notes), attempts, history }`. History is null unless super_admin/admin |
| POST | `/admin/payments/:id/refund` | super_admin/admin | { amount (paise), reason, bearer (host\|platform, required for a booking) }. When a refund failed earlier, this one pays what is owed first; only the part above it is new, so `bearer: platform` applies to that part only. Razorpay refusing it: 502 `refund_failed` |
| POST | `/admin/payments/:id/refund-owed/paid-outside` | super_admin/admin | { reference (bank transfer UTR, required), reason (required), amount? (paise; default all that is owed) }. A failed refund was paid another way: recorded as a refund entry with status `paid_outside` and its reference, counted as money returned (so it can't also be refunded through Razorpay) and against what is owed. More than is owed: 409 `nothing_owed` with `owedPaise`. The booking's failed flag clears; the host's share doesn't change. Audited as `payment.refund_outside` |
| GET | `/admin/feedbacks` | admin |
| DELETE | `/admin/feedbacks/:id` | super_admin/admin |
| GET | `/admin/kyc` | admin | Tabs `view`: all / review (KYC failed) / in_progress / verified / not_started / hosts_unverified / deleted, by the same rules as the Users page. `q` (also a deleted account's old phone or email, or user id), `sort` recent / oldest / match / name / joined; `status` (provider status) replaces the tab. Rows: steps, dates, match % (null when no score), a `reason` code and `stalled` (no activity for 3 days). No Aadhaar, PAN or selfie data |
| GET | `/admin/kyc/summary` | admin | Tab counts, waiting on Aadhaar vs selfie, stalled, oldest review, verified share, last 7 days, unverified people who saved tax details, `faceMinPercent` |
| GET | `/admin/featured-areas` | admin | In app order: lat, lng, radius, image, active, live and hidden stays inside, the stays the app shows (nearest 10), most common city, overlaps, `inApp` and `appPosition` |
| GET | `/admin/featured-areas/preview?lat&lng&radiusKm` | admin | What a spot and radius would show, before saving |
| POST / PATCH / DELETE | `/admin/featured-areas`, `/:id` | super_admin/admin | { name, lat, lng, radiusKm 0.5–50, active, imageUrl (only one uploaded below, or null) }; audited |
| PUT | `/admin/featured-areas/order` | super_admin/admin | { ids } in the new order (the full list) |
| POST | `/admin/featured-areas/image` | super_admin/admin | { contentType } → presigned upload under listings/featured/ |
| GET | `/admin/suggested-destinations` | admin | In app order: place, lat, lng, image, active, `appPosition`, live stays a tap finds (3 km) and within 25 km, nearby photos, `issues` (no_image, no_location, no_stays_near_point, no_stays_in_area, duplicate, odd_name) |
| GET | `/admin/suggested-destinations/preview?lat&lng` | admin | What a tap there would find |
| POST / PATCH / DELETE | `/admin/suggested-destinations`, `/:id` | super_admin/admin | { place 2–40, lat, lng, imageUrl (https or null), isActive }; audited |
| POST | `/admin/suggested-destinations/bulk?dryRun=1` | super_admin/admin | A JSON list; reports each row (ok / duplicate / invalid); without dryRun adds the ok rows |
| PUT | `/admin/suggested-destinations/order` | super_admin/admin | { ids } full list in the new order |
| POST | `/admin/suggested-destinations/image` | super_admin/admin | Presigned photo upload |
| GET | `/admin/kyc/:id` | admin |
| POST | `/admin/kyc/:id/override` | super_admin/admin |
| GET | `/admin/audit-logs` | super_admin/admin | Newest first. Query: page, limit, actorAdminId, action, category (people, listings, money, data, content, platform, admins, other), risk (sensitive, destructive), targetModel, targetId, q (admin name or email, action, IP, reason, or an id), from and to (India dates, both inclusive). Each row adds category, risk, targetLabel, targetNote and targetGone |
| GET | `/admin/audit-logs/summary` | super_admin/admin | Same filters. cards (today, last7Days, sensitive7Days, destructive7Days, activeAdmins7Days for the whole log), categories (counts with every filter except category), admins (everyone with entries), actions (every recorded action with counts) |

---

## 6. Services & Utilities

- [utils/createToken.js](utils/createToken.js) — `generateToken(userId, userRoles, email)`, `generateAdminToken(res, adminId, email)`.
- [utils/error.js](utils/error.js) — `AuthError`, `NotFoundError`, `ValidationError`, `ConflictError`.
- [utils/logger.js](utils/logger.js) — winston `apiLogger` with daily rotate.
- [utils/pagination.js](utils/pagination.js) — `parsePagination(query)` (returns `{ page, limit, skip, sort, q }`) + `buildPaginationMeta(total, page, limit)`.
- [utils/auditLogger.js](utils/auditLogger.js) — `writeAudit(req, { action, target, payload })`. Best-effort, never throws.
- [middlewares/rateLimit.js](middlewares/rateLimit.js) — request limits; see "Rate limits" in section 7a.
- [utils/serverError.js](utils/serverError.js) — unexpected failures: logs the real error (method, path, message, top of stack) and answers `500 { code: 'internal_error', message: 'internal_error' }`. Internal text never reaches clients. The global handler in `index.js` uses it too; errors raised on purpose (`utils/error.js` classes, or a numeric `statusCode`) keep their message, Mongoose validation becomes `422 validation_failed`, a bad id `400 invalid_id`, a malformed body `400 invalid_json`.
- [utils/logger.js](utils/logger.js) — log lines include their extra fields as JSON (booking id, payment id, error). The request log hides `t`, `token`, `client_token` and `otp` query values, and `state` on the KYC and face-check callbacks.
- [scripts/seedSuperAdmin.js](scripts/seedSuperAdmin.js) — one-off admin seeding.
- [scripts/hideInactiveHostListings.js](scripts/hideInactiveHostListings.js) — one-off: hide listings of hosts suspended or deleted before listings were hidden automatically, and of owners that no longer exist. Dry run by default; always saves the affected listings to `backups/` first; `--apply` to change. Run it right after deploying the code that hides inactive hosts' listings.

---

## 7. Pagination & Listing Conventions

All list endpoints accept the common pagination query string:
```
?page=1&limit=20&sort=-createdAt&q=foo
```
- `page` defaults to `1` (min 1).
- `limit` defaults to `20` (clamped to `[1, 100]`).
- `sort` is a comma-separated list; `-` prefix = descending. Default `-createdAt`.
- `q` is a free-text search; each endpoint decides which fields to match.

Response envelope:
```json
{
  "message": "optional",
  "data": [...],
  "pagination": { "total": 123, "page": 1, "limit": 20, "pages": 7 }
}
```

---

## 7a. Razorpay Payment Flow

The booking and subscription flows go through Razorpay. The mobile app **must not** grant entitlement on its own — the server is the source of truth.

### Booking
1. `POST /api/v1/bookings/order` — creates a `Booking` with `status: pending_payment` and a Razorpay order. Returns `{ bookingId, orderId, amount }`. Expires after 15 min (configurable via `BOOKING_PAYMENT_TTL_MIN`).
2. App opens Razorpay Checkout with `KEY_ID` + `orderId` + `amount`.
3. `POST /api/v1/bookings/verify` — server checks HMAC of `${orderId}|${paymentId}` against `RAZORPAY_KEY_SECRET` (constant-time), cross-checks with `GET /v1/payments/:id` for status, amount, and order match, then flips to `confirmed`. Idempotent on `razorpayPaymentId`.
4. `POST /api/v1/bookings/:bookingId/cancel` — computes refund per the snapshotted `cancellationPolicy` (Flexible/Moderate/Strict), calls Razorpay refund API, sets `status: cancelled`. Service fee never refundable; tax refunds proportional to subtotal.

### Subscription
1. `POST /api/v1/subscriptions/order` — server-side plan price (see `constants/payment.js → SUBSCRIPTION_PLANS`). Rejects if already active.
2. `POST /api/v1/subscriptions/verify` — same signature + cross-check as booking; activates `Subscription` with `activeUntil = now + plan.durationDays`.
3. `GET /api/v1/subscriptions/me` — single source of truth for the app. Local caches must read through this.

### Webhook
`POST /api/v1/payments/razorpay/webhook` — Razorpay → us. **No app auth.** Mounted with `express.raw()` so the body remains the original bytes. We verify HMAC over the raw body with `RAZORPAY_WEBHOOK_SECRET`, dedupe on `X-Razorpay-Event-Id`, then handle `payment.captured`, `payment.failed`, `refund.created/processed/failed`. Events are persisted to `PaymentEvent` for audit.

Each event is checked with Razorpay first, and Razorpay's own amount and status are used. The three refund events take one path: Razorpay's current status of the refund decides, so a late `refund.created` for a refund that has since failed changes nothing. A failed refund comes off `Payment.refundedAmount` (payment status goes back to `captured` or `partially_refunded`) and becomes `refundOwedPaise`, mirrored on the booking (`refundOwedPaise`, `refundStatus: 'failed'`). The booking's `refundAmountPaise`, the host's share and the credit notes don't change: the guest is still owed that money. The next refund (from the admin panel, the Razorpay dashboard, or a cancellation, which sends what is owed along with its own refund) pays what is owed first and clears the flag. `payment.failed` records the attempt with the payer and amount from its booking or plan; an order we don't know gets no record. A failed event is retried by the expiry job.

### Env vars
```
RAZORPAY_KEY_ID
RAZORPAY_KEY_SECRET
RAZORPAY_WEBHOOK_SECRET
BOOKING_PAYMENT_TTL_MIN=15      # optional
FIELD_ENCRYPTION_KEY=<64 hex chars>   # required before hosts can save PAN / bank details
                                      # node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
                                      # back it up: encrypted data can't be read without it
EXPIRY_JOB_INTERVAL_MIN=5       # optional
EXPIRY_JOB_DISABLED=false       # set 'true' to disable in-process cron
NODE_ENV=production             # 'development' only on a developer machine (allows local CORS origins)
AADHAAR_KEY_SECRET              # Aadhaar duplicate-check key; falls back to JWT_SECRET. Set it to the
                                # current JWT_SECRET value before ever changing JWT_SECRET
BULK_SMS_API_ID / BULK_SMS_API_PASSWORD   # OTP SMS gateway
TRUST_PROXY=1                   # proxies in front (nginx = 1, none = 0). nginx must set
                                # proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
RATE_LIMIT_MULTIPLIER=1         # scales every rate limit; leave at 1 on live
REVIEW_LOGINS=<10 digits>:<6 digits>[,...]   # store-review sign-in without SMS; empty = off;
                                # unset = the pair the store listings already use
```
At startup the server logs a warning (never the value) for each of these that is missing or looks wrong ([utils/configCheck.js](utils/configCheck.js)).

### Rate limits — [middlewares/rateLimit.js](middlewares/rateLimit.js)
In memory, so correct for one server process. A refused request gets `429 { code: 'too_many_requests', message, retryAfterSeconds }` and a `Retry-After` header. App-facing limits (OTP, register, orders) send the sentence as `detail` instead of `message`, because the app shows any `message` as-is (English) and has its own translated text for a 429 without one.

| Endpoint | Limit |
| --- | --- |
| `POST /auth/otp`, `/auth/otp/verify` | 20 per 10 min per address |
| `POST /auth/otp` | 5 SMS per 15 min per phone number (any written form) |
| `POST /auth/register` | 10 per hour per address |
| `POST /admin/login` | 5 failed per 15 min per address + email; 30 failed per 15 min per address. Successful sign-ins never count, and other addresses are not affected, so an admin can't be locked out by someone else |
| `POST /bookings/order`, `/subscriptions/order` | 20 per 10 min per user |

### Expiry cron
An in-process sweep ([services/expiryJob.service.js](services/expiryJob.service.js)) runs every `EXPIRY_JOB_INTERVAL_MIN` minutes (default 5) and flips any `pending_payment` `Booking` / `Subscription` whose `expiresAt` has passed to `status: 'expired'`. This frees up date ranges that a guest abandoned mid-payment.

If you run multiple API instances, set `EXPIRY_JOB_DISABLED=true` everywhere and call [scripts/expirePendingBookings.js](scripts/expirePendingBookings.js) from a single external scheduler (system cron, GCP Scheduler, etc.) so the sweep only runs once.

### Money & policy constants
- Prices, commission and tax rates now come from platform settings (section 7b). `BOOKING_TAX_PERCENT` and `SERVICE_FEE_PAISE` are no longer read; guests pay no service fee.
- Booking TTL: 15 min in `pending_payment` before auto-expiry.
- Cancellation policies ([services/refundPolicy.service.js](services/refundPolicy.service.js)). Hosts pick one of three per listing; a super admin edits each one's rules and the **refund check-in time** in Platform settings (`cancellation.checkInTimeIst`, India time, default 12:00; separate from the payout check-in time). A rule: cancel at least `hoursBefore` hours before check-in to get `refundPct` % of the room price and its GST back; nothing after check-in. Unsaved policies use the built-in rules (`constants/payment.js`):
  - **Flexible** — full refund ≥24h before; otherwise 0%.
  - **Moderate** — full ≥5d; 50% ≥1d; 0% under 1d.
  - **Strict** — 50% ≥7d; 0% under 7d.
- Each booking keeps the terms it was ordered under (`Booking.cancellationTerms`: policy, checkInTimeIst, rules), so later edits never change it. Bookings made before this use the built-in rules counted from midnight UTC of the check-in day (5:30 am India time), as before.
- Rules an admin saves: 1 to 6 per policy, whole hours 0–8760 and whole percentages, no two with the same hours, and the refund never rising nearer check-in (else 422).

## 7b. Hosting money: plan, commission, tax, payouts

Everything is off until an admin switches it on in **Platform settings**, so deploying changes nothing for users:
- `hostPlan.required` off: anyone with KYC can host and list as before. On: hosts need complete tax details and an active plan; listings of hosts without one are hidden from guests and can't be booked. Can't be switched on until `FIELD_ENCRYPTION_KEY` is set.
- `tax.enabled` off: no GST, TDS or TCS anywhere, no invoice numbers. Can't be switched on until the company GSTIN is saved.

**Host plans** ([services/hostPlanOptions.js](services/hostPlanOptions.js)): the admin offers 1 to 8 plans (`hostPlan.plans`: name, optional description, price, length, on sale, at most one recommended). Plans differ only by price and length; all give the same hosting access. Every purchase is a `host_plan` subscription with the chosen plan's id (`planOptionId`), name, price and length copied onto it, so renaming, repricing or removing a plan never changes what was bought. While the plan is required, at least one plan must stay on sale. Settings saved before plans became a list have no `plans`: their single plan (`hostPlan.name/pricePaise/duration*`) is read as plan id `standard` until an admin saves the list; nothing is migrated.

**Per booking** ([services/pricing.service.js](services/pricing.service.js)): guest pays room + GST on the stay (5% up to ₹7,500 a night, 18% above, editable slabs). Commission (listing override → host override → default) is taken from the host's share, plus 18% GST on it, 0.1% TDS, and 0.5% TCS for GST-registered hosts. Unregistered host: the platform owes the stay GST (s.9(5)). Registered host: the stay GST is passed to them. The breakdown is fixed on the booking at order time; a cancellation or refund recomputes the host's share on what the guest still paid (`pricing.settlement`).

**Bookings**: a night can only be held by one confirmed booking (`BookingNight` unique index); a guest who pays for dates someone else confirmed first is refunded in full automatically. Confirm and cancel go through [services/bookingLifecycle.service.js](services/bookingLifecycle.service.js) from every path (app, webhook, admin), so refunds happen once.

**Payouts** ([services/earnings.service.js](services/earnings.service.js)): each confirmed booking creates a `HostEarning` line, due 24h after check-in (settings). Admins pay everything due to a host as one `Payout` (verified bank account required), transfer it, and record the bank UTR. The lines are claimed under a new payout id and added up before the `Payout` is saved, so no payout is ever stored with a wrong amount; if the server stops in between (or saving fails), the expiry job gives those lines back after 10 minutes, but only when no payout with that id exists (`releaseOrphanedLines`). Settling a refund on a booking (host's share, deductions, credit notes) holds a short per-booking lock (`Booking.settleLockUntil`), so the API and the webhook reporting one refund can't both add a deduction. A refund after payout becomes a negative line on the next payout. For a refund on the Payments page the admin must choose who pays (`bearer: host|platform`): a platform-paid (goodwill) refund leaves the host's share unchanged. New commission default is 0% until an admin sets the launch rate. Booking dates are `YYYY-MM-DD` calendar days, stored as UTC midnight of that day.

**Tax documents**: while tax is on, numbers are assigned per financial year (`SUB`, `STY`, `COM`, `CRN`) and invoices are printable pages ([services/invoiceDocument.service.js](services/invoiceDocument.service.js)). Monthly CSV reports: GST, TCS, TDS. A booking's credit notes cover whatever of its refund total isn't credited yet (stay) and the commission no longer charged (commission), so a refund sent again after a failure gets no second note. A failed refund that is never sent again leaves its credit note in place: the accountant decides how to reverse it.

**Before switching on, with your accountant**: confirm rates, SAC codes and invoice wording; GSTIN (and possibly registration in each state with listings); TAN; host terms; whether paying hosts from the platform account is acceptable under RBI's payment-aggregator rules.

**Tests**: `npm test` (unit, no database) and `npm run test:e2e` (real server against a throwaway MongoDB; first run downloads it).

## 7c. Reviews and KYC review

**Posting a review** (`POST /feedbacks/:listingId`, `PUT` to change it): only a guest whose stay at the listing is over (a `completed` booking, or a confirmed one whose check-out day has passed); never the listing's own host; rating a whole number 1–5; text optional, at most 1000 characters; one review per guest per listing. Errors: 403 `review_requires_stay`, 403 `own_listing`, 422 `invalid_rating`, 422 `review_too_long`, 404 `listing_not_found`. `GET /bookings/history` marks each previous trip with `canReview` (false for cancelled ones).

**Admin reviews**: `GET /admin/feedbacks` (filters `q`, `listing`, `reviewer`, `ratings`, `flag`=attention|no_stay|own_listing|low|no_text|reviewer_gone, `from`, `to`, `sort`) returns each review with its listing, reviewer, matching stay and flags; `GET /admin/feedbacks/summary`; `DELETE /admin/feedbacks/:id { reason }` keeps the review's text in the audit log.

**Admin KYC**: `GET /admin/kyc/:id` returns the review page (steps, Aadhaar/PAN details from DigiLocker, face comparison, automatic checks, duplicate Aadhaar, history). `POST /admin/kyc/:id/override { step: aadhaar|face, status: verified|failed, reason }` sets the flags hosting depends on. `POST /admin/kyc/:id/documents { reason }` returns the Aadhaar PDF/XML and PAN image links (audited).

**Before deploying these, check for duplicates** that would stop the new unique indexes from being created (run in the Mongo shell; each should return nothing):
```js
db.feedbacks.aggregate([{ $group: { _id: { u: "$user", l: "$listing" }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }])
db.payments.aggregate([{ $match: { razorpayPaymentId: { $type: "string" } } }, { $group: { _id: "$razorpayPaymentId", n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }])
```

### See also
- [RAZORPAY_API_EXAMPLES.md](RAZORPAY_API_EXAMPLES.md) — full curl examples for every endpoint.
- [RAZORPAY_KEYS_ROTATION.md](RAZORPAY_KEYS_ROTATION.md) — runbook for rotating keys without downtime.

---

## 8. Outstanding Items / Future Work

These are non-blocking but worth tracking:

- **Booking accept/reject admin routes** — controllers `acceptBooking` / `rejectBooking` exist but are not currently wired to admin routes. Admin can cancel via `/admin/bookings/:id/cancel`. If we want admin accept/reject, expose them.
- **Dashboard trends endpoint** (`GET /admin/dashboard/trends`) — not implemented yet; only overview counts are shipped.
- **Feedback hide flag** — `Feedback.isHidden` is not on the schema. If soft-moderation is needed, add it; right now admin can only hard-delete a feedback.
- **Existing listings migration** — `Listing.hostId` was previously a ref to `Admin`. Any pre-existing documents with admin IDs in `hostId` will fail to populate as User. Migrate or wipe before going live.
- **Host self-serve** — no host-facing endpoints to create / edit own listings. Today admins do this on behalf of hosts.
- **`GET /featured-areas`** is public but the controller reads `req.userId` for favourite enrichment, which is `undefined` for anonymous calls. Either authenticate this route or make the favourite lookup conditional.

---

## 9. Local Setup Quick Reference

```powershell
# install
npm install

# env (see your existing .env)
#   MONGO_URI=...
#   JWT_SECRET=...
#   PORT=9000
#   FRONTEND_URLS=https://admin.stayfinder.com,...

# seed an admin once
$env:SEED_ADMIN_EMAIL='admin@stayfinder.com'
$env:SEED_ADMIN_PASSWORD='SomeStrongPass!'
node scripts/seedSuperAdmin.js

# run
npm run dev
```

Hit `POST /api/v1/admin/login` with those credentials; use the returned `token` in `Authorization: Bearer …` for every `/api/v1/admin/*` call.
