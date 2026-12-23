import { describe, expect, it } from "vitest";
import { overlayInvoiceOwnReadings, resolveElectricityUsage, resolveWaterUsage } from "./invoice-utils";

const monthReading = {
  electricity_usage: 110,
  water_usage: 3,
  previous_electricity: 2286,
  current_electricity: 2396,
  previous_water: 10,
  current_water: 13,
};

describe("overlayInvoiceOwnReadings", () => {
  it("uses the final invoice's own readings instead of the month's row", () => {
    const out = overlayInvoiceOwnReadings(monthReading, {
      kind: "move_out",
      electricity_reading_start: 2048,
      electricity_reading_end: 2396,
      water_reading_start: 100,
      water_reading_end: 112,
    }) as any;
    expect(resolveElectricityUsage(out)).toBe(348);
    expect(resolveWaterUsage(out)).toBe(12);
    expect(out.previous_electricity).toBe(2048);
  });

  it("leaves a monthly invoice untouched", () => {
    expect(
      overlayInvoiceOwnReadings(monthReading, {
        kind: "monthly",
        electricity_reading_start: 1,
        electricity_reading_end: 5,
      }),
    ).toBe(monthReading);
  });

  it("ignores an unusable pair (end 0 or below start) and keeps the month's row", () => {
    expect(
      overlayInvoiceOwnReadings(monthReading, {
        kind: "move_out",
        electricity_reading_start: 4883,
        electricity_reading_end: 0,
      }),
    ).toBe(monthReading);
  });

  it("builds a reading when the month has none", () => {
    const out = overlayInvoiceOwnReadings(null, {
      kind: "move_out",
      electricity_reading_start: 10,
      electricity_reading_end: 25,
    }) as any;
    expect(resolveElectricityUsage(out)).toBe(15);
  });
});
