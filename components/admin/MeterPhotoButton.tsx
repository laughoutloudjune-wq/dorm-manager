"use client";

import { useRef, useState } from "react";
import { Camera, Check, Image as ImageIcon, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Modal } from "@/components/ui/Modal";
import {
  uploadMeterPhoto,
  type MeterPhotoAuth,
  type MeterPhotoUtility,
} from "@/lib/meter-photo-client";

/** The reading box shown beside the photo in the popup. It edits the same value as the page's own box. */
export type MeterPhotoReading = {
  value: string | number;
  onChange: (raw: string) => void;
  onBlur?: () => void;
  previous: number;
  usage: number;
  unit: string;
  warning?: string | null;
  /** True when the value equals what is stored. Leave undefined when the page cannot tell. */
  saved?: boolean;
};

/**
 * Camera button for one meter. Opens the phone camera (or a file picker on
 * desktop), shrinks the picture, uploads it, and turns into a green tick that
 * links to the photo. `highlight` marks a reading the server refused to save
 * because its photo is missing.
 */
export function MeterPhotoButton({
  auth,
  roomId,
  utility,
  readingMonth,
  moveOutTenantId,
  url,
  hasPhoto,
  highlight,
  onUploaded,
  label,
  large,
  compact,
  reading,
}: {
  auth: MeterPhotoAuth;
  roomId: string;
  utility: MeterPhotoUtility;
  readingMonth: string;
  moveOutTenantId?: string;
  url?: string | null;
  hasPhoto: boolean;
  highlight?: boolean;
  onUploaded: (url: string | null) => void;
  label?: string;
  /** Full-width touch-sized button (LINE meter app). */
  large?: boolean;
  /** Icon-only, same height as a table input, so it can sit beside the reading box. */
  compact?: boolean;
  /** When given, the photo popup also has a box to type this meter's reading. */
  reading?: MeterPhotoReading;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState(false);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const result = await uploadMeterPhoto({ auth, file, roomId, utility, readingMonth, moveOutTenantId });
      onUploaded(result.url);
    } catch (error: any) {
      toast.error(error?.message ?? "อัปโหลดรูปมิเตอร์ไม่สำเร็จ");
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const tone = hasPhoto
    ? "border-success-300 bg-success-50 text-success-700"
    : highlight
    ? "border-danger-400 bg-danger-50 text-danger-700"
    : "border-slate-300 bg-white text-slate-600";

  return (
    <span className={large ? "flex w-full items-center gap-2" : "inline-flex shrink-0 items-center gap-1"}>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(event) => void handleFile(event.target.files?.[0])}
      />
      <button
        type="button"
        disabled={busy}
        onClick={() => inputRef.current?.click()}
        aria-label={hasPhoto ? "ถ่ายรูปมิเตอร์ใหม่" : "ถ่ายรูปมิเตอร์"}
        className={`${large ? "flex h-11 flex-1 justify-center gap-2 text-sm" : compact ? "inline-flex h-[34px] w-[34px] justify-center" : "inline-flex h-8 gap-1 text-xs"} items-center rounded-control border px-2 font-medium ${tone} disabled:opacity-60`}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : hasPhoto ? (
          <Check className="h-3.5 w-3.5" />
        ) : (
          <Camera className="h-3.5 w-3.5" />
        )}
        {compact ? null : large ? (busy ? "กำลังอัปโหลด..." : hasPhoto ? "มีรูปแล้ว · ถ่ายใหม่" : "ถ่ายรูปมิเตอร์") : label}
      </button>
      {hasPhoto && url && compact && (
        <button
          type="button"
          onClick={() => setViewing(true)}
          aria-label="ดูรูปมิเตอร์"
          title="ดูรูป"
          className="inline-flex h-[34px] w-[34px] items-center justify-center rounded-control border border-slate-200 text-primary-600 hover:bg-slate-50"
        >
          <ImageIcon className="h-3.5 w-3.5" />
        </button>
      )}
      {hasPhoto && url && !compact && (
        <button
          type="button"
          onClick={() => setViewing(true)}
          className={large ? "shrink-0 px-2 text-sm text-primary-600 underline" : "text-2xs text-primary-600 underline"}
        >
          ดูรูป
        </button>
      )}
      {url && (
        <Modal isOpen={viewing} onClose={() => setViewing(false)} title="รูปมิเตอร์" size="lg">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={url}
            alt="รูปมิเตอร์"
            className={`mx-auto w-auto max-w-full rounded-control object-contain ${reading ? "max-h-[55vh]" : "max-h-[75vh]"}`}
          />
          {reading && (
            <div className="mt-3 space-y-1.5 rounded-control bg-slate-50 p-3">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>ครั้งก่อน {reading.previous}</span>
                <span className={reading.usage < 0 ? "font-semibold text-danger-600" : ""}>
                  ใช้ไป {reading.usage} {reading.unit}
                </span>
              </div>
              <input
                type="text"
                inputMode="numeric"
                autoFocus={!large}
                placeholder="เลขมิเตอร์ปัจจุบัน"
                value={reading.value === 0 ? "" : String(reading.value)}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => reading.onChange(event.target.value)}
                onBlur={() => reading.onBlur?.()}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  reading.onBlur?.();
                  setViewing(false);
                }}
                className="h-12 w-full rounded-control border border-slate-300 bg-white px-3 text-right text-xl font-semibold tabular-nums outline-none focus:ring-2 focus:ring-primary-500/30"
              />
              {reading.warning && (
                <p className="text-xs font-medium text-warning-700" role="status">
                  ⚠ {reading.warning}
                </p>
              )}
              <p className={`text-xs ${reading.saved ? "text-success-700" : "text-slate-500"}`}>
                {reading.saved
                  ? "✓ บันทึกแล้ว"
                  : "ยังไม่ได้บันทึก — เลขนี้เปลี่ยนในตารางแล้ว แต่ต้องกดปุ่มบันทึกของหน้าก่อน"}
              </p>
            </div>
          )}
        </Modal>
      )}
    </span>
  );
}
