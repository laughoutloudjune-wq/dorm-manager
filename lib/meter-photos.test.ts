import { describe, expect, it } from "vitest";
import { describeMissingPhotos, findMissingMeterPhotos, meterPhotosExpired, monthStart } from "./meter-photos";

/** Minimal chainable stub: every filter returns the builder, awaiting yields the table's rows. */
const stub = (tables: Record<string, any[]>) =>
  ({
    from: (name: string) => {
      const builder: any = { then: (resolve: any) => resolve({ data: tables[name] ?? [], error: null }) };
      for (const m of ["select", "in", "neq", "eq"]) builder[m] = () => builder;
      return builder;
    },
  }) as any;

const row = (e: number, w: number) => ({ room_id: "r1", reading_month: "2026-12-01", current_electricity: e, current_water: w });

describe("monthStart", () => {
  it("normalizes months and dates, rejects junk", () => {
    expect(monthStart("2026-10")).toBe("2026-10-01");
    expect(monthStart("2026-10-17")).toBe("2026-10-01");
    expect(monthStart("oct")).toBeNull();
  });
});

describe("findMissingMeterPhotos", () => {
  const rooms = [{ id: "r1", room_number: "101" }];

  it("requires a photo for a new reading", async () => {
    const res: any = await findMissingMeterPhotos(stub({ meter_readings: [], meter_photos: [], rooms }), [row(120, 0)]);
    expect(res.missing).toEqual([{ room_id: "r1", room_number: "101", utility: "electricity" }]);
  });

  it("does not require one for unchanged or blank (zero) readings", async () => {
    const existing = [{ room_id: "r1", reading_month: "2026-12-01", current_electricity: 120, current_water: 0 }];
    const res: any = await findMissingMeterPhotos(stub({ meter_readings: existing, meter_photos: [], rooms }), [row(120, 0)]);
    expect(res.missing).toEqual([]);
  });

  it("requires one when an existing reading changes, and accepts it once uploaded", async () => {
    const existing = [{ room_id: "r1", reading_month: "2026-12-01", current_electricity: 120, current_water: 0 }];
    const without: any = await findMissingMeterPhotos(stub({ meter_readings: existing, meter_photos: [], rooms }), [row(130, 0)]);
    expect(without.missing).toHaveLength(1);
    const photos = [{ room_id: "r1", reading_month: "2026-12-01", utility: "electricity" }];
    const withPhoto: any = await findMissingMeterPhotos(stub({ meter_readings: existing, meter_photos: photos, rooms }), [row(130, 0)]);
    expect(withPhoto.missing).toEqual([]);
  });

  it("describes what is missing in Thai", () => {
    expect(describeMissingPhotos([{ room_id: "r1", room_number: "101", utility: "water" }])).toBe(
      "ต้องถ่ายรูปมิเตอร์ก่อนบันทึก: 101 (น้ำ)"
    );
  });
});

describe("meterPhotosExpired", () => {
  const now = new Date("2027-03-15T00:00:00Z");
  it("never claims expiry for bills from before photos were required", () => {
    expect(meterPhotosExpired("2026-10-01", now)).toBe(false);
  });
  it("is quiet while the photo may still exist", () => {
    expect(meterPhotosExpired("2026-12-01", new Date("2027-02-20T00:00:00Z"))).toBe(false);
  });
  it("says expired once the retention period has clearly passed", () => {
    expect(meterPhotosExpired("2026-12-01", now)).toBe(true);
  });
});

describe("photos are not required for months before December 2026", () => {
  const row = (month: string) => ({ room_id: "r1", reading_month: month, current_electricity: 100, current_water: 10 });
  it("lets November 2026 save without a photo", async () => {
    const res = await findMissingMeterPhotos(stub({ meter_readings: [], meter_photos: [], rooms: [{ id: "r1", room_number: "101/1" }] }), [row("2026-11-01")]);
    expect(res).toEqual({ missing: [] });
  });
  it("still asks for photos from December 2026", async () => {
    const res = await findMissingMeterPhotos(stub({ meter_readings: [], meter_photos: [], rooms: [{ id: "r1", room_number: "101/1" }] }), [row("2026-12-01")]);
    expect("missing" in res && res.missing.length).toBe(2);
  });
});
