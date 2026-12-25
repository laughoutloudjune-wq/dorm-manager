import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase-admin";
import { METER_PHOTO_BUCKET } from "@/lib/meter-photos";

/** Fails CLOSED, like the daily digest: no CRON_SECRET configured → refuse everything. */
const isAuthorized = (req: Request) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return req.headers.get("authorization") === `Bearer ${secret}`;
};

const BATCH = 500;

/**
 * Deletes meter photos past their expiry (60 days) (storage object first, then the
 * row, so a failed storage delete is retried on the next run instead of leaving
 * an orphaned file). Scheduled daily from vercel.json.
 */
async function handle(req: Request) {
  if (!isAuthorized(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const supabase = createAdminClient();
    const { data, error } = await supabase
      .from("meter_photos")
      .select("id,storage_path")
      .lt("expires_at", new Date().toISOString())
      .limit(BATCH);
    if (error) throw new Error(error.message);
    const expired = data ?? [];
    if (expired.length === 0) return NextResponse.json({ success: true, deleted: 0 });

    const { error: removeError } = await supabase.storage
      .from(METER_PHOTO_BUCKET)
      .remove(expired.map((r: any) => r.storage_path));
    if (removeError) throw new Error(removeError.message);

    const { error: deleteError } = await supabase
      .from("meter_photos")
      .delete()
      .in("id", expired.map((r: any) => r.id));
    if (deleteError) throw new Error(deleteError.message);

    return NextResponse.json({ success: true, deleted: expired.length, more: expired.length === BATCH });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message ?? "Unexpected error" }, { status: 500 });
  }
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
