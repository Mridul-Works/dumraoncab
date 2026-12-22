import type { Car, CarType } from "../catalogTypes";
import { seedCars, slugify, type CarInput } from "../fleetRules";
import { iso, opt, orNull, sql, tx, type Db } from "./client";

// Postgres side of lib/fleet.ts: fleet cars are the vehicles rows with kind 'fleet'.

type VehicleRow = {
  id: string;
  position: number;
  name: string;
  number: string;
  type: string;
  fuel: string;
  seats: string | null;
  transmission: string | null;
  fare_class: string | null;
  image: string | null;
  note: string | null;
  shown: boolean | null;
  verified: boolean | null;
  odometer_km: number | null;
  odometer_date: string | null;
  next_service_km: number | null;
  next_service_date: string | null;
  updated_by: string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
  archived_at: Date | string | null;
};

const dropUndefined = <T extends object>(o: T): T => {
  for (const k of Object.keys(o)) if ((o as Record<string, unknown>)[k] === undefined) delete (o as Record<string, unknown>)[k];
  return o;
};

// Until the fleet is first saved, the live fleet is seedFleet (lib/site.ts).
// Bookings and journal entries reference cars by foreign key, so any write that
// links a fleet car calls this first, inside its transaction: when there are no
// fleet rows at all (archived ones included), it inserts the seed cars.
// Safe to call concurrently (takes a transaction-level advisory lock). The common
// case (fleet already there) returns before taking the lock, so writes don't queue
// on it; the lock is only taken, and the check repeated, when seeding is needed.
export async function ensureFleet(db: Db): Promise<void> {
  const [{ seeded }] = await db<{ seeded: boolean }[]>`select exists(select 1 from vehicles where kind = 'fleet') as seeded`;
  if (seeded) return;
  await db`select pg_advisory_xact_lock(hashtext('fleet-seed'))`;
  const [{ n }] = await db<{ n: number }[]>`select count(*)::int as n from vehicles where kind = 'fleet'`;
  if (n > 0) return;
  const rows = seedCars().map((c, position) => ({ ...carToRow(c), id: c.id, kind: "fleet", position }));
  await db`insert into vehicles ${db(rows)}`;
}

// Car → vehicles columns (everything except id, kind, position, created_at).
function carToRow(car: Car) {
  return {
    name: car.name,
    number: car.number ?? "",
    type: car.type,
    fuel: car.fuel ?? "",
    seats: car.seats ?? null,
    transmission: car.transmission ?? null,
    fare_class: car.fareClass || null,
    image: car.image ?? null,
    note: car.note ?? null,
    shown: car.shown ?? null,
    verified: car.verified ?? null,
    odometer_km: car.odometerKm ?? null,
    odometer_date: orNull(car.odometerDate),
    next_service_km: car.nextServiceKm ?? null,
    next_service_date: orNull(car.nextServiceDate),
    updated_at: orNull(car.updatedAt),
    updated_by: orNull(car.updatedBy),
  };
}

// vehicles row → Car. NULL optional columns come back as absent fields.
function toCar(r: VehicleRow): Car {
  return dropUndefined({
    id: r.id,
    name: r.name,
    number: r.number,
    type: r.type as CarType,
    seats: r.seats ?? "",
    transmission: r.transmission ?? "",
    fuel: r.fuel,
    fareClass: r.fare_class ?? "",
    image: r.image ?? "",
    note: r.note ?? "",
    shown: r.shown ?? false,
    verified: opt(r.verified),
    odometerKm: opt(r.odometer_km),
    odometerDate: opt(r.odometer_date),
    nextServiceKm: opt(r.next_service_km),
    nextServiceDate: opt(r.next_service_date),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    updatedBy: opt(r.updated_by),
  });
}

// Live cars in list order. With no fleet rows at all, the seed fleet (as lib/fleet.ts does).
export async function listCars(): Promise<Car[]> {
  const rows = await sql()<VehicleRow[]>`select * from vehicles where kind = 'fleet' order by position`;
  if (!rows.length) return seedCars();
  return rows.filter((r) => !r.archived_at).map(toCar);
}

export async function getCar(id: string): Promise<Car | undefined> {
  return (await listCars()).find((c) => c.id === id);
}

// Unique against every vehicle, archived included. Postgres never reuses an archived
// car's slug: the foreign keys keep old bookings and journal entries linked to it.
export async function createCar(input: CarInput, by?: string): Promise<Car> {
  return tx(async (t) => {
    await ensureFleet(t);
    const base = slugify(input.number ? `${input.name} ${input.number.slice(-4)}` : input.name);
    const taken = new Set((await t<{ id: string }[]>`select id from vehicles where id like ${base + "%"}`).map((r) => r.id));
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    const car: Car = { ...input, id, createdAt: new Date().toISOString(), ...(by ? { updatedBy: by } : {}) };
    const [{ position }] = await t<{ position: number }[]>`select (coalesce(max(position), -1) + 1)::int as position from vehicles where kind = 'fleet'`;
    await t`insert into vehicles ${t({ ...carToRow(car), id, kind: "fleet", position, created_at: car.createdAt })}`;
    return car;
  });
}

export async function updateCar(id: string, patch: Partial<Omit<Car, "id" | "createdAt" | "updatedBy">>, by?: string): Promise<Car | null> {
  return tx(async (t) => {
    await ensureFleet(t);
    const [row] = await t<VehicleRow[]>`select * from vehicles where id = ${id} and kind = 'fleet' and archived_at is null for no key update`;
    if (!row) return null;
    const car = toCar(row);
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete (car as Record<string, unknown>)[key];
      else (car as Record<string, unknown>)[key] = value;
    }
    car.updatedAt = new Date().toISOString();
    if (by) car.updatedBy = by;
    const values = carToRow(car);
    const columns = Object.keys(values) as (keyof typeof values)[];
    await t`update vehicles set ${t(values, ...columns)} where id = ${id}`;
    return car;
  });
}

// Archived, not deleted: old bookings and journal entries keep the link.
export async function deleteCar(id: string): Promise<Car | null> {
  return tx(async (t) => {
    await ensureFleet(t);
    const [row] = await t<VehicleRow[]>`update vehicles set archived_at = now() where id = ${id} and kind = 'fleet' and archived_at is null returning *`;
    return row ? toCar(row) : null;
  });
}
