import { NextResponse } from "next/server";
import { METER_PHOTO_BUCKET, authorizeMeterPhoto, monthStart } from "@/lib/meter-photos";

/**
 * Which rooms already have a meter photo for a month (with a short-lived signed
 * URL to view it), so the LIFF and the Meters page can show a tick per reading.
 */
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const month = monthStart(body?.month);
    if (!month) return NextResponse.json({ error: "Invalid month." }, { status: 400 });

    const auth = await authorizeMeterPhoto(req, String(body?.accessToken ?? ""), "meter.edit");
    if ("error" in auth) return auth.error;

    const { data, error } = await auth.supabase
      .from("meter_photos")
      .select("room_id,utility,storage_path")
      .eq("reading_month", month)
      .neq("source", "move_out");
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    const rows = data ?? [];
    const { data: signed } = rows.length
      ? await auth.supabase.storage
          .from(METER_PHOTO_BUCKET)
          .createSignedUrls(rows.map((r: any) => r.storage_path), 3600)
      : { data: [] as Array<{ path: string | null; signedUrl: string }> };
    const urlByPath = new Map((signed ?? []).map((s) => [s.path, s.signedUrl]));

    return NextResponse.json({
      photos: rows.map((r: any) => ({
        room_id: r.room_id,
        utility: r.utility,
        url: urlByPath.get(r.storage_path) ?? null,
      })),
    });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message ?? "Unexpected server error." }, { status: 500 });
  }
}
