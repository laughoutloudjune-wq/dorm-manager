import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase-admin";
import { requireLineMeterAccess } from "@/lib/line-admin-auth";
import { findMissingMeterPhotos, describeMissingPhotos } from "@/lib/meter-photos";
import { mergeMeterRows, readingKey, type IncomingReading, type StoredReading } from "@/lib/meter-save";

/** Meter readings are physical measurements — never negative, never absurdly large. */
const toNumber = (value: unknown) => {
  const parsed = Number(value ?? 0);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
};

const normalizeDate = (value: unknown) => {
  const raw = String(value ?? "");
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
};

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const accessToken = String(body?.accessToken ?? "");
    const action = String(body?.action ?? "");
    if (!accessToken || action !== "save_all") {
      return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    }
    const auth = await requireLineMeterAccess(accessToken);
    if ("error" in auth) return auth.error;

    const rawRows = Array.isArray(body?.rows) ? body.rows : [];
    if (rawRows.length === 0) {
      return NextResponse.json({ error: "No meter rows to save" }, { status: 400 });
    }

    const payload = rawRows
      .map((row: any) => {
        const readingMonth = normalizeDate(row?.reading_month);
        const roomId = String(row?.room_id ?? "");
        if (!readingMonth || !roomId) return null;
        const previousElectricity = toNumber(row?.previous_electricity);
        const currentElectricity = toNumber(row?.current_electricity);
        const electricityUsage = toNumber(row?.electricity_usage);
        const previousWater = toNumber(row?.previous_water);
        const currentWater = toNumber(row?.current_water);
        const waterUsage = toNumber(row?.water_usage);
        return {
          room_id: roomId,
          reading_month: readingMonth,
          previous_electricity: previousElectricity,
          current_electricity: currentElectricity,
          electricity_usage: electricityUsage,
          previous_water: previousWater,
          current_water: currentWater,
          water_usage: waterUsage,
          electricity_changed: typeof row?.electricity_changed === "boolean" ? row.electricity_changed : undefined,
          water_changed: typeof row?.water_changed === "boolean" ? row.water_changed : undefined,
        } as IncomingReading;
      })
      .filter(Boolean) as IncomingReading[];

    if (payload.length === 0) {
      return NextResponse.json({ error: "No valid meter rows to save" }, { status: 400 });
    }

    const supabase = createAdminClient();

    // What is stored now decides what a blank or untouched box may write (see lib/meter-save.ts).
    const { data: storedRows, error: storedError } = await supabase
      .from("meter_readings")
      .select("room_id,reading_month,previous_electricity,current_electricity,electricity_usage,previous_water,current_water,water_usage,previous_source,rollover_electricity,rollover_water")
      .in("reading_month", [...new Set(payload.map((r) => r.reading_month))])
      .in("room_id", [...new Set(payload.map((r) => r.room_id))]);
    if (storedError) return NextResponse.json({ error: storedError.message }, { status: 500 });
    const storedMap = new Map<string, StoredReading>(
      (storedRows ?? []).map((r: any) => [readingKey(r.room_id, r.reading_month), r as StoredReading])
    );
    const merged = mergeMeterRows(payload, storedMap);
    if (merged.payload.length === 0) {
      return NextResponse.json({ success: true, saved: 0, skipped: merged.skipped });
    }
    // Legacy water columns mirror the merged water values.
    const toWrite = merged.payload.map((r) => ({
      ...r,
      previous_reading: r.previous_water,
      current_reading: r.current_water,
      usage: r.water_usage,
    }));

    // Every new or changed reading must be backed by a photo of the meter.
    const photoCheck = await findMissingMeterPhotos(supabase, merged.payload as any[]);
    if ("error" in photoCheck) return NextResponse.json({ error: photoCheck.error }, { status: 500 });
    if (photoCheck.missing.length > 0) {
      return NextResponse.json(
        { error: describeMissingPhotos(photoCheck.missing), missing: photoCheck.missing },
        { status: 422 }
      );
    }

    const { error } = await supabase.from("meter_readings").upsert(toWrite, {
      onConflict: "room_id,reading_month",
    });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ success: true, saved: merged.payload.length, skipped: merged.skipped });
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message ?? "Unexpected server error" },
      { status: 500 }
    );
  }
}
