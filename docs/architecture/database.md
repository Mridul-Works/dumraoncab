# Database architecture

Status: **Phase 1 built** (2026-12-16), not yet live. Sections 1 to 4 are the target design; section 0 is what Phase 1 actually ships and where it differs. The go-live steps are in section 6.

## 0. Phase 1: what is built

Phase 1 moves storage to Postgres **without changing the domain model or any page**. Every store module (`lib/store.ts`, `lib/vendors.ts`, `lib/fleet.ts`, `lib/journal.ts`, `lib/fares.ts`, `lib/company.ts`, `lib/driverTrips.ts`, `lib/driverAuth.ts`, `lib/adminAuth.ts`) keeps its exported functions and hands them to `lib/pg/*` when `STORAGE=postgres`. That keeps the change reviewable and makes rollback one env change.

| Piece | File |
|---|---|
| Schema (column comments name the TypeScript field each column holds) | [db/migrations/0001_init.sql](../../db/migrations/0001_init.sql) |
| Shared throttle counters (admin sign-in, driver SMS codes, website bookings) | [db/migrations/0002_rate_limits.sql](../../db/migrations/0002_rate_limits.sql), [lib/rateLimit.ts](../../lib/rateLimit.ts) (Postgres, else Redis, else memory) |
| Migration runner (dry run by default, `--apply` to write) | [scripts/db-migrate.mjs](../../scripts/db-migrate.mjs) |
| JSON/Redis to Postgres import (dry run by default) | [scripts/import-to-postgres.mjs](../../scripts/import-to-postgres.mjs) |
| Connection, transactions, row-mapping helpers | [lib/pg/client.ts](../../lib/pg/client.ts) |
| Postgres side of each store | `lib/pg/bookings.ts`, `vendors.ts`, `fleet.ts`, `journal.ts`, `settings.ts`, `driver.ts` |
| Backend switch and uploads (Neon Object Storage, Vercel Blob as fallback) | [lib/db.ts](../../lib/db.ts) |

Differences from the target design, on purpose:

| Target (sections 2 to 4) | Phase 1 | Why |
|---|---|---|
| Drizzle ORM | `postgres` (postgres.js) with plain SQL migrations | The repos map rows onto the existing TypeScript types anyway, so an ORM adds little; one small dependency, SQL anyone can review, works on Neon, Supabase or a VPS |
| `booking_offers` history table | `trips` holds the current offer/trip exactly like `Booking.trip`; `movedFrom` is three columns on `bookings` | Same model as today, zero UI change. Offer history is Phase 2 |
| `vehicles` with uuid ids + `fleet_listings` | One `vehicles` table, `kind` fleet/vendor, keeping today's ids (fleet slug or vendor car UUID) and the catalog columns | Existing URLs and links unchanged; still one real foreign key for "the car" |
| Fare tables | `fare_versions`: each publish appends the whole fares document | Price history and one-step rollback for free; fares are always read and published whole |
| Company columns | `company_profile`: one row, jsonb | A settings document read and written whole |
| Expense child tables | jsonb arrays on `trips` and `journal_entries` | Always read and written with their parent |
| `staff_users`, `audit_log`, `version` columns, `files` table, pagination, SQL analytics | Not yet | Phase 2 |

What Phase 1 already fixes: one booking/vendor/entry is locked per write instead of the whole collection (a driver's location ping no longer blocks the office); a database unique rule stops duplicate vendors per mobile and duplicate "Send to office" entries; foreign keys stop dangling links; the office approval paths no longer overwrite a driver's concurrent trip update; uploads move out of Redis into private Neon Object Storage, which branches with the database.

## 1. Why change storage

Today `lib/db.ts` stores every collection as **one JSON document**: a file in `data/` locally, or a single Upstash Redis key (`dc:json:<name>`) on Vercel. Uploads are files locally, or base64 strings in Redis.

That design was a sensible start, but the app has outgrown it:

| Problem | Where it shows up |
|---|---|
| Every write rewrites the whole collection under one lock | A driver location ping (every minute, per active trip) rewrites all bookings and blocks every admin save on bookings |
| Locks cover one file, business operations span several | `saveEntry` / `approveDriverEntry` write `journal.json` then `bookings.json`; a crash between leaves them out of step. Suspend-and-move and undo touch vendors and bookings in separate writes |
| Check-then-act outside the lock | Double vendor on double tap (driver sign-up), double journal entry on double "Send to office", accept vs decline overwrite, car double-booking in `createBooking`, OTP send counter lost |
| Stale whole-object overwrites | `approveDriverEntry` and the ask-to-fix paths copy `booking.trip` outside the lock and write it back ([journal-actions.ts:145](../../app/admin/journal-actions.ts#L145), 173, 186, 201), wiping a concurrent driver stage change or location |
| No referential integrity | Deleting a booking leaves `journal.bookingId` and `trip.entryId` dangling; removing a fare class can leave cars pointing at it; journal `carId` can be a fleet car or a vendor car with nothing saying which |
| No query engine | Lists, search, analytics and CSV exports load every record and filter in JS. Fine at hundreds of rows, slow and costly at tens of thousands |
| Files in Redis as base64 | ~33% size overhead, counts against Redis memory and request size, no CDN |
| No audit trail | No record of who changed a booking, journal entry or fare; vendor history is an embedded array |

## 2. Decisions

| Decision | Choice | Reason |
|---|---|---|
| System of record | **PostgreSQL** (Neon via the Vercel Marketplace; any Postgres 15+ works on a VPS) | Relational data with real relationships, transactions across tables, row locks, constraints, SQL aggregates for analytics. Neon gives serverless connections and cheap branches for dev and preview deploys |
| Access layer | **Drizzle ORM** + `drizzle-kit` migrations, `@neondatabase/serverless` driver | Typed, SQL-first, no runtime engine, works in serverless functions. Migrations are plain SQL files that can be reviewed |
| Files | **Object storage** (Neon Object Storage, S3-compatible and branched with the database; Vercel Blob or any S3 as alternatives). Public bucket for car photos and logo, private for vendor documents and trip photos | Keeps binaries out of the database; signed URLs for private files |
| Redis | Keep Upstash, but **only** for rate limits and short-lived counters (login throttle, OTP send limits, public booking POST limit) | These are TTL counters that must be shared across serverless instances; today they live in process memory and reset per instance |
| Static content | Stays in `lib/site.ts` (services, FAQs, testimonials, site routes text) | It is code-reviewed content, not operational data. Matches the project rule |
| Secrets | Session signing keys **only** from env (`ADMIN_SESSION_SECRET`, `DRIVER_SESSION_SECRET`) in production | Stop storing `admin-secret.json` / `driver-secret.json` in the data store |
| Primary keys | `uuid` (keep existing ids when importing). Human refs (`VN-0001`, `DC-XXXXXX`) are separate unique columns | Existing URLs and links keep working; refs become guaranteed unique (today `DC-` is derived and never checked) |
| Enums | `text` + `CHECK` constraint, not Postgres `ENUM` | Adding a status is a one-line migration; no `ALTER TYPE` lock issues |
| Money | `integer` whole rupees, columns suffixed `_inr`, `CHECK (>= 0)` | Matches how the business and the code work today (no paise anywhere). Switch to paise (`bigint`) only if GST invoices with paise are introduced |
| Times | `timestamptz` for instants. Pickup is `date` + `time` (IST wall clock, no zone) | A pickup at "04:30 on 3 Nov" is a local appointment, not an instant |
| Concurrency | `version integer` on edited rows; updates use `WHERE id = $1 AND version = $2` | Replaces the `updatedAt` compare in the admin drawer, vendor form, car form, company form, and makes it actually atomic |
| Column comments | Every column gets `COMMENT ON COLUMN` saying what it holds and when it is NULL | Team rule; also documents the model in the database itself |

## 3. Domain model

```mermaid
erDiagram
  vendors ||--o{ vehicles : owns
  vendors ||--o{ documents : "person docs"
  vehicles ||--o{ documents : "car docs"
  documents }o--|| files : file
  vehicles ||--o| fleet_listings : "public catalog (company cars)"
  fare_classes ||--o{ fleet_listings : priced_by
  bookings ||--o{ booking_offers : "offered to vendors"
  booking_offers }o--|| vendors : vendor
  booking_offers }o--|| vehicles : vehicle
  bookings ||--o| trips : "accepted run"
  trips ||--o{ trip_expenses : has
  bookings }o--o| vehicles : assigned
  bookings ||--o{ journal_entries : "closed by"
  journal_entries }o--|| vehicles : car
  journal_entries ||--o{ journal_expenses : has
  vehicles ||--o{ vehicle_service_items : checklist
  staff_users ||--o{ audit_log : actor
```

Key modelling choices:

1. **One `vehicles` table for company cars and vendor cars.** Today they are two unrelated shapes (fleet `Car` with a slug id, vendor cars embedded in the vendor), and journal `carId` points at either with nothing saying which; `carStatus` even matches them by number plate. One table, with `owner_vendor_id NULL` meaning company-owned, gives bookings and journal entries a single real foreign key. Public catalog fields (photo, fare class, shown, note, slug) move to `fleet_listings`, 1:1 with company vehicles.
2. **A vendor is the person who drives** (login = mobile). No separate driver table; this matches the app. Vendor cars become `vehicles` rows.
3. **Booking, offer, trip are split.** Today `booking.trip` holds offer state, execution state and payment state in one object, and `movedFrom` patches over reassignment. Instead:
   - `bookings`: the customer request and office-side state.
   - `booking_offers`: one row per offer to a vendor (offered, accepted, declined, expired, withdrawn). History of who was offered what, which today is lost. "Moved away" becomes an offer with status `withdrawn`.
   - `trips`: one row per booking for the accepted run (km, times, photos, collected, payment). Driver stage changes update only this row, so they never collide with admin edits to the booking.
4. **Embedded arrays become child tables** where they are queried or edited one item at a time (documents, expenses, service items, fare classes). Things only ever read and written whole stay `jsonb` (company `terms`, signup drafts).
5. **Audit log replaces `vendor.history`, `lastChange` and URL-param undo snapshots.**

## 4. Tables

Types are Postgres. Every table also has `created_at timestamptz not null default now()` and, where edited, `updated_at timestamptz` and `version integer not null default 1`; those are not repeated below.

### 4.1 People and access

**`staff_users`**: office logins (today one account from env).

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| email | citext unique not null | |
| name | text not null | |
| password_hash | text not null | scrypt, same parameters as `lib/adminAuth.ts` |
| role | text not null check in (`owner`,`staff`) | room for permissions later |
| disabled_at | timestamptz null | NULL = active |
| session_epoch | integer not null default 1 | bump to sign this user out everywhere (today logout cannot revoke a token) |

Phase 1 can seed one row from `ADMIN_EMAIL` / `ADMIN_PASSWORD`. It gives every change an actor id.

**`vendors`**: a driver, with or without their own car.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | existing ids kept |
| code | text unique not null | `VN-0001`, from a sequence (today computed in JS) |
| kind | text check in (`owner`,`driver`) | |
| source | text check in (`driver-app`,`admin`) | |
| status | text check in (`pending`,`approved`,`suspended`,`rejected`) | |
| name | text not null | |
| mobile | text **unique** not null | normalised 10 digits. Fixes the duplicate-vendor race |
| alt_mobile, email | text null | |
| whatsapp | boolean not null default true | |
| address_line, town, district, state, pin | text null | |
| lat, lng | numeric(9,6) null | |
| radius_km | smallint null | NULL = any distance |
| upi, pan | text null | PII, admin only |
| status_reason, status_message | text null | |
| status_changed_at | timestamptz null | |
| status_changed_by | uuid null FK staff_users | |
| suspended_until | date null | NULL with status `suspended` = indefinite |
| approved_at | timestamptz null | first approval only |
| available | boolean not null default false | from `driver-app.json` |
| seen_approved, settings_done | boolean not null default false | from `driver-app.json` |

Suspension expiry: today `live()` flips status on read. Keep a view/predicate `status = 'suspended' and suspended_until <= current_date` = effectively approved, plus a daily job that writes it, so reads and writes agree.

**`vendor_places`**: `(vendor_id FK, place text, primary key (vendor_id, place))`.

**`driver_signup_drafts`**: `mobile text PK, data jsonb not null, updated_at`. Transient form state; deleted in the same transaction that creates the vendor.

**`driver_devices`**: `mobile text PK, phone_id uuid not null, claimed_at timestamptz`. The "one phone at a time" claim.

**`otp_codes`**: `mobile text PK, code_hash text, expires_at timestamptz, tries smallint, sent_at timestamptz`. Verify does `UPDATE ... SET tries = tries + 1 WHERE mobile = $1 AND expires_at > now() AND tries < 3 RETURNING code_hash` in one statement. Send counters (5 per hour, 30 s cooldown) move to Redis with TTLs, which also fixes the lost-count race.

### 4.2 Vehicles and catalog

**`vehicles`**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| owner_vendor_id | uuid null FK vendors on delete restrict | NULL = company car |
| model | text not null | fleet `name` / vendor car `model` |
| plate | text null | uppercased, spaces removed. **Unique where not null**, which replaces plate matching in `carStatus` |
| type | text check in (`SUV`,`MUV`,`Compact SUV`,`Sedan`,`Hatchback`,`Tempo Traveller`,`Bus`,`Utility`) | union of today's two lists, see open question 3 |
| fuel | text check in (`Petrol`,`Diesel`,`CNG`,`Electric`) | |
| transmission | text null check in (`Manual`,`Automatic`) | |
| seats | smallint null | numeric; the public "7 seats" / "Cargo" label stays on the listing |
| year | smallint null | |
| odometer_km | integer null | last known reading |
| odometer_date | date null | |
| next_service_km | integer null | |
| next_service_date | date null | |
| verified | boolean not null default true | |
| archived_at | timestamptz null | soft delete; NULL = in use. Old bookings and journal entries keep their link (today they show "Removed car") |

Partial index: `(owner_vendor_id) where archived_at is null`. A check limits a vendor to 10 active vehicles in application code (count under lock), not in SQL.

**`fleet_listings`**: public catalog card for a company vehicle.

| Column | Type | Notes |
|---|---|---|
| vehicle_id | uuid PK FK vehicles | must be a company car (enforced in code) |
| slug | text unique not null | existing fleet ids (`scorpio-vlx`), used in URLs |
| seats_label | text | "7 seats", "Cargo" |
| fare_class_id | uuid null FK fare_classes **on delete set null** | NULL = "On request". Fixes cars left on a removed class |
| image_file_id | uuid null FK files, or `image_url text` | Cloudinary URLs stay as `image_url` |
| note | text | |
| shown | boolean not null default true | |
| sort_order | smallint | |

**`vehicle_service_items`**: `(vehicle_id FK, item text, primary key (vehicle_id, item))`. From `service-items.json`.

**`vehicle_handover_photos`**: `(vehicle_id, side text check in (front,back,left,right), file_id FK files, taken_at, primary key (vehicle_id, side))`. From `driver-app.json` `carPhotos`.

**Fares** (today one `fares.json` document):

- `fare_classes`: `id uuid PK, slug unique, name citext unique, rate_inr_per_km integer check (rate > 0), sort_order`.
- `hourly_packages`: `id, slug unique, name, includes text, price_inr integer check (> 0), sort_order`.
- `route_fares`: `slug text PK, from_place, to_place, km integer null, from_price_inr integer null, is_custom boolean, removed_at timestamptz null`. Site routes keep their text in `lib/site.ts`; custom routes carry their own from/to/km here.
- `fare_extras`: `id, label, value, sort_order`.
- `fare_settings`: single row (`id boolean PK default true check (id)`), `night_allowance_inr integer`.

Publishing fares becomes one transaction (classes, packages, routes, extras, and moving cars off removed classes), then `updateTag("catalog")` as today.

**`company_profile`**: single row. Columns for name, legal_name, short_name, tagline, phone, phone_display, whatsapp, email, website, address fields, gstin, pan, upi, bank_account, hours, flags (`whatsapp_same`, `open_24`, `show_gstin`, `upi_qr` as booleans), `logo_file_id`. `alt_phones jsonb`, `terms jsonb` (string array), read and written whole. `version` fixes the lost update between two admins editing different fields.

### 4.3 Bookings and trips

**`bookings`**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| ref | text unique not null | `DC-XXXXXX`, generated and checked for uniqueness |
| status | text check in (`new`,`contacted`,`confirmed`,`completed`,`cancelled`) | |
| source | text check in (`hero-widget`,`booking-form`,`admin`) | |
| service | text not null | free text today |
| customer_name | text not null | |
| customer_phone | text not null | display format |
| customer_phone_digits | text generated always as (last 10 digits) stored | search and past-customer lookup |
| pickup_place | text not null | |
| drop_place | text null | NULL = local |
| pickup_date | date null | IST |
| pickup_time | time null | IST |
| people | smallint null | |
| car_wanted | text | what the customer asked for (free text) |
| vehicle_id | uuid null FK vehicles on delete restrict | assigned car (company or vendor) |
| vendor_id | uuid null FK vendors | set when a vendor's offer is accepted or pending |
| driver_name, driver_mobile | text null | **snapshot** at assignment, kept for history |
| quote_inr | integer null check (>= 0) | typed by staff |
| customer_notes | text | max 500 in app |
| admin_note | text | max 1000 in app |
| cancel_reason | text null | required when status = cancelled (`CHECK (status <> 'cancelled' or cancel_reason is not null)`) |
| created_by | uuid null FK staff_users | NULL = public website |
| deleted_at | timestamptz null | replaces hard delete so journal links never dangle |

Indexes: `(status, pickup_date)`, `(created_at desc)`, `(pickup_date, pickup_time)`, `(vendor_id) where vendor_id is not null`, `(vehicle_id, pickup_date)`, `(customer_phone_digits)`, plus a `pg_trgm` GIN index over `customer_name || pickup_place || drop_place || admin_note` for the bookings search and Ctrl+K.

Double booking: `createBooking` and `assignBooking` run in a transaction that takes `SELECT ... FOR UPDATE` on the `vehicles` row, re-runs the busy check, then writes. An exclusion constraint is not possible yet because bookings have no end time (see open question 2).

**`booking_offers`**: one per offer to a vendor.

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| booking_id | uuid FK bookings on delete cascade | |
| vendor_id | uuid FK vendors | |
| vehicle_id | uuid FK vehicles | |
| status | text check in (`offered`,`accepted`,`declined`,`expired`,`withdrawn`) | |
| offered_at | timestamptz not null | |
| expires_at | timestamptz not null | offered_at + 10 min |
| answered_at | timestamptz null | |
| decline_reason | text null | |
| withdrawn_at | timestamptz null | the office moved it ("moved away") |
| withdrawn_seen_at | timestamptz null | the driver's app has shown the notice |
| offered_by | uuid null FK staff_users | |

**Unique partial index `(booking_id) where status in ('offered','accepted')`**: a booking has at most one live offer. Accept is `UPDATE booking_offers SET status='accepted', answered_at=now() WHERE id=$1 AND status='offered' AND expires_at > now() RETURNING *`: exactly one of accept or decline wins, and late accepts fail. Fixes the accept/decline race and the unenforced deadline.

**`trips`**: execution of the accepted offer.

| Column | Type | Notes |
|---|---|---|
| booking_id | uuid PK FK bookings | |
| offer_id | uuid FK booking_offers | NULL for company cars driven by staff drivers |
| stage | text check in (`accepted`,`to-pickup`,`waiting`,`on-trip`,`ended`,`paid`) | |
| start_km, end_km | integer null | `CHECK (end_km is null or end_km > start_km)` |
| start_photo_id, end_photo_id | uuid null FK files | |
| started_at, arrived_at, boarded_at, no_show_at, ended_at, paid_at | timestamptz null | |
| whatsapp_at | timestamptz null | |
| collected_inr | integer null | from the customer |
| payment_method | text null check in (`cash`,`upi`,`office`) | |
| driver_share_inr | integer null | set by staff |
| meter_confirmed | boolean | |
| location_lat, location_lng | numeric(9,6) null | **latest only**, no history (privacy and volume) |
| location_at | timestamptz null | |
| location_off | boolean | |
| sent_to_office_at | timestamptz null | |
| office_approved | boolean null | |
| office_note | text null | |
| cash_handed_over_at | timestamptz null | |
| cancel_seen_at | timestamptz null | |

Every stage change is `UPDATE trips SET stage = $next, ... WHERE booking_id = $1 AND stage = $expected`. Zero rows updated = someone else moved it; tell the driver to refresh. Location pings update three columns on one row and lock nothing else.

**`trip_expenses`**: `id, booking_id FK trips, kind text, amount_inr integer, note, receipt_file_id FK files, spent_at`.

### 4.4 Daily journal

**`journal_entries`**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| entry_date | date not null | IST |
| vehicle_id | uuid not null FK vehicles | one real FK instead of "fleet or vendor car id" |
| vendor_id | uuid null FK vendors | driver entries |
| booking_id | uuid null FK bookings | |
| source | text check in (`staff`,`driver`) | |
| status | text null check in (`submitted`,`fix`,`approved`) | `CHECK ((source = 'driver') = (status is not null))` |
| customer, phone, from_place, to_place, driver_name | text | snapshots |
| pickup_time | time null | |
| round_trip | boolean | |
| km, route_km | integer null | |
| odo_start, odo_end | integer null | |
| odo_start_photo_id, odo_end_photo_id | uuid null FK files | |
| started_at, ended_at | timestamptz null | |
| fare_inr, fuel_inr, driver_cut_inr | integer not null check (>= 0) | |
| net_inr | integer generated always as (fare_inr - fuel_inr - driver_cut_inr) stored | one definition of net, used by journal, analytics and CSV |
| payment_method | text null check in (`upi`,`cash`) | |
| payment_amount_inr | integer null | |
| payment_to | text null | |
| payment_received | boolean null | |
| payment_at | timestamptz null | |
| fix_reason | text null check in (`receipt`,`meter`,`other`) | |
| fix_note, fix_item | text null | |
| submitted_at, reviewed_at | timestamptz null | |
| reviewed_by | uuid null FK staff_users | |
| note | text | |
| deleted_at | timestamptz null | soft delete; a scheduled job purges rows older than 1 hour, as today |

Indexes: `(entry_date desc, created_at desc) where deleted_at is null`, `(vehicle_id, entry_date)`, `(vendor_id, entry_date)`, `(status) where source = 'driver'`.

**Unique partial index `(booking_id) where source = 'driver' and deleted_at is null`**: fixes the double "Send to office". Whether staff may log several entries for one booking is open question 4.

Approving a driver entry is one transaction: update `journal_entries.status`, update `trips.office_approved` (only that column, never the whole trip), and close the booking. That removes both the cross-file inconsistency and the stale trip overwrite.

**`journal_expenses`**: `id, entry_id FK on delete cascade, kind, place, amount_inr, receipt_file_id, spent_at`.

### 4.5 Files

**`files`**

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| bucket | text check in (`public`,`private`) | car photos and logo are public; vendor docs and trip photos are private |
| storage_key | text unique not null | object key, today's `<uuid>.<ext>` |
| content_type | text check in (`image/jpeg`,`image/png`,`image/webp`,`application/pdf`) | |
| size_bytes | integer | |
| original_name | text null | max 120 |
| uploaded_by_staff | uuid null FK staff_users | |
| uploaded_by_vendor | uuid null FK vendors | |
| orphaned_at | timestamptz null | set when no row references it any more; a job deletes the object after 7 days. Today replaced photos and logos are never deleted |

Magic-byte checks and size limits stay in `lib/vendorDocs.ts` and the upload actions. Private files are served through the existing admin route, which now streams from storage (or redirects to a short-lived signed URL).

**`documents`**: vendor and vehicle documents (today `docs[]` arrays).

| Column | Type | Notes |
|---|---|---|
| id | uuid PK | |
| vendor_id | uuid null FK vendors on delete cascade | person documents |
| vehicle_id | uuid null FK vehicles on delete cascade | car documents |
| kind | text check in (`photo`,`aadhaar`,`licence`,`pan`,`rc`,`insurance`,`permit`,`puc`) | |
| status | text check in (`missing`,`review`,`verified`,`reupload`) | |
| file_id, file_back_id | uuid null FK files | back side for Aadhaar |
| number | text null | Aadhaar keeps **last 4 digits only**, as today |
| valid_till | date null | |
| note, staff_note, reupload_reason | text null | |
| uploaded_at, asked_at, reviewed_at | timestamptz null | |
| reviewed_by | uuid null FK staff_users | |

Constraints: `CHECK (num_nonnulls(vendor_id, vehicle_id) = 1)`. Unique `(vendor_id, kind)` and `(vehicle_id, kind)`. Index on `(valid_till) where status = 'verified'` for the expiring-soon list.

### 4.6 Audit

**`audit_log`**: `id bigserial, at timestamptz, actor_type text check in (staff,vendor,system,public), actor_id uuid null, entity text, entity_id uuid, action text, before jsonb, after jsonb`. Index `(entity, entity_id, at desc)`.

Written in the same transaction as the change. It replaces `vendor.history`, powers undo (read the last `before`), and answers "who changed this booking". Append-only; the app's database role gets no UPDATE or DELETE on it.

## 5. How the app talks to it

- **Keep the `lib/*` function signatures.** `listBookings`, `updateBooking`, `getVendor`, `getCatalog`, `addDriverEntry` and the rest keep their names and return the same TypeScript types. Only their bodies change, so pages, actions and components do not move in the first cut. `lib/db.ts` keeps the backend switch plus `putUpload` / `getUpload` / `removeUpload` over object storage.
- **Transactions for multi-step actions** (Phase 2; Phase 1 locks per step, see section 6): create booking (busy check plus insert), assign, suspend and move bookings, undo, approve driver entry, send to office, publish fares, driver sign-up submit.
- **Push filters into SQL:** booking list (status, source, date range, search, sort, plus `LIMIT`/cursor pagination), journal ranges, CSV exports streamed by date range, Ctrl+K search via the trigram index.
- **Analytics in SQL:** `computeReport` becomes a few `GROUP BY` queries (by day or month, route, vehicle, vendor, cancel reason) over `journal_entries` and `bookings`, using `net_inr`. At this business's volume (tens of bookings a day) plain indexed queries are enough; add a materialised daily rollup only if reports get slow.
- **Caching stays as is:** the public catalog keeps `unstable_cache` with the `catalog` tag and `updateTag` on publish.
- **Connections:** Neon's pooled connection string for serverless functions, the direct one for migrations only.

## 6. Going live (runbook)

Environment variables (Vercel, Settings, Environment Variables, or `.env.local` locally):

| Variable | Set by | Purpose |
|---|---|---|
| `DATABASE_URL` | Neon integration | Pooled connection, used by the app |
| `DATABASE_URL_UNPOOLED` | Neon integration | Direct connection, used by the migration and import scripts |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`, `AWS_REGION` | Neon integration (Object Storage) | Uploads, in a private bucket `dumraoncab-files` (change with `FILES_BUCKET`), created on first use. Only used once `STORAGE=postgres` is set, so they change nothing on the live site before that. `BLOB_READ_WRITE_TOKEN` (Vercel Blob) is used only when these are absent |
| `STORAGE=postgres` | You, **last** | Switches data and uploads to Postgres and Neon Object Storage. Without it the app keeps using JSON/Redis even when `DATABASE_URL` is set, so connecting Neon cannot empty the live site |
| `SAVES_PAUSED=1` | You, during the switch only | Every save (admin, website bookings, driver app, uploads, sign-in codes) shows "Saving is paused for a few minutes" while pages keep loading |
| `ADMIN_SESSION_SECRET`, `DRIVER_SESSION_SECRET` | You | Session signing keys. Set them: otherwise a generated key is stored in the database, and anyone who can read the database could forge a sign-in |
| `DRIVER_DEMO_SHORTCUT=off` | You | Turns off the "111" demo sign-in before real drivers use the app; also leave `DRIVER_DEMO_CODE` unset |
| `PG_POOL_MAX` | Optional | Connections per server instance, default 5 |
| `DRIVER_OTP_HOURLY_CAP` | Optional | Most driver sign-in SMS the whole site sends per hour, default 100 (guards against SMS-cost abuse). Each address is also limited to 10 an hour |

Add these two lines to `package.json` `scripts` (they load `.env.local` like the `seed` script):

```json
"db:migrate": "node --env-file-if-exists=.env.local scripts/db-migrate.mjs",
"db:import": "node --env-file-if-exists=.env.local scripts/import-to-postgres.mjs"
```

Steps:

1. **Deploy this code with `STORAGE` unset.** Nothing changes: the Postgres code only connects once switched on.
2. **Create the database (done).** Neon is connected through the Vercel Marketplace; it set the database and Object Storage variables. In Neon create a `dev` branch and put that branch's variables (database URLs and `AWS_*`) in `.env.local`. Files on a branch are a copy-on-write copy of the parent's, so testing never touches live files.
3. **Create the tables on the branch:** `npm run db:migrate` lists what would run and changes nothing; `npm run db:migrate -- --apply` creates them (`db/migrations/0001_init.sql`, then `0002_rate_limits.sql`). To start over on a branch, delete the branch and create a new one.
4. **Dry-run the import:** `npm run db:import` reads the current data (Redis if the KV variables are in `.env.local`, else `data/`) and prints row counts and every problem, without writing anything. Fix blocking problems (duplicate vendor mobiles, two driver entries for one booking, impossible dates) in the admin; fixable ones (links to deleted cars, vendors or bookings) are handled and listed.
5. **Import into the branch:** `npm run db:import -- --apply`. It refuses a database that already has rows.
6. **Test on the branch** with `STORAGE=postgres` in `.env.local`: bookings list and drawer, a website booking, assign to a vendor, the driver app (sign in, accept, start, end, collect, send to office), Diary approve and ask-to-fix, fares publish, company save, vendor approve and suspend, photo and document uploads.
7. **Switch production** in a quiet hour:
   1. Set `SAVES_PAUSED=1` in Vercel and redeploy. From now on nothing is written to the old store.
   2. Point `.env.local` at the Neon **main** branch (its database URLs and `AWS_*` variables), then run steps 3 to 5 against it. The import copies every photo and document into the bucket.
   3. Set `STORAGE=postgres`, remove `SAVES_PAUSED`, redeploy.
   4. Check row counts and the dashboard and analytics totals against the old numbers.
8. **Rollback:** remove `STORAGE` and redeploy. Anything saved after the switch is then missing from the old store, so decide within the first hour.
9. **After 30 days:** delete the Upstash Redis data; in Phase 2 remove the JSON/Redis store code.

Phase 1 multi-step actions (save a Diary entry and complete its booking, approve a driver entry, suspend and move bookings) still commit step by step: each step is atomic and guarded, so a failure part-way leaves a partial change but no corruption. One transaction per action is Phase 2.

## 7. Phase 2

In rough order of value: `staff_users` with per-person logins and `audit_log`; `version` columns for optimistic locking on every edit form; server-side pagination and filters for bookings and journal (stop loading every row); analytics as SQL aggregates; `booking_offers` history; scheduled jobs for suspension expiry and purging deleted journal entries and old OTP rows; client-side photo compression before upload.

## 8. Open questions (answers change the schema)

1. **Hosting:** stay on Vercel (Neon database + Neon Object Storage, as built) or move to a VPS (self-hosted Postgres + R2/S3)? The schema is the same; drivers and file storage differ.
2. **Trip end time:** should bookings carry an expected duration or return date? Then a Postgres exclusion constraint can make double-booking a vehicle impossible, instead of relying on a locked check in code.
3. **Car types:** the public fleet uses SUV / MUV / Compact SUV / Hatchback / Utility, and the driver app uses SUV / MUV / Sedan / Hatchback / Tempo Traveller / Bus. Merge into one list (as proposed) or keep separate?
4. **Journal entries per booking:** may staff log more than one entry for the same booking (for example, a multi-day hire)? If not, make the unique index cover staff entries too.
5. **Staff accounts:** more than one office login soon? If yes, build `staff_users` in phase 1 with per-user passwords; if no, seed one row from env and keep the current login.
6. **Tolls and parking in revenue:** analytics counts fare only, while the payment amount includes tolls and parking. Decide which one "revenue" means before the SQL reports are written.
7. **Vendor approval rule:** the code approves when the required person documents are uploaded, but the comment in `lib/vendorTypes.ts` says they must be verified. Which one is right? This decides whether a database check is worth adding.
8. **Retention:** how long should OTP rows, audit log rows, trip locations and cancelled bookings be kept?
