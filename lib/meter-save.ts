// Decides what a meter-readings save may actually write. Both save routes use it
// (the only two writers of meter_readings, see CLAUDE.md) so they cannot disagree.
//
// Convention: a current reading of 0 means "not entered". Two things follow:
//  - a blank box never overwrites a number somebody already stored, and
//  - a room with nothing entered at all is not created as a row of zeros.
// A page may also say which utility it actually edited (`*_changed`); a utility it did
// not edit keeps whatever is stored, so two people saving from different pages cannot
// wipe each other's numbers with an old copy.

export type StoredReading = {
  previous_electricity: number;
  current_electricity: number;
  electricity_usage: number;
  previous_water: number;
  current_water: number;
  water_usage: number;
  previous_source?: string | null;
  rollover?: boolean | null;
};

export type IncomingReading = StoredReading & {
  room_id: string;
  reading_month: string;
  /** Present when the page tracks edits; absent for older pages already open. */
  electricity_changed?: boolean;
  water_changed?: boolean;
};

export type MergedReading = StoredReading & { room_id: string; reading_month: string };

const num = (value: unknown) => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export const readingKey = (roomId: string, month: string) => `${roomId}|${String(month).slice(0, 10)}`;

export function mergeMeterRows(
  rows: IncomingReading[],
  stored: Map<string, StoredReading>
): { payload: MergedReading[]; skipped: number } {
  const payload: MergedReading[] = [];
  let skipped = 0;

  for (const row of rows) {
    const existing = stored.get(readingKey(row.room_id, row.reading_month));

    const pick = (kind: "electricity" | "water") => {
      const changed = kind === "electricity" ? row.electricity_changed : row.water_changed;
      const incomingCurrent = num(row[`current_${kind}`]);
      const keepStored = (changed === false || incomingCurrent === 0) && existing && num(existing[`current_${kind}`]) > 0;
      if (keepStored) {
        return {
          previous: num(existing![`previous_${kind}`]),
          current: num(existing![`current_${kind}`]),
          usage: num(existing![`${kind}_usage` as const]),
        };
      }
      if (incomingCurrent === 0) {
        return { previous: num(row[`previous_${kind}`]), current: 0, usage: 0 };
      }
      return {
        previous: num(row[`previous_${kind}`]),
        current: incomingCurrent,
        usage: num(row[`${kind}_usage` as const]),
      };
    };

    const electricity = pick("electricity");
    const water = pick("water");

    // Nothing entered and nothing stored: do not create an all-zero row.
    if (!existing && electricity.current === 0 && water.current === 0) {
      skipped += 1;
      continue;
    }

    // Ticked by a person only. A page that did not touch the row keeps what is stored.
    const touched = row.electricity_changed !== false || row.water_changed !== false;
    const rollover =
      touched && typeof row.rollover === "boolean" ? row.rollover : Boolean(existing?.rollover);

    payload.push({
      room_id: row.room_id,
      reading_month: row.reading_month,
      previous_electricity: electricity.previous,
      current_electricity: electricity.current,
      electricity_usage: electricity.usage,
      previous_water: water.previous,
      current_water: water.current,
      water_usage: water.usage,
      previous_source: row.previous_source ?? existing?.previous_source ?? null,
      rollover,
    });
  }
  return { payload, skipped };
}
