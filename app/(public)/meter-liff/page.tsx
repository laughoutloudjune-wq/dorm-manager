"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { meterWarning } from "@/lib/meter-anomaly";
import { photoRequiredForMonth } from "@/lib/meter-photo-rules";
import { MeterPhotoButton } from "@/components/admin/MeterPhotoButton";
import { fetchMeterPhotoStatus } from "@/lib/meter-photo-client";

type LiffProfile = {
  userId: string;
  displayName: string;
  pictureUrl?: string;
};

type MeterRow = {
  room_id: string;
  room_number: string;
  building_name: string;
  reading_month: string;
  previous_electricity: number;
  current_electricity: number;
  electricity_usage: number;
  previous_water: number;
  current_water: number;
  water_usage: number;
};

type UtilityMode = "electricity" | "water";

const roomCompare = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

const floorFromRoom = (roomNumber: string) => {
  const digits = String(roomNumber ?? "").replace(/\D/g, "");
  if (!digits) return "-";
  if (digits.length <= 2) return digits[0] ?? "-";
  return digits.slice(0, -2);
};

const toNumber = (value: string | number | null | undefined) => {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

export default function MeterLiffPage() {
  const [profile, setProfile] = useState<LiffProfile | null>(null);
  const [accessToken, setAccessToken] = useState("");
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [message, setMessage] = useState<string | null>(null);

  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const [rows, setRows] = useState<MeterRow[]>([]);
  const [draftInputs, setDraftInputs] = useState<Record<string, string>>({});
  const [rates, setRates] = useState({ water_rate: 0, electricity_rate: 0 });
  const [loadingRows, setLoadingRows] = useState(false);
  const [saving, setSaving] = useState(false);

  const [mode, setMode] = useState<UtilityMode>("electricity");
  const [buildingFilter, setBuildingFilter] = useState("all");
  const [floorFilter, setFloorFilter] = useState("all");

  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  // Readings as loaded, to tell a changed reading (needs a photo) from an untouched one.
  const [originals, setOriginals] = useState<Record<string, number>>({});
  const [onlyPending, setOnlyPending] = useState(false);
  // "roomId:utility" → photo for the selected month. `photoMissing` is the set
  // the server refused to save for lack of a photo.
  const [photos, setPhotos] = useState<Record<string, string | null>>({});
  const [photoMissing, setPhotoMissing] = useState<Set<string>>(new Set());

  const loadPhotos = async () => {
    if (!accessToken) return;
    try {
      const list = await fetchMeterPhotoStatus({ accessToken }, month);
      setPhotos(Object.fromEntries(list.map((p) => [`${p.room_id}:${p.utility}`, p.url])));
    } catch {
      setPhotos({});
    }
  };

  const postJson = async (url: string, payload: Record<string, unknown>) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "ngrok-skip-browser-warning": "true",
      },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(data?.error ?? "Request failed"), { missing: data?.missing });
    return data;
  };

  const loadMeters = async () => {
    if (!accessToken) return;
    setLoadingRows(true);
    try {
      const data = await postJson("/api/admin-liff/meters", { accessToken, month });
      const nextRows = (data?.rows ?? []) as MeterRow[];
      setRows(nextRows);
      setRates(data?.rates ?? { water_rate: 0, electricity_rate: 0 });
      setOriginals(
        Object.fromEntries(
          nextRows.flatMap((row) => [
            [`${row.room_id}:electricity`, row.current_electricity],
            [`${row.room_id}:water`, row.current_water],
          ])
        )
      );
      setDraftInputs(() => {
        const next: Record<string, string> = {};
        for (const row of nextRows) {
          next[`${row.room_id}:electricity`] =
            row.current_electricity === 0 ? "" : String(row.current_electricity);
          next[`${row.room_id}:water`] = row.current_water === 0 ? "" : String(row.current_water);
        }
        return next;
      });
      setMessage(null);
    } catch (error: any) {
      setMessage(error?.message ?? "โหลดข้อมูลมิเตอร์ไม่สำเร็จ");
    } finally {
      setLoadingRows(false);
    }
  };

  const saveMeters = async () => {
    if (!accessToken || rows.length === 0) return;
    setSaving(true);
    try {
      await postJson("/api/admin-liff/meters/actions", {
        accessToken,
        action: "save_all",
        // Only what was changed on this page; everything else stays as stored, so saving
        // here cannot overwrite numbers someone else entered from another page.
        rows: rows
          .map((row) => ({
            ...row,
            electricity_changed: row.current_electricity !== (originals[`${row.room_id}:electricity`] ?? 0),
            water_changed: row.current_water !== (originals[`${row.room_id}:water`] ?? 0),
          }))
          .filter((row) => row.electricity_changed || row.water_changed),
      });
      setPhotoMissing(new Set());
      setMessage("บันทึกมิเตอร์สำเร็จ");
      await loadMeters();
    } catch (error: any) {
      setPhotoMissing(
        new Set(((error?.missing ?? []) as Array<{ room_id: string; utility: string }>).map((m) => `${m.room_id}:${m.utility}`))
      );
      setMessage(error?.message ?? "บันทึกมิเตอร์ไม่สำเร็จ");
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    const boot = async () => {
      try {
        const { default: liff } = await import("@line/liff");
        const liffId = process.env.NEXT_PUBLIC_METER_LIFF_ID || process.env.NEXT_PUBLIC_ADMIN_LIFF_ID;
        if (!liffId) throw new Error("Missing NEXT_PUBLIC_METER_LIFF_ID");

        await liff.init({ liffId });
        if (!liff.isLoggedIn()) {
          liff.login({ redirectUri: window.location.href });
          return;
        }

        const p = await liff.getProfile();
        setProfile({ userId: p.userId, displayName: p.displayName, pictureUrl: p.pictureUrl });
        setAccessToken(liff.getAccessToken() || "");
      } catch (error: any) {
        setMessage(error?.message ?? "เชื่อมต่อ LINE LIFF ไม่สำเร็จ");
      } finally {
        setLoadingAuth(false);
      }
    };
    void boot();
  }, []);

  useEffect(() => {
    if (!accessToken) return;
    void loadMeters();
    void loadPhotos();
  }, [accessToken, month]);

  const buildingOptions = useMemo(() => {
    const set = new Set(rows.map((row) => row.building_name));
    return [...set].sort(roomCompare);
  }, [rows]);

  const floorOptions = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) {
      if (buildingFilter !== "all" && row.building_name !== buildingFilter) continue;
      set.add(floorFromRoom(row.room_number));
    }
    return [...set].sort(roomCompare);
  }, [rows, buildingFilter]);

  const visibleRows = useMemo(() => {
    const filtered = rows.filter((row) => {
      if (buildingFilter !== "all" && row.building_name !== buildingFilter) return false;
      if (floorFilter !== "all" && floorFromRoom(row.room_number) !== floorFilter) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      const byBuilding = a.building_name.localeCompare(b.building_name, undefined, {
        numeric: true,
        sensitivity: "base",
      });
      if (byBuilding !== 0) return byBuilding;
      return roomCompare(a.room_number, b.room_number);
    });
  }, [rows, buildingFilter, floorFilter]);

  const groupedVisibleRows = useMemo(() => {
    const map: Record<string, MeterRow[]> = {};
    for (const row of visibleRows) {
      if (!map[row.building_name]) map[row.building_name] = [];
      map[row.building_name].push(row);
    }
    return Object.entries(map).sort((a, b) => roomCompare(a[0], b[0]));
  }, [visibleRows]);

  const orderedRoomIds = useMemo(() => visibleRows.map((row) => row.room_id), [visibleRows]);

  const setCurrentValue = (roomId: string, utilityMode: UtilityMode, inputValue: string) => {
    const key = `${roomId}:${utilityMode}`;
    setDraftInputs((prev) => ({ ...prev, [key]: inputValue }));
    if (inputValue.trim() === "") return;

    const value = toNumber(inputValue);
    setRows((prev) =>
      prev.map((row) => {
        if (row.room_id !== roomId) return row;
        const next = { ...row };
        if (utilityMode === "electricity") {
          next.current_electricity = value;
          next.electricity_usage = next.current_electricity - next.previous_electricity;
        } else {
          next.current_water = value;
          next.water_usage = next.current_water - next.previous_water;
        }
        return next;
      })
    );
  };

  const commitIfEmpty = (roomId: string, utilityMode: UtilityMode) => {
    const key = `${roomId}:${utilityMode}`;
    if ((draftInputs[key] ?? "").trim() !== "") return;
    setRows((prev) =>
      prev.map((row) => {
        if (row.room_id !== roomId) return row;
        const next = { ...row };
        if (utilityMode === "electricity") {
          next.current_electricity = 0;
          next.electricity_usage = next.current_electricity - next.previous_electricity;
        } else {
          next.current_water = 0;
          next.water_usage = next.current_water - next.previous_water;
        }
        return next;
      })
    );
  };

  const focusNext = (roomId: string, utility: UtilityMode) => {
    if (utility === "electricity") {
      inputRefs.current[`${roomId}:water`]?.focus();
      return;
    }
    const idx = orderedRoomIds.indexOf(roomId);
    const nextId = idx >= 0 ? orderedRoomIds[idx + 1] : undefined;
    if (!nextId) return;
    inputRefs.current[`${nextId}:electricity`]?.focus();
    cardRefs.current[nextId]?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  const UTILITIES: UtilityMode[] = ["electricity", "water"];
  const valueOf = (row: MeterRow, u: UtilityMode) => (u === "electricity" ? row.current_electricity : row.current_water);
  const prevOf = (row: MeterRow, u: UtilityMode) => (u === "electricity" ? row.previous_electricity : row.previous_water);
  const usageOf = (row: MeterRow, u: UtilityMode) => (u === "electricity" ? row.electricity_usage : row.water_usage);

  // empty → nothing typed; needs_photo → changed reading without a photo; ok → done.
  const meterState = (row: MeterRow, u: UtilityMode): "empty" | "needs_photo" | "ok" => {
    const key = `${row.room_id}:${u}`;
    const current = valueOf(row, u);
    if (current === 0) return "empty";
    if (!photoRequiredForMonth(row.reading_month)) return "ok";
    const changed = current !== (originals[key] ?? 0);
    const hasPhoto = key in photos;
    if (photoMissing.has(key) && !hasPhoto) return "needs_photo";
    return changed && !hasPhoto ? "needs_photo" : "ok";
  };
  const roomDone = (row: MeterRow) => UTILITIES.every((u) => meterState(row, u) === "ok");

  const doneCount = rows.filter(roomDone).length;
  const needPhotoCount = rows.reduce(
    (n, row) => n + UTILITIES.filter((u) => meterState(row, u) === "needs_photo").length,
    0
  );
  const shownGroups = groupedVisibleRows
    .map(([name, list]) => [name, onlyPending ? list.filter((r) => !roomDone(r)) : list] as const)
    .filter(([, list]) => list.length > 0);

  const theme = {
    electricity: { label: "ไฟฟ้า", unit: "หน่วย", chip: "bg-amber-100 text-amber-800", ring: "focus:border-amber-500 focus:ring-amber-200", rate: rates.electricity_rate },
    water: { label: "น้ำ", unit: "หน่วย", chip: "bg-sky-100 text-sky-800", ring: "focus:border-sky-500 focus:ring-sky-200", rate: rates.water_rate },
  } as const;

  return (
    <div className="min-h-screen bg-slate-100 pb-28">
      <div className="sticky top-0 z-10 border-b border-slate-200 bg-white/95 px-3 pb-3 pt-3 backdrop-blur">
        <div className="mx-auto w-full max-w-md space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold text-slate-900">บันทึกมิเตอร์</h1>
            <input
              type="month"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="rounded-xl border border-slate-300 px-3 py-1.5 text-sm"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <select
              value={buildingFilter}
              onChange={(e) => {
                setBuildingFilter(e.target.value);
                setFloorFilter("all");
              }}
              className="rounded-xl border border-slate-300 px-2 py-2 text-sm"
            >
              <option value="all">ทุกอาคาร</option>
              {buildingOptions.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
            <select
              value={floorFilter}
              onChange={(e) => setFloorFilter(e.target.value)}
              className="rounded-xl border border-slate-300 px-2 py-2 text-sm"
            >
              <option value="all">ทุกชั้น</option>
              {floorOptions.map((f) => (
                <option key={f} value={f}>
                  ชั้น {f}
                </option>
              ))}
            </select>
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between text-xs text-slate-600">
              <span>
                เสร็จแล้ว {doneCount}/{rows.length} ห้อง
                {needPhotoCount > 0 && <span className="ml-2 font-semibold text-danger-600">ขาดรูป {needPhotoCount}</span>}
              </span>
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)} />
                เฉพาะที่ยังไม่เสร็จ
              </label>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-slate-200">
              <div
                className="h-full bg-success-500 transition-all"
                style={{ width: `${rows.length ? (doneCount / rows.length) * 100 : 0}%` }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="mx-auto w-full max-w-md space-y-3 px-3 pt-3">
        {message && (
          <div className="rounded-xl border border-slate-200 bg-white p-3 text-sm text-slate-700">{message}</div>
        )}

        {loadingAuth ? (
          <div className="rounded-2xl bg-white p-4 text-sm text-slate-500">กำลังเชื่อมต่อ LINE LIFF...</div>
        ) : loadingRows ? (
          <div className="rounded-2xl bg-white p-4 text-sm text-slate-500">กำลังโหลดข้อมูลมิเตอร์...</div>
        ) : shownGroups.length === 0 ? (
          <div className="rounded-2xl bg-white p-4 text-sm text-slate-500">
            {onlyPending && rows.length > 0 ? "ทุกห้องเสร็จแล้ว 🎉" : "ไม่พบข้อมูลห้องตามตัวกรองที่เลือก"}
          </div>
        ) : (
          shownGroups.map(([buildingName, buildingRows]) => (
            <section key={buildingName} className="space-y-3">
              <h2 className="px-1 text-xs font-semibold text-slate-600">อาคาร {buildingName}</h2>
              {buildingRows.map((row) => {
                const done = roomDone(row);
                return (
                  <div
                    key={row.room_id}
                    ref={(el) => {
                      cardRefs.current[row.room_id] = el;
                    }}
                    className={`rounded-2xl border bg-white p-3 shadow-sm ${done ? "border-success-300" : "border-slate-200"}`}
                  >
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-base font-semibold text-slate-900">ห้อง {row.room_number}</span>
                      {done && <span className="rounded-full bg-success-100 px-2 py-0.5 text-xs font-medium text-success-700">เสร็จแล้ว</span>}
                    </div>
                    <div className="space-y-3">
                      {UTILITIES.map((u) => {
                        const key = `${row.room_id}:${u}`;
                        const state = meterState(row, u);
                        const usage = usageOf(row, u);
                        const draft = draftInputs[key] ?? (valueOf(row, u) === 0 ? "" : String(valueOf(row, u)));
                        return (
                          <div key={u} className="rounded-xl bg-slate-50 p-2.5">
                            <div className="mb-1.5 flex items-center justify-between text-xs">
                              <span className={`rounded-full px-2 py-0.5 font-semibold ${theme[u].chip}`}>{theme[u].label}</span>
                              <span className="text-slate-500">ครั้งก่อน {prevOf(row, u)}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <input
                                ref={(el) => {
                                  inputRefs.current[key] = el;
                                }}
                                type="text"
                                inputMode="numeric"
                                enterKeyHint="next"
                                pattern="[0-9]*"
                                value={draft}
                                placeholder="เลขมิเตอร์ปัจจุบัน"
                                onChange={(e) => setCurrentValue(row.room_id, u, e.target.value)}
                                onBlur={() => commitIfEmpty(row.room_id, u)}
                                onKeyDown={(e) => {
                                  if (e.key !== "Enter") return;
                                  e.preventDefault();
                                  commitIfEmpty(row.room_id, u);
                                  focusNext(row.room_id, u);
                                }}
                                className={`h-12 min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 text-right text-xl font-semibold tabular-nums outline-none focus:ring-2 ${theme[u].ring}`}
                              />
                              <div className="w-24 text-right text-xs leading-tight">
                                {state === "empty" ? (
                                  <span className="text-slate-400">ยังไม่กรอก</span>
                                ) : (
                                  <>
                                    <div className={`text-base font-semibold ${usage < 0 ? "text-danger-600" : "text-slate-900"}`}>
                                      {usage} <span className="text-xs font-normal text-slate-500">{theme[u].unit}</span>
                                    </div>
                                    {usage < 0 ? (
                                      <div className="text-danger-600">ต่ำกว่าครั้งก่อน</div>
                                    ) : (
                                      <div className="text-slate-500">≈ ฿{(usage * toNumber(theme[u].rate)).toLocaleString()}</div>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>
                            <div className="mt-2 flex items-center gap-2">
                              <MeterPhotoButton
                                large
                                reading={{
                                  value: draft,
                                  onChange: (raw) => setCurrentValue(row.room_id, u, raw),
                                  onBlur: () => commitIfEmpty(row.room_id, u),
                                  previous: prevOf(row, u),
                                  usage,
                                  unit: theme[u].unit,
                                  warning: meterWarning({
                                    kind: u,
                                    previous: prevOf(row, u),
                                    current: valueOf(row, u),
                                    usage,
                                    rollover: false,
                                    canRollover: false,
                                  })?.message ?? null,
                                  saved: valueOf(row, u) === (originals[key] ?? 0),
                                }}
                                auth={{ accessToken }}
                                roomId={row.room_id}
                                utility={u}
                                readingMonth={row.reading_month}
                                hasPhoto={key in photos}
                                url={photos[key]}
                                highlight={state === "needs_photo"}
                                onUploaded={(url) => {
                                  setPhotos((prev) => ({ ...prev, [key]: url }));
                                  setPhotoMissing((prev) => {
                                    const next = new Set(prev);
                                    next.delete(key);
                                    return next;
                                  });
                                }}
                              />
                            </div>
                            {state !== "empty" && (() => {
                              const w = meterWarning({
                                kind: u,
                                previous: prevOf(row, u),
                                current: valueOf(row, u),
                                usage,
                                rollover: false,
                                canRollover: false,
                              });
                              return w ? (
                                <p className="mt-1 text-xs font-medium text-warning-700" role="status">⚠ {w.message}</p>
                              ) : null;
                            })()}
                            {state === "needs_photo" && (
                              <p className="mt-1 text-xs font-medium text-danger-600">ต้องถ่ายรูปมิเตอร์ก่อนบันทึก</p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </section>
          ))
        )}
      </div>

      {!loadingAuth && rows.length > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-10 border-t border-slate-200 bg-white/95 px-3 py-3 backdrop-blur">
          <div className="mx-auto w-full max-w-md">
            <button
              type="button"
              onClick={() => void saveMeters()}
              disabled={saving}
              className="h-12 w-full rounded-xl bg-primary-600 text-base font-semibold text-white disabled:opacity-60"
            >
              {saving
                ? "กำลังบันทึก..."
                : needPhotoCount > 0
                ? `บันทึก (ขาดรูป ${needPhotoCount} มิเตอร์)`
                : "บันทึกมิเตอร์ทั้งหมด"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
