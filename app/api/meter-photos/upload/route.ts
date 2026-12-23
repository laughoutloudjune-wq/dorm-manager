import { NextResponse } from "next/server";
import {
  METER_PHOTO_BUCKET,
  METER_PHOTO_MAX_BYTES,
  METER_PHOTO_RETENTION_DAYS,
  authorizeMeterPhoto,
  isMeterUtility,
  monthStart,
  type MeterPhotoSource,
} from "@/lib/meter-photos";

/**
 * Stores one meter photo. Callers are the meter-staff LIFF (LINE access token),
 * the admin Meters page (meter.edit) and the move-out wizard (tenant.edit,
 * `moveOut=1`). The storage path is built here from validated ids — never from
 * a client-supplied path — and a replacement photo overwrites the row and
 * removes the old object, so a retake never leaves an orphan.
 */
export async function POST(req: Request) {
  try {
    const form = await req.formData();
    const file = form.get("file");
    const accessToken = String(form.get("accessToken") ?? "");
    const roomId = String(form.get("roomId") ?? "");
    const utility = form.get("utility");
    const isMoveOut = form.get("moveOut") === "1";
    const tenantId = String(form.get("tenantId") ?? "");
    const month = monthStart(form.get("readingMonth")) ?? (isMoveOut ? monthStart(new Date().toISOString().slice(0, 7)) : null);

    if (!(file instanceof File)) return NextResponse.json({ error: "Missing photo." }, { status: 400 });
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
      return NextResponse.json({ error: "Photo must be a JPEG, PNG or WebP image." }, { status: 400 });
    }
    if (file.size > METER_PHOTO_MAX_BYTES) {
      return NextResponse.json({ error: "Photo is too large." }, { status: 413 });
    }
    if (!roomId || !isMeterUtility(utility) || !month || (isMoveOut && !tenantId)) {
      return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    }
    if (isMoveOut && accessToken) {
      return NextResponse.json({ error: "Move-out photos are admin-only." }, { status: 403 });
    }

    const auth = await authorizeMeterPhoto(req, accessToken, isMoveOut ? "tenant.edit" : "meter.edit");
    if ("error" in auth) return auth.error;
    const { supabase, uploadedBy, via } = auth;
    const source: MeterPhotoSource = isMoveOut ? "move_out" : via === "line" ? "liff" : "admin";

    const { data: room } = await supabase.from("rooms").select("id").eq("id", roomId).maybeSingle();
    if (!room) return NextResponse.json({ error: "Room not found." }, { status: 404 });

    const path = isMoveOut
      ? `move-out/${tenantId}/${utility}-${Date.now()}.jpg`
      : `${month.slice(0, 7)}/${roomId}/${utility}-${Date.now()}.jpg`;

    const { error: uploadError } = await supabase.storage
      .from(METER_PHOTO_BUCKET)
      .upload(path, Buffer.from(await file.arrayBuffer()), { contentType: file.type, upsert: false });
    if (uploadError) return NextResponse.json({ error: uploadError.message }, { status: 500 });

    // Replace any earlier photo for the same slot.
    const slot = supabase.from("meter_photos").select("id,storage_path").eq("utility", utility);
    const { data: previous } = await (isMoveOut
      ? slot.eq("source", "move_out").eq("tenant_id", tenantId)
      : slot.neq("source", "move_out").eq("room_id", roomId).eq("reading_month", month)
    ).maybeSingle();

    const row = {
      room_id: roomId,
      tenant_id: isMoveOut ? tenantId : null,
      reading_month: month,
      utility,
      source,
      storage_path: path,
      uploaded_by: uploadedBy,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + METER_PHOTO_RETENTION_DAYS * 86_400_000).toISOString(),
    };
    const { error: dbError } = previous
      ? await supabase.from("meter_photos").update(row).eq("id", previous.id)
      : await supabase.from("meter_photos").insert(row);
    if (dbError) {
      await supabase.storage.from(METER_PHOTO_BUCKET).remove([path]);
      return NextResponse.json({ error: dbError.message }, { status: 500 });
    }
    if (previous?.storage_path && previous.storage_path !== path) {
      await supabase.storage.from(METER_PHOTO_BUCKET).remove([previous.storage_path]);
    }

    const { data: signed } = await supabase.storage.from(METER_PHOTO_BUCKET).createSignedUrl(path, 3600);
    return NextResponse.json({ success: true, url: signed?.signedUrl ?? null });
  } catch (error: any) {
    return NextResponse.json({ error: error?.message ?? "Unexpected server error." }, { status: 500 });
  }
}
