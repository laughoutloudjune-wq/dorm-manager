// Warns the person entering a meter reading when the number looks like a typo.
// Warning only: it never blocks a save, because a real jump or a real rollover is legitimate.
// This file does not write to meter_readings; see CLAUDE.md for the two allowed writers.

export type MeterKind = "electricity" | "water";

export type MeterWarningKind = "lower" | "jump" | "rollover_jump";

export type MeterWarning = {
  kind: MeterWarningKind;
  /** Short Thai sentence shown next to the reading. */
  message: string;
};

// Typical room uses about 100 electricity units and 6 water units a month (median of 2026 readings).
// The limits sit well above normal heavy use, so a flag means "look again", not "this is usual".
export const METER_JUMP_LIMIT: Record<MeterKind, number> = {
  electricity: 500,
  water: 40,
};

type Input = {
  kind: MeterKind;
  previous: number;
  current: number;
  /** Units used as the page calculated them (already includes the rollover rule). */
  usage: number;
  rollover: boolean;
  /** False on pages with no rollover checkbox (the LINE page): the message then points to the admin. */
  canRollover?: boolean;
};

export function meterWarning({ kind, previous, current, usage, rollover, canRollover = true }: Input): MeterWarning | null {
  // 0 means "not entered yet". Nothing to check.
  if (!Number.isFinite(current) || current === 0) return null;

  if (current < previous && !rollover) {
    return {
      kind: "lower",
      message: canRollover
        ? `เลขน้อยกว่าครั้งก่อน (${previous}) ถ้ามิเตอร์หมุนครบรอบให้ติ๊ก "มิเตอร์หมุน"`
        : `เลขน้อยกว่าครั้งก่อน (${previous}) ตรวจเลขอีกครั้ง ถ้ามิเตอร์หมุนครบรอบให้แจ้งแอดมิน`,
    };
  }

  if (usage > METER_JUMP_LIMIT[kind]) {
    const unit = kind === "electricity" ? "หน่วยไฟ" : "หน่วยน้ำ";
    if (rollover && current < previous) {
      return {
        kind: "rollover_jump",
        message: `ติ๊กมิเตอร์หมุนแล้วใช้ ${usage} ${unit} สูงผิดปกติ ตรวจเลขอีกครั้ง`,
      };
    }
    return {
      kind: "jump",
      message: `ใช้ ${usage} ${unit} สูงกว่าปกติ ตรวจเลขอีกครั้ง`,
    };
  }

  return null;
}
