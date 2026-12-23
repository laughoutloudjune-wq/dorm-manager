import { describe, expect, it } from "vitest";
import { meterWarning } from "./meter-anomaly";

const base = { kind: "electricity" as const, previous: 1000, current: 1100, usage: 100, rollover: false };

describe("meterWarning", () => {
  it("is quiet for a normal reading", () => {
    expect(meterWarning(base)).toBeNull();
  });
  it("ignores a reading that is not entered (0)", () => {
    expect(meterWarning({ ...base, current: 0, usage: -1000 })).toBeNull();
  });
  it("warns when the number is lower than last time", () => {
    expect(meterWarning({ ...base, current: 900, usage: -100 })?.kind).toBe("lower");
  });
  it("does not call a genuine rollover a mistake", () => {
    expect(meterWarning({ ...base, previous: 9950, current: 30, usage: 80, rollover: true })).toBeNull();
  });
  it("tells LINE staff to contact the admin instead of ticking a box", () => {
    const w = meterWarning({ ...base, current: 900, usage: -100, canRollover: false });
    expect(w?.message).toContain("แจ้งแอดมิน");
  });
  it("warns about a big jump", () => {
    expect(meterWarning({ ...base, current: 1800, usage: 800 })?.kind).toBe("jump");
  });
  it("uses a lower limit for water", () => {
    expect(meterWarning({ ...base, kind: "water", previous: 50, current: 120, usage: 70 })?.kind).toBe("jump");
    expect(meterWarning({ ...base, kind: "water", previous: 50, current: 60, usage: 10 })).toBeNull();
  });
  it("flags a rollover that implies an absurd usage", () => {
    expect(meterWarning({ ...base, previous: 1000, current: 900, usage: 9899, rollover: true })?.kind).toBe("rollover_jump");
  });
});
