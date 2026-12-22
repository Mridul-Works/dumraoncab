import type { Car } from "./catalogTypes";
import { seedFleet } from "./site";

// Fleet rules shared by the JSON store (lib/fleet.ts) and the Postgres side
// (lib/pg/fleet.ts), so both backends make the same cars.

// Until staff save a change, the fleet is the seed list in lib/site.ts.
export const seedCars = (): Car[] => seedFleet.map((c) => ({ ...c, number: "", shown: true }));

export type CarInput = Omit<Car, "id" | "createdAt" | "updatedAt" | "updatedBy" | "odometerKm" | "odometerDate" | "nextServiceKm" | "nextServiceDate">;

export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "car";
