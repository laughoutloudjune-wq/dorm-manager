/** Photos were first required for December 2026 readings; earlier months have none to attach. */
export const METER_PHOTO_LAUNCH_MONTH = "2026-12-01";

/** Whether a reading for this month must come with a photo. Accepts "2026-11", "2026-11-01". */
export const photoRequiredForMonth = (readingMonth: string): boolean =>
  String(readingMonth).slice(0, 7) >= METER_PHOTO_LAUNCH_MONTH.slice(0, 7);
