-- 0001_init: first Postgres schema for Dumraon Cab.
--
-- Phase 1 of docs/architecture/database.md: same domain model as the JSON
-- stores (lib/*Types.ts), held in real tables with row locks, foreign keys and
-- the unique rules that close the double-submit bugs. Column comments name the
-- TypeScript field each column holds; lib/pg/* and scripts/import-to-postgres.mjs
-- map rows to those types.
--
-- Conventions
--   * Instants are timestamptz (app reads/writes ISO strings).
--   * Pickup/journal days are `date` (IST calendar day), times are `time` (IST wall clock).
--   * Money is integer whole rupees. Distances and odometer readings are integer km.
--   * NULL in an optional column = the TypeScript field is absent (undefined).
--   * Lists read and written whole (expenses, places, history) are jsonb arrays.
--   * Applied by scripts/db-migrate.mjs inside one transaction (no begin/commit here).


/* ------------------------------------------------------------------ vendors */

create table vendors (
  id              uuid primary key,
  code            text unique,
  created_at      timestamptz not null,
  updated_at      timestamptz,
  source          text not null check (source in ('driver-app', 'admin')),
  kind            text not null check (kind in ('owner', 'driver')),
  status          text not null check (status in ('pending', 'approved', 'suspended', 'rejected')),
  name            text not null,
  mobile          text not null,
  mobile_digits   text generated always as (right(regexp_replace(mobile, '\D', '', 'g'), 10)) stored,
  alt_mobile      text,
  email           text,
  whatsapp        boolean,
  address         jsonb check (address is null or jsonb_typeof(address) = 'object'),
  radius_km       smallint check (radius_km is null or radius_km > 0),
  radius_any      boolean not null default false,
  places          jsonb not null default '[]' check (jsonb_typeof(places) = 'array'),
  upi             text,
  pan             text,
  rating          real,
  trips           integer,
  earned          integer,
  status_reason   text,
  status_message  text,
  status_at       timestamptz,
  status_by       text,
  suspended_until date,
  approved_at     timestamptz,
  history         jsonb not null default '[]' check (jsonb_typeof(history) = 'array'),
  last_change     jsonb check (last_change is null or jsonb_typeof(last_change) = 'object')
);

-- One vendor per mobile number: stops a double tap on the driver app's Submit
-- from creating two vendors.
create unique index vendors_mobile_digits_key on vendors (mobile_digits);
create index vendors_status_idx on vendors (status);

comment on table vendors is 'Vendor (lib/vendorTypes.ts): a driver who runs trips, with or without their own car. Login for the driver app is the mobile number.';
comment on column vendors.id is 'Vendor.id: random UUID.';
comment on column vendors.code is 'Vendor.code: staff reference like VN-0013. NULL for vendors created before codes existed.';
comment on column vendors.created_at is 'Vendor.createdAt: when the vendor was created.';
comment on column vendors.updated_at is 'Vendor.updatedAt: last change. NULL if never edited.';
comment on column vendors.source is 'Vendor.source: driver-app (signed up in /driver) or admin (added by staff).';
comment on column vendors.kind is 'Vendor.kind: owner (brings a car) or driver (drives company or other cars).';
comment on column vendors.status is 'Vendor.status: pending, approved, suspended or rejected. A suspension past suspended_until reads as approved.';
comment on column vendors.name is 'Vendor.name: full name.';
comment on column vendors.mobile is 'Vendor.mobile: display format "+91 79922 95575".';
comment on column vendors.mobile_digits is 'Last 10 digits of mobile, generated. Unique: one vendor per number, and the driver-app login lookup.';
comment on column vendors.alt_mobile is 'Vendor.altMobile: second number. NULL if none.';
comment on column vendors.email is 'Vendor.email. NULL if none.';
comment on column vendors.whatsapp is 'Vendor.whatsapp: mobile is on WhatsApp. NULL if never asked.';
comment on column vendors.address is 'Vendor.address: {line, town, district, state, pin, lat?, lng?}. NULL if not added.';
comment on column vendors.radius_km is 'Vendor.radiusKm: how far they travel, in km. NULL when not set or when radius_any is true.';
comment on column vendors.radius_any is 'True when Vendor.radiusKm is null ("any distance"). False when a radius is set or it was never chosen.';
comment on column vendors.places is 'Vendor.places: WorkPlace[] ({name, km?, home?, onRequest?}). Empty array if none.';
comment on column vendors.upi is 'Vendor.upi: UPI id for payouts. Staff only. NULL if not given.';
comment on column vendors.pan is 'Vendor.pan: PAN number. Staff only. NULL if not given.';
comment on column vendors.rating is 'Vendor.rating. NULL if no rating yet.';
comment on column vendors.trips is 'Vendor.trips: trip count shown on the profile. NULL if not tracked.';
comment on column vendors.earned is 'Vendor.earned: rupees earned, shown on the profile. NULL if not tracked.';
comment on column vendors.status_reason is 'Vendor.statusReason: why rejected or suspended. NULL otherwise.';
comment on column vendors.status_message is 'Vendor.statusMessage: message sent to the vendor with a reject or suspend. NULL otherwise.';
comment on column vendors.status_at is 'Vendor.statusAt: when the current status was set. NULL for vendors never reviewed.';
comment on column vendors.status_by is 'Vendor.statusBy: staff email that set the current status. NULL if never reviewed.';
comment on column vendors.suspended_until is 'Vendor.suspendedUntil: last day of a timed suspension (IST). NULL when not suspended, or suspended until staff reactivate.';
comment on column vendors.approved_at is 'Vendor.approvedAt: first approval. NULL if never approved.';
comment on column vendors.history is 'Vendor.history: VendorEvent[] ({at, text, by?}), oldest first. Empty array if none.';
comment on column vendors.last_change is 'Vendor.lastChange: snapshot used by the admin Undo toast after approve, reject or suspend. NULL when there is nothing to undo.';

/* ----------------------------------------------------------------- vehicles */

-- Company fleet cars (lib/catalogTypes.ts Car) and vendor cars (VendorCar) in
-- one table, so bookings and journal entries have one real foreign key for
-- "the car". Removing a car archives it: old bookings and entries keep the link.
create table vehicles (
  id                text primary key,
  kind              text not null check (kind in ('fleet', 'vendor')),
  owner_vendor_id   uuid references vendors (id) on delete set null,
  position          integer not null default 0,
  name              text not null,
  number            text not null default '',
  type              text not null,
  fuel              text not null default '',
  seats             text,
  transmission      text,
  fare_class        text,
  image             text,
  note              text,
  shown             boolean,
  verified          boolean,
  odometer_km       integer check (odometer_km is null or odometer_km >= 0),
  odometer_date     date,
  next_service_km   integer check (next_service_km is null or next_service_km >= 0),
  next_service_date date,
  updated_by        text,
  seat_count        smallint check (seat_count is null or seat_count >= 0),
  year              smallint,
  created_at        timestamptz,
  updated_at        timestamptz,
  archived_at       timestamptz,
  check (kind = 'vendor' or type in ('SUV', 'MUV', 'Compact SUV', 'Hatchback', 'Utility')),
  check (kind = 'fleet' or owner_vendor_id is not null or archived_at is not null)
);

create index vehicles_owner_idx on vehicles (owner_vendor_id, position) where archived_at is null;
create index vehicles_fleet_idx on vehicles (position) where kind = 'fleet' and archived_at is null;

comment on table vehicles is 'Every car: company fleet cars (kind fleet, Car in lib/catalogTypes.ts) and vendor cars (kind vendor, VendorCar in lib/vendorTypes.ts).';
comment on column vehicles.id is 'Car.id (URL slug such as scorpio-vlx) for fleet cars, VendorCar.id (UUID) for vendor cars.';
comment on column vehicles.kind is 'fleet = owned by the company and listed on the site; vendor = belongs to a vendor.';
comment on column vehicles.owner_vendor_id is 'Vendor who owns a vendor car. NULL for fleet cars, and for vendor cars archived because their vendor was deleted.';
comment on column vehicles.position is 'Order in the fleet list or in the vendor''s cars list, from 0.';
comment on column vehicles.name is 'Car.name (fleet, e.g. "Scorpio VLX") or VendorCar.model (vendor, e.g. "Mahindra Scorpio N").';
comment on column vehicles.number is 'Registration plate, e.g. "BR 44 AB 1234". Empty string when not entered.';
comment on column vehicles.type is 'Car.type (fleet: SUV, MUV, Compact SUV, Hatchback, Utility) or VendorCar.type (vendor: free text such as Sedan, Tempo Traveller).';
comment on column vehicles.fuel is 'Car.fuel / VendorCar.fuel, e.g. Diesel. Empty string when not entered.';
comment on column vehicles.seats is 'Car.seats: seat label on the public card, e.g. "7 seats" or "Cargo". NULL for vendor cars.';
comment on column vehicles.transmission is 'Car.transmission, e.g. Manual. NULL for vendor cars.';
comment on column vehicles.fare_class is 'Car.fareClass: FareClass id from the published fares. NULL = "On request" (Car.fareClass ""), and for vendor cars.';
comment on column vehicles.image is 'Car.image: Cloudinary URL or /uploads/<file>. NULL for vendor cars.';
comment on column vehicles.note is 'Car.note: one-liner on the public car card. NULL for vendor cars.';
comment on column vehicles.shown is 'Car.shown: listed on the public site. NULL for vendor cars.';
comment on column vehicles.verified is 'Car.verified: "Verified, own fleet" tag on the public card. NULL = not set (shown as verified); always NULL for vendor cars.';
comment on column vehicles.odometer_km is 'Car.odometerKm: last odometer reading. NULL if never recorded.';
comment on column vehicles.odometer_date is 'Car.odometerDate: day of odometer_km. NULL if never recorded.';
comment on column vehicles.next_service_km is 'Car.nextServiceKm: service due at this reading. NULL if not set.';
comment on column vehicles.next_service_date is 'Car.nextServiceDate: service due on this day. NULL if not set.';
comment on column vehicles.updated_by is 'Car.updatedBy: admin email of the last fleet-form save. NULL if never saved from the form.';
comment on column vehicles.seat_count is 'VendorCar.seats: number of seats. NULL for fleet cars.';
comment on column vehicles.year is 'VendorCar.year: model year. NULL for fleet cars.';
comment on column vehicles.created_at is 'Car.createdAt. NULL for seed cars and vendor cars (VendorCar has no timestamp).';
comment on column vehicles.updated_at is 'Car.updatedAt. NULL if never edited.';
comment on column vehicles.archived_at is 'When the car was removed (fleet delete, removed from a vendor, or vendor deleted). NULL = in use. Archived cars are hidden but keep old bookings and journal entries linked.';

/* ------------------------------------------------------------ vendor_docs */

create table vendor_docs (
  id             bigint generated always as identity primary key,
  vendor_id      uuid references vendors (id) on delete cascade,
  vehicle_id     text references vehicles (id) on delete cascade,
  position       smallint not null,
  kind           text not null check (kind in ('photo', 'aadhaar', 'licence', 'pan', 'rc', 'insurance', 'permit', 'puc')),
  status         text not null check (status in ('missing', 'review', 'verified', 'reupload')),
  file           text,
  file_name      text,
  size_kb        integer,
  number         text,
  valid_till     date,
  note           text,
  reason         text,
  uploaded_at    timestamptz,
  file_back      text,
  file_back_name text,
  staff_note     text,
  asked_at       timestamptz,
  reviewed_at    timestamptz,
  check (num_nonnulls(vendor_id, vehicle_id) = 1)
);

create unique index vendor_docs_person_key on vendor_docs (vendor_id, kind) where vendor_id is not null;
create unique index vendor_docs_car_key on vendor_docs (vehicle_id, kind) where vehicle_id is not null;
create index vendor_docs_valid_till_idx on vendor_docs (valid_till) where valid_till is not null;

comment on table vendor_docs is 'VendorDoc (lib/vendorTypes.ts): a person document (Vendor.docs) or a car document (VendorCar.docs).';
comment on column vendor_docs.id is 'Row id. VendorDoc has no id of its own.';
comment on column vendor_docs.vendor_id is 'Vendor this person document belongs to. NULL for car documents.';
comment on column vendor_docs.vehicle_id is 'Vendor car this car document belongs to. NULL for person documents.';
comment on column vendor_docs.position is 'Order in the docs array, from 0.';
comment on column vendor_docs.kind is 'VendorDoc.kind: person (photo, aadhaar, licence, pan) or car (rc, insurance, permit, puc).';
comment on column vendor_docs.status is 'VendorDoc.status: missing, review (needs staff check), verified or reupload (staff asked again).';
comment on column vendor_docs.file is 'VendorDoc.file: private upload name in vendor-docs, served to staff only. NULL if not uploaded.';
comment on column vendor_docs.file_name is 'VendorDoc.fileName: original file name. NULL if not uploaded.';
comment on column vendor_docs.size_kb is 'VendorDoc.sizeKb. NULL if not uploaded.';
comment on column vendor_docs.number is 'VendorDoc.number: document number. Aadhaar keeps the last 4 digits only. NULL if not entered.';
comment on column vendor_docs.valid_till is 'VendorDoc.validTill: expiry day. NULL if the document does not expire or it was not entered.';
comment on column vendor_docs.note is 'VendorDoc.note: detail line, e.g. insurer name. NULL if none.';
comment on column vendor_docs.reason is 'VendorDoc.reason: why staff asked for a re-upload. NULL otherwise.';
comment on column vendor_docs.uploaded_at is 'VendorDoc.uploadedAt. NULL if not uploaded.';
comment on column vendor_docs.file_back is 'VendorDoc.fileBack: second side (Aadhaar back). NULL if none.';
comment on column vendor_docs.file_back_name is 'VendorDoc.fileBackName. NULL if none.';
comment on column vendor_docs.staff_note is 'VendorDoc.staffNote: note for the team, staff only. NULL if none.';
comment on column vendor_docs.asked_at is 'VendorDoc.askedAt: when staff asked for a re-upload. NULL otherwise.';
comment on column vendor_docs.reviewed_at is 'VendorDoc.reviewedAt: when staff marked it verified. NULL if not reviewed.';

/* ----------------------------------------------------------------- bookings */

create table bookings (
  id                   uuid primary key,
  created_at           timestamptz not null,
  updated_at           timestamptz,
  status               text not null check (status in ('new', 'contacted', 'confirmed', 'completed', 'cancelled')),
  source               text not null check (source in ('hero-widget', 'booking-form', 'admin')),
  service              text not null default '',
  name                 text not null default '',
  phone                text not null default '',
  phone_digits         text generated always as (right(regexp_replace(phone, '\D', '', 'g'), 10)) stored,
  from_place           text not null default '',
  to_place             text not null default '',
  pickup_date          date,
  pickup_time          time,
  car                  text not null default '',
  notes                text not null default '',
  admin_note           text,
  quote                integer check (quote is null or quote >= 0),
  people               smallint check (people is null or people >= 0),
  car_id               text references vehicles (id),
  vendor_id            uuid references vendors (id) on delete set null,
  vendor_car_id        text references vehicles (id),
  driver_name          text,
  driver_mobile        text,
  cancel_reason        text,
  moved_from_vendor_id uuid references vendors (id) on delete set null,
  moved_from_at        timestamptz,
  moved_from_seen      boolean
);

create index bookings_created_idx on bookings (created_at desc);
create index bookings_pickup_idx on bookings (pickup_date, pickup_time);
create index bookings_status_idx on bookings (status, pickup_date);
create index bookings_vendor_idx on bookings (vendor_id) where vendor_id is not null;
create index bookings_moved_from_idx on bookings (moved_from_vendor_id) where moved_from_vendor_id is not null;
create index bookings_car_idx on bookings (car_id, pickup_date) where car_id is not null;
create index bookings_vendor_car_idx on bookings (vendor_car_id, pickup_date) where vendor_car_id is not null;
create index bookings_phone_idx on bookings (phone_digits);

comment on table bookings is 'Booking (lib/bookingTypes.ts): a customer request from the website or logged by staff. Driver-app progress is in trips.';
comment on column bookings.id is 'Booking.id: random UUID.';
comment on column bookings.created_at is 'Booking.createdAt: when the request came in.';
comment on column bookings.updated_at is 'Booking.updatedAt: last admin change, used by the drawer''s "changed on another computer" check. NULL if never edited. Driver-app updates do not touch it.';
comment on column bookings.status is 'Booking.status: new, contacted, confirmed, completed or cancelled.';
comment on column bookings.source is 'Booking.source: hero-widget or booking-form (public site), or admin (phone, WhatsApp, walk-in).';
comment on column bookings.service is 'Booking.service: service name as chosen, free text.';
comment on column bookings.name is 'Booking.name: customer name.';
comment on column bookings.phone is 'Booking.phone: customer phone, display format "+91 98350 11234". Empty string if not given.';
comment on column bookings.phone_digits is 'Last 10 digits of phone, generated. For past-customer lookup and search.';
comment on column bookings.from_place is 'Booking.from: pickup place.';
comment on column bookings.to_place is 'Booking.to: drop place. Empty string for local trips.';
comment on column bookings.pickup_date is 'Booking.date: pickup day (IST). NULL when the customer gave no date (Booking.date "").';
comment on column bookings.pickup_time is 'Booking.time: pickup time (IST wall clock, HH:MM). NULL when not given (Booking.time "").';
comment on column bookings.car is 'Booking.car: car as the customer asked for it, or the assigned car''s name.';
comment on column bookings.notes is 'Booking.notes: notes from the customer.';
comment on column bookings.admin_note is 'Booking.adminNote: internal note, never shown on the public site. NULL if none.';
comment on column bookings.quote is 'Booking.quote: rupees quoted to the customer. NULL if not quoted yet.';
comment on column bookings.people is 'Booking.people: passengers. NULL if not given.';
comment on column bookings.car_id is 'Booking.carId: company fleet car assigned by staff. NULL if none.';
comment on column bookings.vendor_id is 'Booking.vendorId: vendor the trip is offered to or run by. NULL if not given to a vendor.';
comment on column bookings.vendor_car_id is 'Booking.vendorCarId: the vendor''s car for this trip. NULL if not given to a vendor.';
comment on column bookings.driver_name is 'Booking.driverName: driver name copied at assignment. NULL if unassigned.';
comment on column bookings.driver_mobile is 'Booking.driverMobile: driver mobile copied at assignment. NULL if unassigned.';
comment on column bookings.cancel_reason is 'Booking.cancelReason: why it was cancelled. NULL unless cancelled.';
comment on column bookings.moved_from_vendor_id is 'Booking.movedFrom.vendorId: vendor who had already taken the trip before the office moved it. NULL if never moved.';
comment on column bookings.moved_from_at is 'Booking.movedFrom.at: when it was moved. NULL if never moved.';
comment on column bookings.moved_from_seen is 'Booking.movedFrom.seen: that vendor''s app has shown the "Trip moved" notice. NULL if not seen or never moved.';

/* ------------------------------------------------------------------ journal */

create table journal_entries (
  id              uuid primary key,
  entry_date      date not null,
  car_id          text not null references vehicles (id),
  booking_id      uuid references bookings (id) on delete set null,
  customer        text not null default '',
  from_place      text not null default '',
  to_place        text not null default '',
  km              integer check (km is null or km >= 0),
  fare            integer not null check (fare >= 0),
  fuel            integer not null check (fuel >= 0),
  driver_cut      integer not null check (driver_cut >= 0),
  note            text not null default '',
  created_at      timestamptz not null,
  updated_at      timestamptz,
  phone           text,
  round_trip      boolean,
  pickup_time     time,
  driver          text,
  deleted_at      timestamptz,
  odo_start       integer,
  odo_end         integer,
  odo_start_photo text,
  odo_end_photo   text,
  started_at      timestamptz,
  ended_at        timestamptz,
  route_km        integer,
  source          text check (source in ('staff', 'driver')),
  status          text check (status in ('submitted', 'fix', 'approved')),
  vendor_id       uuid references vendors (id) on delete set null,
  expenses        jsonb check (expenses is null or jsonb_typeof(expenses) = 'array'),
  payment         jsonb check (payment is null or jsonb_typeof(payment) = 'object'),
  fix_reason      text check (fix_reason in ('receipt', 'meter', 'other')),
  fix_note        text,
  fix_item        text,
  submitted_at    timestamptz,
  reviewed_at     timestamptz
);

-- One live driver entry per booking: stops a double tap on "Send to office"
-- from logging the trip twice.
create unique index journal_driver_booking_key on journal_entries (booking_id)
  where source = 'driver' and deleted_at is null and booking_id is not null;
create index journal_date_idx on journal_entries (entry_date desc, created_at desc) where deleted_at is null;
create index journal_car_idx on journal_entries (car_id, entry_date);
create index journal_vendor_idx on journal_entries (vendor_id, entry_date) where vendor_id is not null;
create index journal_booking_idx on journal_entries (booking_id) where booking_id is not null;
create index journal_deleted_idx on journal_entries (deleted_at) where deleted_at is not null;

comment on table journal_entries is 'JournalRecord (lib/journalTypes.ts): one Daily Diary line per trip, logged by staff or sent by a driver.';
comment on column journal_entries.id is 'JournalRecord.id: random UUID.';
comment on column journal_entries.entry_date is 'JournalRecord.date: trip day (IST).';
comment on column journal_entries.car_id is 'JournalRecord.carId: fleet car or vendor car that ran the trip.';
comment on column journal_entries.booking_id is 'JournalRecord.bookingId: booking this entry closes. NULL if logged without a booking, or the booking was deleted.';
comment on column journal_entries.customer is 'JournalRecord.customer: customer name. Empty string for own use.';
comment on column journal_entries.from_place is 'JournalRecord.from.';
comment on column journal_entries.to_place is 'JournalRecord.to.';
comment on column journal_entries.km is 'JournalRecord.km: total km run (both legs of a round trip). NULL if not entered.';
comment on column journal_entries.fare is 'JournalRecord.fare: trip fare in rupees, without tolls and parking.';
comment on column journal_entries.fuel is 'JournalRecord.fuel: fuel cost in rupees.';
comment on column journal_entries.driver_cut is 'JournalRecord.driverCut: driver''s share in rupees.';
comment on column journal_entries.note is 'JournalRecord.note.';
comment on column journal_entries.created_at is 'JournalRecord.createdAt.';
comment on column journal_entries.updated_at is 'JournalRecord.updatedAt. NULL if never edited.';
comment on column journal_entries.phone is 'JournalRecord.phone: customer''s 10-digit mobile. NULL if not given.';
comment on column journal_entries.round_trip is 'JournalRecord.roundTrip: there and back. NULL if not set.';
comment on column journal_entries.pickup_time is 'JournalRecord.time: pickup time (IST, HH:MM). NULL if not given.';
comment on column journal_entries.driver is 'JournalRecord.driver: who drove, free text. NULL if not given.';
comment on column journal_entries.deleted_at is 'JournalRecord.deletedAt: deleted from the admin, kept an hour so Undo works, then purged. NULL = live.';
comment on column journal_entries.odo_start is 'JournalRecord.odoStart: start odometer reading (driver entries). NULL if not taken.';
comment on column journal_entries.odo_end is 'JournalRecord.odoEnd: end odometer reading (driver entries). NULL if not taken.';
comment on column journal_entries.odo_start_photo is 'JournalRecord.odoStartPhoto: upload name. NULL if none.';
comment on column journal_entries.odo_end_photo is 'JournalRecord.odoEndPhoto: upload name. NULL if none.';
comment on column journal_entries.started_at is 'JournalRecord.startedAt: when the start reading was taken. NULL if none.';
comment on column journal_entries.ended_at is 'JournalRecord.endedAt: when the end reading was taken. NULL if none.';
comment on column journal_entries.route_km is 'JournalRecord.routeKm: expected route distance, to check the meter against. NULL if unknown.';
comment on column journal_entries.source is 'JournalRecord.source: staff or driver. NULL = staff (entries made before the driver app).';
comment on column journal_entries.status is 'JournalRecord.status: submitted, fix (office asked to fix) or approved. Driver entries only; NULL for staff entries.';
comment on column journal_entries.vendor_id is 'JournalRecord.vendorId: vendor who sent a driver entry. NULL for staff entries.';
comment on column journal_entries.expenses is 'JournalRecord.expenses: EntryExpense[] ({kind, place?, amount, receipt?, at?}). NULL if none recorded.';
comment on column journal_entries.payment is 'JournalRecord.payment: EntryPayment ({method, amount, to?, at?, received}). NULL if not recorded.';
comment on column journal_entries.fix_reason is 'JournalRecord.fixReason: receipt, meter or other. NULL unless the office asked to fix.';
comment on column journal_entries.fix_note is 'JournalRecord.fixNote: message the office sent back. NULL if none.';
comment on column journal_entries.fix_item is 'JournalRecord.fixItem: what to fix, as shown to the driver. NULL if none.';
comment on column journal_entries.submitted_at is 'JournalRecord.submittedAt: last driver (re)submission. NULL for staff entries.';
comment on column journal_entries.reviewed_at is 'JournalRecord.reviewedAt: last office decision. NULL if not reviewed.';

/* -------------------------------------------------------------------- trips */

create table trips (
  booking_id       uuid primary key references bookings (id) on delete cascade,
  stage            text not null check (stage in ('offered', 'accepted', 'declined', 'to-pickup', 'waiting', 'on-trip', 'ended', 'paid')),
  decline_reason   text,
  start_km         integer,
  meter_confirmed  boolean,
  end_km           integer,
  started_at       timestamptz,
  ended_at         timestamptz,
  expenses         jsonb check (expenses is null or jsonb_typeof(expenses) = 'array'),
  collected        integer check (collected is null or collected >= 0),
  payment          text check (payment in ('cash', 'upi', 'office')),
  office_note      text,
  approved         boolean,
  share            integer check (share is null or share >= 0),
  offered_at       timestamptz,
  answered_at      timestamptz,
  start_photo      text,
  end_photo        text,
  arrived_at       timestamptz,
  whatsapp_at      timestamptz,
  boarded_at       timestamptz,
  no_show_at       timestamptz,
  paid_at          timestamptz,
  entry_id         uuid references journal_entries (id) on delete set null,
  sent_at          timestamptz,
  cash_handed_over boolean,
  cancel_seen      boolean,
  location_lat     double precision,
  location_lng     double precision,
  location_at      timestamptz,
  location_off     boolean,
  check ((location_lat is null) = (location_lng is null) and (location_lat is null) = (location_at is null))
);

create index trips_stage_idx on trips (stage);
-- Purging deleted journal entries sets trips.entry_id to NULL through the FK.
create index trips_entry_idx on trips (entry_id) where entry_id is not null;

comment on table trips is 'DriverTrip (lib/bookingTypes.ts, Booking.trip): driver-app progress for a booking given to a vendor. No row = no trip yet.';
comment on column trips.booking_id is 'The booking this trip belongs to.';
comment on column trips.stage is 'DriverTrip.stage: offered, accepted, declined, to-pickup, waiting, on-trip, ended or paid.';
comment on column trips.decline_reason is 'DriverTrip.declineReason. NULL unless declined with a reason.';
comment on column trips.start_km is 'DriverTrip.startKm: odometer at start. NULL until started.';
comment on column trips.meter_confirmed is 'DriverTrip.meterConfirmed: start reading did not fit the last trip and the driver confirmed it. NULL if not asked.';
comment on column trips.end_km is 'DriverTrip.endKm: odometer at the end. NULL until ended.';
comment on column trips.started_at is 'DriverTrip.startedAt. NULL until started.';
comment on column trips.ended_at is 'DriverTrip.endedAt. NULL until ended.';
comment on column trips.expenses is 'DriverTrip.expenses: [{kind, amount, note?, receipt?, at?}]. NULL if none added.';
comment on column trips.collected is 'DriverTrip.collected: rupees received from the customer. NULL until paid.';
comment on column trips.payment is 'DriverTrip.payment: cash, upi or office (customer pays the office later). NULL until paid.';
comment on column trips.office_note is 'DriverTrip.officeNote: "Office asked to fix" message. NULL if none.';
comment on column trips.approved is 'DriverTrip.approved: office checked the entry. NULL = not reviewed, false = asked to fix.';
comment on column trips.share is 'DriverTrip.share: driver''s share in rupees, set by staff. NULL if not set.';
comment on column trips.offered_at is 'DriverTrip.offeredAt: when the request was sent (10-minute answer window). NULL for older trips.';
comment on column trips.answered_at is 'DriverTrip.answeredAt: when the driver accepted or declined. NULL until answered.';
comment on column trips.start_photo is 'DriverTrip.startPhoto: meter photo upload name. NULL if none.';
comment on column trips.end_photo is 'DriverTrip.endPhoto: meter photo upload name. NULL if none.';
comment on column trips.arrived_at is 'DriverTrip.arrivedAt. NULL until arrived.';
comment on column trips.whatsapp_at is 'DriverTrip.whatsappAt: driver sent "your cab is here". NULL if not sent.';
comment on column trips.boarded_at is 'DriverTrip.boardedAt. NULL until the customer boarded.';
comment on column trips.no_show_at is 'DriverTrip.noShowAt: driver reported the customer is not coming. NULL otherwise.';
comment on column trips.paid_at is 'DriverTrip.paidAt. NULL until paid.';
comment on column trips.entry_id is 'DriverTrip.entryId: journal entry made by Send to office. NULL until sent, or after that entry was purged.';
comment on column trips.sent_at is 'DriverTrip.sentAt: when the driver sent it to the office. NULL until sent.';
comment on column trips.cash_handed_over is 'DriverTrip.cashHandedOver: office marked the cash as received. NULL if not marked.';
comment on column trips.cancel_seen is 'DriverTrip.cancelSeen: driver closed the "Trip cancelled" screen. NULL if not seen.';
comment on column trips.location_lat is 'DriverTrip.location.lat: last position on a trip. Latest only, no history. NULL if never shared.';
comment on column trips.location_lng is 'DriverTrip.location.lng. NULL if never shared.';
comment on column trips.location_at is 'DriverTrip.location.at: when location_lat/lng were taken. NULL if never shared.';
comment on column trips.location_off is 'DriverTrip.locationOff: location is off on the driver''s phone. NULL if not reported.';

/* ------------------------------------------------------ vehicle service items */

create table vehicle_service_items (
  car_id text primary key references vehicles (id) on delete cascade,
  items  text[] not null default '{}'
);

comment on table vehicle_service_items is 'Service checklist per car (lib/journal.ts getServiceItems / setServiceItems).';
comment on column vehicle_service_items.car_id is 'Car the checklist belongs to.';
comment on column vehicle_service_items.items is 'Ticked service items, values from SERVICE_ITEMS in lib/journalTypes.ts. Empty array if none.';

/* -------------------------------------------------------------------- fares */

-- Every Fares publish adds a row; the newest row is live. Gives a full price
-- history and a one-step rollback.
create table fare_versions (
  id       integer generated always as identity primary key,
  data     jsonb not null check (jsonb_typeof(data) = 'object'),
  saved_at timestamptz not null default now()
);

comment on table fare_versions is 'Published fares, one row per publish. The row with the highest id is live. No rows = the seed fares in lib/site.ts.';
comment on column fare_versions.id is 'Publish number, increasing.';
comment on column fare_versions.data is 'The stored fares document (lib/fares.ts Stored: perKm, hourly, routes, nightAllowance, rules, extras, customRoutes, removedRoutes, updatedAt).';
comment on column fare_versions.saved_at is 'When this version was published.';

/* ------------------------------------------------------------------ company */

create table company_profile (
  id         boolean primary key default true check (id),
  data       jsonb not null check (jsonb_typeof(data) = 'object'),
  updated_at timestamptz not null default now()
);

comment on table company_profile is 'Company profile (lib/company.ts Company). One row at most; no row = seedCompany() defaults.';
comment on column company_profile.id is 'Always true: keeps the table to a single row.';
comment on column company_profile.data is 'The Company object: name, contact, address, GSTIN, bank, terms, logo and flags.';
comment on column company_profile.updated_at is 'When the profile was last saved.';

/* -------------------------------------------------------------- driver app */

create table driver_prefs (
  vendor_id     uuid primary key references vendors (id) on delete cascade,
  available     boolean,
  seen_approved boolean,
  settings_done boolean,
  car_photos    jsonb check (car_photos is null or jsonb_typeof(car_photos) = 'object')
);

comment on table driver_prefs is 'DriverPrefs (lib/driverTrips.ts): things only the driver app needs, per vendor.';
comment on column driver_prefs.vendor_id is 'Vendor these settings belong to.';
comment on column driver_prefs.available is 'DriverPrefs.available: driver is taking trips. NULL if never set.';
comment on column driver_prefs.seen_approved is 'DriverPrefs.seenApproved: the "You''re approved" screen was shown. NULL if not yet.';
comment on column driver_prefs.settings_done is 'DriverPrefs.settingsDone: first-run settings finished. NULL if not yet.';
comment on column driver_prefs.car_photos is 'DriverPrefs.carPhotos: {carId: {front?, back?, left?, right?, at?}} handover photo upload names. NULL if none.';

create table driver_drafts (
  mobile     text primary key,
  data       jsonb not null check (jsonb_typeof(data) = 'object'),
  updated_at timestamptz not null default now()
);

comment on table driver_drafts is 'Draft (lib/driverTrips.ts): driver-app sign-up in progress, before Submit creates the vendor.';
comment on column driver_drafts.mobile is 'Sign-up mobile, 10 digits.';
comment on column driver_drafts.data is 'The Draft object (name, photo, carChoice, place, upi, docs, cars, carPhotos, agreed).';
comment on column driver_drafts.updated_at is 'Last change to the draft.';

/* --------------------------------------------------------------------- auth */

create table driver_otp (
  mobile     text primary key,
  hash       text not null,
  expires_at timestamptz not null,
  tries      smallint not null default 0,
  sent_at    timestamptz not null,
  sends      jsonb not null default '[]' check (jsonb_typeof(sends) = 'array')
);

create index driver_otp_expires_idx on driver_otp (expires_at);

comment on table driver_otp is 'Driver sign-in codes (lib/driverAuth.ts OtpRecord). Only an HMAC of the code is kept.';
comment on column driver_otp.mobile is 'Mobile the code was sent to, 10 digits.';
comment on column driver_otp.hash is 'OtpRecord.hash: HMAC of mobile and code. Never the code itself.';
comment on column driver_otp.expires_at is 'OtpRecord.expires: when the code stops working.';
comment on column driver_otp.tries is 'OtpRecord.tries: wrong guesses on this code.';
comment on column driver_otp.sent_at is 'OtpRecord.sentAt: when the latest code was sent (resend cooldown).';
comment on column driver_otp.sends is 'OtpRecord.sends: send times in epoch milliseconds, for the per-hour send limit.';

create table driver_phones (
  mobile     text primary key,
  phone_id   text not null,
  claimed_at timestamptz not null
);

comment on table driver_phones is 'One phone at a time (lib/driverAuth.ts PhoneRecord): the phone id of the latest driver sign-in per mobile.';
comment on column driver_phones.mobile is 'Driver mobile, 10 digits.';
comment on column driver_phones.phone_id is 'PhoneRecord.id: random id of the phone that signed in last. Older sessions are signed out.';
comment on column driver_phones.claimed_at is 'PhoneRecord.at: when that phone signed in.';

create table app_secrets (
  name       text primary key,
  key        text not null,
  created_at timestamptz not null default now()
);

comment on table app_secrets is 'Generated session signing keys, used only when ADMIN_SESSION_SECRET / DRIVER_SESSION_SECRET are not set. Set those in production instead.';
comment on column app_secrets.name is 'Which key: admin-secret or driver-secret (the old admin-secret.json / driver-secret.json).';
comment on column app_secrets.key is 'Hex signing key. Treat as a password.';
comment on column app_secrets.created_at is 'When the key was generated.';

