/** Browser-side helpers for meter photos: shrink before upload, then talk to /api/meter-photos/*. */

export type MeterPhotoAuth = { accessToken?: string; getBearer?: () => Promise<string | null | undefined> };
export type MeterPhotoUtility = "electricity" | "water";

const MAX_EDGE = 1280;
const JPEG_QUALITY = 0.7;

/**
 * Phone cameras produce 3–8 MB JPEGs; a meter dial stays perfectly legible at
 * 1280px / q0.7 (~100–200 KB). Falls back to the original file if the browser
 * cannot decode it, and the server rejects anything over its size ceiling.
 */
export async function compressMeterPhoto(file: File): Promise<File> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
    if (!blob) return file;
    if (blob.size >= file.size && file.type === "image/jpeg") return file;
    return new File([blob], "meter.jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}

const authHeaders = async (auth: MeterPhotoAuth): Promise<Record<string, string>> => {
  if (auth.accessToken) return {};
  const token = await auth.getBearer?.();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

export async function uploadMeterPhoto(args: {
  auth: MeterPhotoAuth;
  file: File;
  roomId: string;
  utility: MeterPhotoUtility;
  readingMonth: string;
  moveOutTenantId?: string;
}): Promise<{ url: string | null }> {
  const form = new FormData();
  form.set("file", await compressMeterPhoto(args.file));
  form.set("roomId", args.roomId);
  form.set("utility", args.utility);
  form.set("readingMonth", args.readingMonth);
  if (args.auth.accessToken) form.set("accessToken", args.auth.accessToken);
  if (args.moveOutTenantId) {
    form.set("moveOut", "1");
    form.set("tenantId", args.moveOutTenantId);
  }
  const response = await fetch("/api/meter-photos/upload", {
    method: "POST",
    headers: await authHeaders(args.auth),
    body: form,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error ?? "อัปโหลดรูปมิเตอร์ไม่สำเร็จ");
  return { url: data?.url ?? null };
}

export type MeterPhotoStatusRow = { room_id: string; utility: MeterPhotoUtility; url: string | null };

export async function fetchMeterPhotoStatus(auth: MeterPhotoAuth, month: string): Promise<MeterPhotoStatusRow[]> {
  const response = await fetch("/api/meter-photos/status", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await authHeaders(auth)) },
    body: JSON.stringify({ month, accessToken: auth.accessToken }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error ?? "โหลดรูปมิเตอร์ไม่สำเร็จ");
  return data?.photos ?? [];
}
