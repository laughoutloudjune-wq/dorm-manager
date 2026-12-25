import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireAdminPermission } from "@/lib/admin-api-auth";
import { requireLineMeterAccess } from "@/lib/line-admin-auth";
import { createAdminClient } from "@/lib/supabase-admin";
import type { PermissionKey } from "@/lib/permissions";
import { METER_PHOTO_LAUNCH_MONTH, photoRequiredForMonth } from "@/lib/meter-photo-rules";

export { METER_PHOTO_LAUNCH_MONTH };

export const METER_PHOTO_BUCKET = "meter_photos";
export const METER_PHOTO_RETENTION_DAYS = 60;
/** Vercel caps a request body at ~4.5 MB; the client compresses to ~150 KB, this is the ceiling. */
export const METER_PHOTO_MAX_BYTES = 4 * 1024 * 1024;

export type MeterUtility = "electricity" | "water";
export type MeterPhotoSource = "admin" | "liff" | "move_out";

export const isMeterUtility = (value: unknown): value is MeterUtility =>
  value === "electricity" || value === "water";

/** "2026-10" or "2026-10-17" → "2026-10-01"; anything else → null. */
export const monthStart = (value: unknown): string | null => {
  const match = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(String(value ?? ""));
  return match ? `${match[1]}-${match[2]}-01` : null;
};

export type MeterPhotoAuth =
  | { supabase: SupabaseClient; uploadedBy: string; via: "line" | "admin" }
  | { error: NextResponse };

/**
 * A LINE access token means the meter-staff LIFF; otherwise the caller must be
 * an admin with `permission` (meter.edit for the Meters page, tenant.edit for
 * the move-out wizard).
 */
export async function authorizeMeterPhoto(
  req: Request,
  accessToken: string,
  permission: PermissionKey
): Promise<MeterPhotoAuth> {
  if (accessToken) {
    const auth = await requireLineMeterAccess(accessToken);
    if ("error" in auth) return { error: auth.error as NextResponse };
    return { supabase: createAdminClient(), uploadedBy: `line:${auth.profile.userId}`, via: "line" };
  }
  const auth = await requireAdminPermission(req, permission);
  if ("error" in auth) return { error: auth.error as NextResponse };
  return { supabase: auth.supabase, uploadedBy: `admin:${auth.user.id}`, via: "admin" };
}

type ReadingRowLike = {
  room_id: string;
  reading_month: string;
  current_electricity: number;
  current_water: number;
};

export type MissingMeterPhoto = { room_id: string; room_number: string; utility: MeterUtility };

/**
 * Rows whose reading is new or changed (and non-zero — zero is "not entered")
 * but has no photo for that room/month/utility. Unchanged rows never need a
 * photo, so re-saving an old month, or a LIFF save that sends every room, does
 * not trip over readings entered before photos were required.
 */
export async function findMissingMeterPhotos(
  supabase: SupabaseClient,
  rows: ReadingRowLike[]
): Promise<{ missing: MissingMeterPhoto[] } | { error: string }> {
  if (rows.length === 0) return { missing: [] };
  const months = [...new Set(rows.map((r) => r.reading_month))];

  const [existingRes, photosRes] = await Promise.all([
    supabase
      .from("meter_readings")
      .select("room_id,reading_month,current_electricity,current_water")
      .in("reading_month", months),
    supabase
      .from("meter_photos")
      .select("room_id,reading_month,utility")
      .in("reading_month", months.map((m) => monthStart(m) ?? m))
      .neq("source", "move_out"),
  ]);
  if (existingRes.error) return { error: existingRes.error.message };
  if (photosRes.error) return { error: photosRes.error.message };

  const key = (roomId: string, month: string) => `${roomId}|${month}`;
  const existing = new Map<string, { e: number; w: number }>();
  for (const r of existingRes.data ?? []) {
    existing.set(key(r.room_id, String(r.reading_month).slice(0, 10)), {
      e: Number(r.current_electricity ?? 0),
      w: Number(r.current_water ?? 0),
    });
  }
  const photoKeys = new Set(
    (photosRes.data ?? []).map((p) => `${key(p.room_id, String(p.reading_month).slice(0, 10))}|${p.utility}`)
  );

  const missingByRoom: Array<{ room_id: string; utility: MeterUtility }> = [];
  for (const row of rows) {
    // Months before photos were required (November 2026 and earlier) save without one.
    if (!photoRequiredForMonth(row.reading_month)) continue;
    const k = key(row.room_id, row.reading_month);
    const before = existing.get(k);
    const checks: Array<[MeterUtility, number, number]> = [
      ["electricity", Number(row.current_electricity ?? 0), before?.e ?? 0],
      ["water", Number(row.current_water ?? 0), before?.w ?? 0],
    ];
    for (const [utility, next, prev] of checks) {
      const photoKey = `${key(row.room_id, monthStart(row.reading_month) ?? row.reading_month)}|${utility}`;
      if (next > 0 && next !== prev && !photoKeys.has(photoKey)) {
        missingByRoom.push({ room_id: row.room_id, utility });
      }
    }
  }
  if (missingByRoom.length === 0) return { missing: [] };

  const { data: rooms, error } = await supabase
    .from("rooms")
    .select("id,room_number")
    .in("id", [...new Set(missingByRoom.map((m) => m.room_id))]);
  if (error) return { error: error.message };
  const numbers = new Map((rooms ?? []).map((r: any) => [r.id as string, String(r.room_number)]));
  return {
    missing: missingByRoom.map((m) => ({ ...m, room_number: numbers.get(m.room_id) ?? m.room_id })),
  };
}

export const describeMissingPhotos = (missing: MissingMeterPhoto[]) => {
  const shown = missing
    .slice(0, 8)
    .map((m) => `${m.room_number} (${m.utility === "electricity" ? "ไฟ" : "น้ำ"})`)
    .join(", ");
  const more = missing.length > 8 ? ` และอีก ${missing.length - 8} รายการ` : "";
  return `ต้องถ่ายรูปมิเตอร์ก่อนบันทึก: ${shown}${more}`;
};

/** Move-out: both utilities need a photo recorded for this tenant. */
export async function findMissingMoveOutPhotos(
  supabase: SupabaseClient,
  tenantId: string
): Promise<MeterUtility[] | { error: string }> {
  const { data, error } = await supabase
    .from("meter_photos")
    .select("utility")
    .eq("tenant_id", tenantId)
    .eq("source", "move_out");
  if (error) return { error: error.message };
  const have = new Set((data ?? []).map((p: any) => p.utility));
  return (["electricity", "water"] as MeterUtility[]).filter((u) => !have.has(u));
}


export type TenantMeterPhoto = { url: string; expires_at: string };
export type TenantMeterPhotos = {
  electricity: TenantMeterPhoto | null;
  water: TenantMeterPhoto | null;
  /** True when no photo is left for a month that should have had one, because it was deleted after the retention period. */
  expired: boolean;
  retention_days: number;
};

/**
 * A photo is gone (rather than not taken yet) once the reading month began more than
 * retention + 30 days ago: the photo is taken near the end of the month and expires
 * `retention` days later. Bills before photos were required never show the note.
 */
export function meterPhotosExpired(readingMonth: string, now: Date = new Date()): boolean {
  if (readingMonth < METER_PHOTO_LAUNCH_MONTH) return false;
  const start = new Date(`${readingMonth}T00:00:00Z`).getTime();
  return now.getTime() - start > (METER_PHOTO_RETENTION_DAYS + 30) * 86_400_000;
}

/**
 * The photos behind one room's reading month, as short-lived signed URLs. The caller
 * has ALREADY proven the viewer owns the invoice for this room and month; this does
 * no authorization of its own and must never take a room id from the client.
 */
export async function loadTenantMeterPhotos(
  supabase: SupabaseClient,
  roomId: string,
  readingMonth: string,
  now: Date = new Date()
): Promise<TenantMeterPhotos> {
  const empty: TenantMeterPhotos = {
    electricity: null,
    water: null,
    expired: false,
    retention_days: METER_PHOTO_RETENTION_DAYS,
  };
  const { data, error } = await supabase
    .from("meter_photos")
    .select("utility,storage_path,expires_at")
    .eq("room_id", roomId)
    .eq("reading_month", readingMonth)
    .neq("source", "move_out")
    .gt("expires_at", now.toISOString());
  if (error) return empty;
  const rows = (data ?? []) as Array<{ utility: MeterUtility; storage_path: string; expires_at: string }>;
  if (rows.length === 0) return { ...empty, expired: meterPhotosExpired(readingMonth, now) };

  const { data: signed } = await supabase.storage
    .from(METER_PHOTO_BUCKET)
    .createSignedUrls(rows.map((r) => r.storage_path), 3600);
  const urlByPath = new Map((signed ?? []).map((s) => [s.path, s.signedUrl]));
  const result = { ...empty };
  for (const row of rows) {
    const url = urlByPath.get(row.storage_path);
    if (url) result[row.utility] = { url, expires_at: row.expires_at };
  }
  return result;
}
