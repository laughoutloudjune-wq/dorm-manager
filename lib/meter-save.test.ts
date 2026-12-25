import { describe, expect, it } from "vitest";
import { mergeMeterRows, readingKey, type IncomingReading, type StoredReading } from "./meter-save";

const base = { room_id: "r1", reading_month: "2026-12-01" };
const incoming = (o: Partial<IncomingReading>): IncomingReading => ({
  ...base,
  previous_electricity: 1000, current_electricity: 0, electricity_usage: 0,
  previous_water: 50, current_water: 0, water_usage: 0,
  ...o,
});
const stored = (o: Partial<StoredReading> = {}): Map<string, StoredReading> =>
  new Map([[readingKey("r1", "2026-12-01"), {
    previous_electricity: 1000, current_electricity: 1100, electricity_usage: 100,
    previous_water: 50, current_water: 56, water_usage: 6, ...o,
  }]]);

describe("mergeMeterRows", () => {
  it("does not create a row of zeros for a room nobody entered", () => {
    const { payload, skipped } = mergeMeterRows([incoming({})], new Map());
    expect(payload).toEqual([]);
    expect(skipped).toBe(1);
  });
  it("keeps a stored number when the page sends it blank", () => {
    const { payload } = mergeMeterRows([incoming({})], stored());
    expect(payload[0]).toMatchObject({ current_electricity: 1100, electricity_usage: 100, current_water: 56, water_usage: 6 });
  });
  it("writes electricity and leaves a blank water at zero for a new row", () => {
    const { payload } = mergeMeterRows([incoming({ current_electricity: 1100, electricity_usage: 100 })], new Map());
    expect(payload[0]).toMatchObject({ current_electricity: 1100, current_water: 0, water_usage: 0 });
  });
  it("a page that did not edit a utility cannot overwrite it with an old copy", () => {
    const { payload } = mergeMeterRows(
      [incoming({ current_electricity: 1050, electricity_usage: 50, electricity_changed: false, current_water: 60, water_usage: 10, water_changed: true })],
      stored()
    );
    expect(payload[0]).toMatchObject({ current_electricity: 1100, electricity_usage: 100, current_water: 60, water_usage: 10 });
  });
  it("applies a real correction to a smaller number", () => {
    const { payload } = mergeMeterRows(
      [incoming({ current_electricity: 1080, electricity_usage: 80, electricity_changed: true, current_water: 56, water_usage: 6, water_changed: false })],
      stored()
    );
    expect(payload[0].current_electricity).toBe(1080);
  });
  it("only a person's tick sets rollover; a blank page never does", () => {
    expect(mergeMeterRows([incoming({})], stored()).payload[0].rollover).toBe(false);
    expect(mergeMeterRows([incoming({ rollover: true, electricity_changed: true })], stored()).payload[0].rollover).toBe(true);
  });
  it("a page that did not touch the row leaves a stored rollover alone", () => {
    const withRoll = stored({ rollover: true });
    const merged = mergeMeterRows([incoming({ rollover: false, electricity_changed: false, water_changed: false })], withRoll);
    expect(merged.payload[0].rollover).toBe(true);
  });
  it("keeps a rollover usage that was ticked by a person", () => {
    const { payload } = mergeMeterRows(
      [incoming({ previous_electricity: 9950, current_electricity: 30, electricity_usage: 80, electricity_changed: true })],
      new Map()
    );
    expect(payload[0]).toMatchObject({ current_electricity: 30, electricity_usage: 80 });
  });
});
