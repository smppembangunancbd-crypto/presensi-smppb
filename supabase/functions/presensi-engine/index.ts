import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

// =========================================================================
// KONFIGURASI WEB PUSH (VAPID), SUPABASE, TELEGRAM & GOOGLE APPS SCRIPT
// =========================================================================
const VAPID_PUBLIC_KEY = (Deno.env.get("VAPID_PUBLIC_KEY") || "").trim();
const VAPID_PRIVATE_KEY = (Deno.env.get("VAPID_PRIVATE_KEY") || "").trim();
const VAPID_SUBJECT = (
  Deno.env.get("VAPID_SUBJECT") || "mailto:smppembanguncbd@gmail.com"
).trim();

const ORTU_BASE_URL_RAW = (Deno.env.get("ORTU_BASE_URL") || "").trim();
const ORTU_BASE_URL = ORTU_BASE_URL_RAW
  ? ORTU_BASE_URL_RAW.endsWith("/")
    ? ORTU_BASE_URL_RAW
    : `${ORTU_BASE_URL_RAW}/`
  : "/";

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
} else {
  console.warn(
    "WEB_PUSH_DISABLED: VAPID_PUBLIC_KEY atau VAPID_PRIVATE_KEY belum diatur."
  );
}

const SUPABASE_URL = (
  Deno.env.get("SUPABASE_URL") || "https://kjgobmqkrzbmwfgfqtuv.supabase.co"
).trim();

const SUPABASE_SERVICE_ROLE_KEY = (
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
  Deno.env.get("SUPABASE_ANON_KEY") ||
  ""
).trim();

const TELEGRAM_BOT_TOKEN = (Deno.env.get("TELEGRAM_BOT_TOKEN") || "").trim();
const TELEGRAM_LOG_CHAT_ID = (Deno.env.get("TELEGRAM_LOG_CHAT_ID") || "").trim();

// Chat ID Kepala Sekolah untuk CC senyap notifikasi guru
const KEPSEK_TELEGRAM_CHAT_ID = (
  Deno.env.get("KEPSEK_TELEGRAM_CHAT_ID") || ""
).trim();

const GAS_WEBAPP_URL = (
  Deno.env.get("GAS_WEBAPP_URL") ||
  "https://script.google.com/macros/s/AKfycbxoHDxpP-2ozkzJWzfujR8SA2iqJc-ToHCo5cLsNFTFD3r5EyIWtqItsxrvxPbBGnM/exec"
).trim();

const NAMA_SEKOLAH = Deno.env.get("NAMA_SEKOLAH") || "SMP Pembangunan";
const JAM_MASUK_DEFAULT = Deno.env.get("JAM_MASUK_DEFAULT") || "07:00";
const TOLERANSI_MENIT = Number(Deno.env.get("TOLERANSI_MENIT") || "15");
const SCHEDULE_CACHE_TTL_MS = 30000;
const GAS_FETCH_TIMEOUT_MS = 22000;
const GAS_SCHEDULE_TIMEOUT_MS = Math.min(GAS_FETCH_TIMEOUT_MS, 8500);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Content-Type": "application/json",
};

// =========================================================================
// TEMPLATE NOTIFIKASI RESMI (TELEGRAM HTML & WEB PUSH)
// =========================================================================
const NOTIF_TEMPLATES = {
  TEMPLATE_MASUK:
    "Assalamualaikum Wr. Wb.\nYth. Bapak/Ibu Wali Murid dari <b>{NAMA}</b> (Kelas {KELAS}), kami informasikan bahwa ananda telah tercatat <b>{STATUS}</b> di {SEKOLAH} pada {TANGGAL} pukul <b>{JAM} WIB</b>. Terima kasih.",
  TEMPLATE_PULANG:
    "Assalamualaikum Wr. Wb.\nYth. Bapak/Ibu Wali Murid dari <b>{NAMA}</b> (Kelas {KELAS}), kami informasikan bahwa ananda telah tercatat <b>PULANG</b> dari {SEKOLAH} pada {TANGGAL} pukul <b>{JAM} WIB</b>. Semoga selamat sampai di rumah.",
  TEMPLATE_PULANG_AWAL:
    "Assalamualaikum Wr. Wb.\nYth. Bapak/Ibu Wali Murid dari <b>{NAMA}</b> (Kelas {KELAS}), kami informasikan ananda tercatat <b>PULANG LEBIH AWAL</b> dari {SEKOLAH} pada {TANGGAL} pukul <b>{JAM} WIB</b> karena <b>{ALASAN}</b>. Terima kasih.",
  TEMPLATE_TERLAMBAT:
    "Assalamualaikum Wr. Wb.\nYth. Bapak/Ibu Wali Murid dari <b>{NAMA}</b> (Kelas {KELAS}), kami informasikan ananda hadir <b>TERLAMBAT</b> di {SEKOLAH} pada {TANGGAL} pukul <b>{JAM} WIB</b>. Mohon kerja sama Bapak/Ibu untuk mengingatkan ananda agar berangkat lebih awal. Terima kasih.",
};

export type LeaveJenis = "IZIN" | "SAKIT" | "DINAS";

interface ScheduleEntry {
  jamMasuk?: string;
  toleransi?: number | string;
  jamPulang?: string;
  statusHari?: string;
  isPulangAwal?: boolean;
  alasanPulangAwal?: string;
}

interface GasScheduleBundle {
  fetchedAt: number;
  tanggalIso: string;
  siswa: ScheduleEntry | null;
  guru: ScheduleEntry | null;
  kepsek: ScheduleEntry | null;
  userSchedules: Record<string, ScheduleEntry>;
  pulangAwalMap: Record<string, string>;
  globalPulangAwalReason: string;
  globalPulangAwalJam: string;
}

let cachedGasSchedule: GasScheduleBundle = {
  fetchedAt: 0,
  tanggalIso: "",
  siswa: null,
  guru: null,
  kepsek: null,
  userSchedules: {},
  pulangAwalMap: {},
  globalPulangAwalReason: "",
  globalPulangAwalJam: "",
};

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// =========================================================================
// UTILITAS UMUM
// =========================================================================
function escapeTelegramHtml(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeLeaveJenis(raw: unknown): LeaveJenis {
  const s = String(raw || "").trim().toUpperCase();
  if (s.includes("SAKIT")) return "SAKIT";
  if (s.includes("DINAS") || s.includes("DL") || s.includes("TUGAS")) {
    return "DINAS";
  }
  return "IZIN";
}

function isLeaveRecord(rec: Record<string, unknown> | null | undefined): boolean {
  if (!rec) return false;
  const mode = String(rec.mode || "").trim().toUpperCase();
  const approval = String(rec.approval_status || "").trim().toUpperCase();
  const status = String(rec.status_kehadiran || rec.status || "")
    .trim()
    .toUpperCase();
  const metode = String(rec.metode || "").trim().toUpperCase();
  const hasLeaveId =
    rec.source_leave_id !== null &&
    rec.source_leave_id !== undefined &&
    String(rec.source_leave_id).trim() !== "";

  return (
    ["LEAVE", "IZIN", "SAKIT", "DINAS"].includes(mode) ||
    hasLeaveId ||
    ["PENDING", "APPROVED", "REJECTED"].includes(approval) ||
    status.includes("IZIN") ||
    status.includes("SAKIT") ||
    status.includes("DINAS") ||
    status.includes("PENDING") ||
    metode.includes("APPROVAL") ||
    metode.includes("IZIN") ||
    metode.includes("SAKIT") ||
    metode.includes("DINAS") ||
    metode.includes("_PENDING")
  );
}

function normalizeTimeColon(val: unknown): string {
  return String(val || "").trim().replace(/\./g, ":");
}

function timeToMinutes(hhmm: string): number {
  const match = normalizeTimeColon(hhmm).match(/(\d{1,2}):(\d{2})/);
  if (!match) return -1;
  return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
}

function normalizeDateToIso(rawVal: unknown, fallbackIso: string): string {
  const str = String(rawVal || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(str)) {
    const p = str.split("/");
    return `${p[2]}-${p[1]}-${p[0]}`;
  }
  if (/^\d{2}-\d{2}-\d{4}$/.test(str)) {
    const p = str.split("-");
    return `${p[2]}-${p[1]}-${p[0]}`;
  }
  return fallbackIso;
}

function isoToSlash(iso: string): string {
  const p = String(iso || "").split("-");
  return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : iso;
}

function listDatesInRange(startIso: string, endIso: string): string[] {
  const result: string[] = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startIso)) return result;
  const safeEnd = /^\d{4}-\d{2}-\d{2}$/.test(endIso) ? endIso : startIso;
  const [sy, sm, sd] = startIso.split("-").map(Number);
  const [ey, em, ed] = safeEnd.split("-").map(Number);
  const cur = new Date(Date.UTC(sy, sm - 1, sd, 5, 0, 0));
  const end = new Date(Date.UTC(ey, em - 1, ed, 5, 0, 0));
  while (cur <= end) {
    result.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return result;
}

function runInBackground(promise: Promise<unknown>) {
  // @ts-ignore Supabase Edge Runtime global
  if (
    typeof EdgeRuntime !== "undefined" &&
    typeof EdgeRuntime.waitUntil === "function"
  ) {
    // @ts-ignore
    EdgeRuntime.waitUntil(promise);
    return null;
  }
  return promise;
}

function isKepalaSekolah(
  userRow: Record<string, unknown>,
  idUser: string
): boolean {
  const upperId = idUser.trim().toUpperCase();
  const kj = String(userRow?.kelas_jabatan || "").trim().toUpperCase();
  const role = String(userRow?.role || userRow?.peran || "").trim().toUpperCase();
  return (
    upperId.startsWith("KEPSEK") ||
    kj.includes("KEPALA SEKOLAH") ||
    kj.includes("KEPSEK") ||
    role === "KEPSEK" ||
    role === "KEPALA_SEKOLAH"
  );
}

function isTendikJabatan(text: string): boolean {
  const upper = String(text || "").trim().toUpperCase();
  return [
    "GURU",
    "TENDIK",
    "TENAGA KEPENDIDIKAN",
    "PEGAWAI",
    "OPERATOR",
    "TATA USAHA",
    "TU",
    "STAF",
    "STAFF",
    "KEPALA",
    "KEPSEK",
    "PUSTAKAWAN",
    "LABORAN",
    "PENJAGA",
    "SATPAM",
  ].some((kw) => upper.includes(kw));
}

function resolveUserRole(
  userRow: Record<string, unknown>,
  idUser: string
): "GURU" | "SISWA" {
  if (isKepalaSekolah(userRow, idUser)) return "GURU";

  const rawRole = String(userRow?.role || userRow?.peran || "").trim().toUpperCase();
  if (rawRole === "SISWA") return "SISWA";
  if (
    rawRole &&
    (isTendikJabatan(rawRole) || ["ADMIN", "PEGAWAI"].includes(rawRole))
  ) {
    return "GURU";
  }

  const upperId = idUser.trim().toUpperCase();
  const kj = String(userRow?.kelas_jabatan || userRow?.jabatan || "")
    .trim()
    .toUpperCase();
  if (
    ["GURU", "TENDIK", "NIP", "NIPY", "PTK"].some((p) => upperId.startsWith(p)) ||
    isTendikJabatan(kj)
  ) {
    return "GURU";
  }
  return "SISWA";
}

function collectTelegramRecipients(
  user: Record<string, unknown> | null,
  peran: "GURU" | "SISWA",
  isKepsek: boolean,
  extraChatIds: string[] = []
): string[] {
  const raw = [
    ...extraChatIds,
    ...String(user?.telegram_chat_id || "").split(","),
    ...String(user?.telegram_chat_id_2 || "").split(","),
  ]
    .map((s) => String(s || "").trim())
    .filter(Boolean);

  if (peran === "GURU" && !isKepsek && KEPSEK_TELEGRAM_CHAT_ID) {
    raw.push(KEPSEK_TELEGRAM_CHAT_ID);
  }
  return [...new Set(raw)];
}

function getWibTimestamp(isoString?: string) {
  const dateObj = isoString ? new Date(isoString) : new Date();
  const tanggalIso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(dateObj);

  const tanggalSlash = new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(dateObj);

  const tanggalDash = tanggalSlash.replace(/\//g, "-");

  const jam = normalizeTimeColon(
    new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(dateObj)
  );

  const weekdayEn = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jakarta",
    weekday: "short",
  }).format(dateObj);

  return {
    tanggalIso,
    tanggalSlash,
    tanggalDash,
    jam,
    jamMenit: jam.slice(0, 5),
    weekdayEn,
    isSaturdayWib: weekdayEn === "Sat",
    isWeekendWib: weekdayEn === "Sat" || weekdayEn === "Sun",
  };
}

// =========================================================================
// NOTIFIKASI: TELEGRAM & WEB PUSH
// =========================================================================
async function sendTelegramMessage(
  chatId: string,
  message: string,
  maxRetries = 3
): Promise<{ ok: boolean; raw: unknown }> {
  if (!TELEGRAM_BOT_TOKEN || !chatId) {
    return { ok: false, raw: "Token atau chat_id kosong" };
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: String(message || ""),
            parse_mode: "HTML",
            disable_web_page_preview: true,
          }),
        }
      );

      const json = await res.json();
      if (res.ok && json?.ok === true) return { ok: true, raw: json };

      if (res.status === 429 && attempt < maxRetries) {
        const retryAfterSec = Number(json?.parameters?.retry_after || 3);
        const waitMs = Math.min(Math.max(retryAfterSec, 1), 15) * 1000 + 250;
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }

      console.error("Telegram API Error:", chatId, json);
      return { ok: false, raw: json };
    } catch (e) {
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 800 * attempt));
        continue;
      }
      return { ok: false, raw: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ok: false, raw: "MAX_RETRIES_EXCEEDED" };
}

async function deleteTelegramMessage(
  chatId: string,
  messageId: number
): Promise<boolean> {
  if (!TELEGRAM_BOT_TOKEN || !chatId || !messageId) return false;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
        }),
      }
    );
    const json = await res.json();
    if (!res.ok || json?.ok !== true) {
      console.warn("TG_DELETE_MSG_WARN:", chatId, messageId, json?.description);
      return false;
    }
    return true;
  } catch (err) {
    console.error("TG_DELETE_MSG_ERR:", chatId, messageId, err);
    return false;
  }
}

async function sendWebPushToUser(
  idUser: string,
  payload: {
    title: string;
    body: string;
    url?: string;
    jenis?: string;
    event?: string;
  }
): Promise<{ sent: number; removed: number }> {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    return { sent: 0, removed: 0 };
  }

  const cleanId = String(idUser || "").trim().toUpperCase();
  if (!cleanId) return { sent: 0, removed: 0 };

  const { data: subs, error } = await supabase
    .from("push_subscriptions")
    .select("id, endpoint, p256dh, auth")
    .eq("id_user", cleanId);

  if (error || !subs || subs.length === 0) {
    return { sent: 0, removed: 0 };
  }

  const targetUrl =
    payload.url || `${ORTU_BASE_URL}?id=${encodeURIComponent(cleanId)}`;

  const messageString = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: targetUrl,
    data: {
      url: targetUrl,
      id_user: cleanId,
      ...(payload.jenis ? { jenis: payload.jenis } : {}),
      ...(payload.event ? { event: payload.event } : {}),
    },
  });

  let sent = 0;
  const expiredIds: number[] = [];

  await Promise.allSettled(
    subs.map(async (sub: any) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          messageString,
          { urgency: "high", TTL: 3600 }
        );
        sent++;
      } catch (err: any) {
        const statusCode = Number(err?.statusCode || err?.status || 0);
        if (statusCode === 404 || statusCode === 410) {
          expiredIds.push(sub.id);
        } else {
          console.error("Gagal kirim Web Push:", statusCode, err?.message || err);
        }
      }
    })
  );

  if (expiredIds.length > 0) {
    await supabase.from("push_subscriptions").delete().in("id", expiredIds);
  }
  return { sent, removed: expiredIds.length };
}

function buildNotifMessage(params: {
  mode: string;
  peran: "GURU" | "SISWA";
  isKepsek: boolean;
  isTerlambat: boolean;
  gasPulangAwalReason: string;
  nama: string;
  kelasJabatan: string;
  tanggalDash: string;
  jamMenit: string;
}): { message: string; eventType: string } {
  const isOut = params.mode === "OUT";
  const isPulangAwal = isOut && Boolean(params.gasPulangAwalReason);

  let template = NOTIF_TEMPLATES.TEMPLATE_MASUK;
  let resolvedStatus = "MASUK";
  let eventType = "MASUK";
  
  if (isPulangAwal) {
    template = NOTIF_TEMPLATES.TEMPLATE_PULANG_AWAL;
    resolvedStatus = "PULANG AWAL";
    eventType = "PULANG_AWAL";
  } else if (isOut) {
    template = NOTIF_TEMPLATES.TEMPLATE_PULANG;
    resolvedStatus = "PULANG";
    eventType = "PULANG";
  } else if (params.isTerlambat) {
    template = NOTIF_TEMPLATES.TEMPLATE_TERLAMBAT;
    resolvedStatus = "TERLAMBAT";
    eventType = "TERLAMBAT";
  }

  if (
    params.peran === "GURU" ||
    params.isKepsek ||
    isTendikJabatan(String(params.kelasJabatan || ""))
  ) {
    template = template
      .replace(
        /Wali Murid dari <b>\{NAMA\}<\/b> \(Kelas \{KELAS\}\)/gi,
        "<b>{NAMA}</b> ({JABATAN})"
      )
      .replace(/Wali Murid dari <b>\{NAMA\}<\/b>/gi, "<b>{NAMA}</b> ({JABATAN})")
      .replace(
        /Mohon kerja sama Bapak\/Ibu untuk mengingatkan ananda agar berangkat lebih awal\./gi,
        "Mohon perhatiannya untuk hadir tepat waktu pada hari berikutnya."
      )
      .replace(/\bananda\b/gi, "Bapak/Ibu");
  }

  const safeNama = escapeTelegramHtml(params.nama);
  const safeKelas = escapeTelegramHtml(params.kelasJabatan);
  const alasanFinal = isPulangAwal
    ? escapeTelegramHtml(params.gasPulangAwalReason)
    : "-";

  const message = template
    .replace(/\{NAMA\}/gi, safeNama)
    .replace(/\{KELAS\}/gi, safeKelas)
    .replace(/\{JABATAN\}/gi, safeKelas)
    .replace(/\{TANGGAL\}/gi, escapeTelegramHtml(params.tanggalDash))
    .replace(
      /\{JAM\}/gi,
      escapeTelegramHtml(normalizeTimeColon(params.jamMenit))
    )
    .replace(/\{STATUS\}/gi, escapeTelegramHtml(resolvedStatus))
    .replace(/\{ALASAN\}/gi, alasanFinal)
    .replace(/\{KETERANGAN\}/gi, alasanFinal)
    .replace(/\{SEKOLAH\}/gi, escapeTelegramHtml(NAMA_SEKOLAH));

  return { message, eventType };
}

function buildLeaveApprovedNotif(params: {
  jenis: LeaveJenis;
  peran: "GURU" | "SISWA";
  isKepsek: boolean;
  nama: string;
  kelasJabatan: string;
  tanggalLabel: string;
  alasan?: string;
  url?: string;
}) {
  const alasanClean = String(params.alasan || "").trim();
  const alasanClause = alasanClean
    ? ` dengan keterangan <b>${escapeTelegramHtml(alasanClean)}</b>`
    : "";
  const isStaff = params.peran === "GURU" || params.isKepsek;

  const namaHtml = escapeTelegramHtml(params.nama);
  const kelasHtml = escapeTelegramHtml(params.kelasJabatan || "-");
  const tanggalHtml = escapeTelegramHtml(params.tanggalLabel);
  const sekolahHtml = escapeTelegramHtml(NAMA_SEKOLAH);

  const subjek = isStaff
    ? `<b>${namaHtml}</b> (${kelasHtml})`
    : `Bapak/Ibu Wali Murid dari <b>${namaHtml}</b> (Kelas ${kelasHtml})`;

  const penutup =
    params.jenis === "SAKIT"
      ? isStaff
        ? "Semoga lekas sembuh dan dapat kembali bertugas dengan sehat."
        : "Semoga ananda lekas sembuh dan dapat kembali beraktivitas di sekolah."
      : params.jenis === "IZIN"
      ? isStaff
        ? "Semoga urusan Bapak/Ibu dilancarkan dan dimudahkan."
        : "Semoga urusan ananda dilancarkan dan dimudahkan."
      : "Semoga pelaksanaan tugas dinas berjalan lancar, aman, dan membawa hasil terbaik bagi sekolah.";

  const icon =
    params.jenis === "SAKIT" ? "🤒" : params.jenis === "DINAS" ? "🧳" : "📩";
  const labelStatus =
    params.jenis === "SAKIT"
      ? "SAKIT"
      : params.jenis === "DINAS"
      ? "DINAS LUAR"
      : "IZIN";

  const bodyIntro = isStaff
    ? `${subjek}, pengajuan <b>${labelStatus}</b> pada <b>${tanggalHtml}</b>${alasanClause} telah <b>DISETUJUI</b>.`
    : `Assalamualaikum Wr. Wb.\nYth. ${subjek}, kami informasikan bahwa pengajuan <b>${labelStatus}</b> pada <b>${tanggalHtml}</b>${alasanClause} telah <b>DISETUJUI</b> oleh ${sekolahHtml}.`;

  const telegramText = `${icon} <b>PERSETUJUAN ${labelStatus}</b>\n\n${bodyIntro} ${penutup} Terima kasih.`;
  const pushTitle = `${icon} ${labelStatus} Disetujui - ${NAMA_SEKOLAH}`;
  const pushBody = isStaff
    ? `${params.nama} (${params.kelasJabatan || "-"}) tercatat ${labelStatus} pada ${params.tanggalLabel}. ${penutup}`
    : `${params.nama} (Kelas ${params.kelasJabatan || "-"}) tercatat ${labelStatus} pada ${params.tanggalLabel}. ${penutup}`;

  return { telegramText, pushTitle, pushBody, url: params.url };
}

// =========================================================================
// JADWAL HARIAN (CACHE + SUPABASE public.jadwal_harian + GAS)
// =========================================================================
function sanitizePulangAwalReason(rawVal: unknown): string {
  const cleaned = String(rawVal || "").trim();
  if (
    !cleaned ||
    cleaned === "-" ||
    /^(null|undefined|none|tidak ada)$/i.test(cleaned)
  ) {
    return "";
  }
  return cleaned;
}

function normalizeUserScheduleMap(
  rawMap: unknown
): Record<string, ScheduleEntry> {
  const result: Record<string, ScheduleEntry> = {};
  if (!rawMap || typeof rawMap !== "object") return result;

  if (Array.isArray(rawMap)) {
    for (const item of rawMap) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const uid = String(obj.id_user || obj.idUser || obj.nip || obj.code || "")
        .trim()
        .toUpperCase();
      if (uid) result[uid] = obj as ScheduleEntry;
    }
    return result;
  }

  for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
    if (v && typeof v === "object") {
      result[String(k).trim().toUpperCase()] = v as ScheduleEntry;
    }
  }
  return result;
}

function normalizePulangAwalMap(rawList: unknown): Record<string, string> {
  const map: Record<string, string> = {};
  if (!rawList) return map;

  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const uid = String(obj.id_user || obj.idUser || obj.code || "")
        .trim()
        .toUpperCase();
      const reason = sanitizePulangAwalReason(
        obj.alasan || obj.keterangan || obj.reason || ""
      );
      if (uid && reason) map[uid] = reason;
    }
    return map;
  }

  if (typeof rawList === "object") {
    for (const [k, v] of Object.entries(rawList as Record<string, unknown>)) {
      const uid = String(k).trim().toUpperCase();
      if (!uid) continue;
      if (typeof v === "string") {
        const clean = sanitizePulangAwalReason(v);
        if (clean) map[uid] = clean;
      } else if (v && typeof v === "object") {
        const obj = v as Record<string, unknown>;
        const clean = sanitizePulangAwalReason(
          obj.alasan || obj.keterangan || obj.reason || ""
        );
        if (clean) map[uid] = clean;
      }
    }
  }
  return map;
}

async function persistScheduleToSupabase(
  tanggalIso: string,
  bundle: GasScheduleBundle
): Promise<void> {
  if (!tanggalIso) return;
  const rows: Array<Record<string, unknown>> = [];

  if (bundle.siswa) {
    const alasanSiswa = sanitizePulangAwalReason(
      bundle.siswa.alasanPulangAwal || bundle.globalPulangAwalReason || ""
    );
    const isPaSiswa = Boolean(bundle.siswa.isPulangAwal) || Boolean(alasanSiswa);

    rows.push({
      tanggal: tanggalIso,
      target_key: "SISWA",
      jam_masuk: normalizeTimeColon(bundle.siswa.jamMasuk) || "07:00",
      toleransi: 0,
      jam_pulang: normalizeTimeColon(bundle.siswa.jamPulang) || "14:00",
      status_hari: String(bundle.siswa.statusHari || "Aktif"),
      is_pulang_awal: isPaSiswa,
      alasan_pulang_awal: isPaSiswa ? alasanSiswa : "",
      updated_at: new Date().toISOString(),
    });
  }

  if (bundle.guru) {
    const tolGuru = Number(bundle.guru.toleransi);
    rows.push({
      tanggal: tanggalIso,
      target_key: "GURU",
      jam_masuk: normalizeTimeColon(bundle.guru.jamMasuk) || "07:00",
      toleransi: isNaN(tolGuru) ? TOLERANSI_MENIT : tolGuru,
      jam_pulang: normalizeTimeColon(bundle.guru.jamPulang) || "13:30",
      status_hari: String(bundle.guru.statusHari || "Aktif"),
      is_pulang_awal: false,
      alasan_pulang_awal: "",
      updated_at: new Date().toISOString(),
    });
  }

  if (bundle.kepsek) {
    const tolKepsek = Number(bundle.kepsek.toleransi);
    rows.push({
      tanggal: tanggalIso,
      target_key: "KEPSEK",
      jam_masuk: normalizeTimeColon(bundle.kepsek.jamMasuk) || "07:00",
      toleransi: isNaN(tolKepsek) ? TOLERANSI_MENIT : tolKepsek,
      jam_pulang: normalizeTimeColon(bundle.kepsek.jamPulang) || "14:00",
      status_hari: String(bundle.kepsek.statusHari || "Aktif"),
      is_pulang_awal: false,
      alasan_pulang_awal: "",
      updated_at: new Date().toISOString(),
    });
  }

  for (const [uid, sched] of Object.entries(bundle.userSchedules || {})) {
    const cleanUid = String(uid || "").trim().toUpperCase();
    if (
      !cleanUid ||
      !sched ||
      cleanUid === "TENDIK" ||
      cleanUid === "KEPALA_SEKOLAH"
    ) {
      continue;
    }
    const tolUser = Number(sched.toleransi);
    rows.push({
      tanggal: tanggalIso,
      target_key: cleanUid,
      jam_masuk: normalizeTimeColon(sched.jamMasuk) || "07:00",
      toleransi: isNaN(tolUser) ? TOLERANSI_MENIT : tolUser,
      jam_pulang: normalizeTimeColon(sched.jamPulang) || "14:00",
      status_hari: String(sched.statusHari || "Aktif"),
      is_pulang_awal: false,
      alasan_pulang_awal: "",
      updated_at: new Date().toISOString(),
    });
  }

  if (rows.length > 0) {
    await supabase
      .from("jadwal_harian")
      .upsert(rows, { onConflict: "tanggal,target_key" });
  }
}

async function loadScheduleFromSupabase(
  tanggalIso: string
): Promise<GasScheduleBundle | null> {
  if (!tanggalIso) return null;
  const { data, error } = await supabase
    .from("jadwal_harian")
    .select("*")
    .eq("tanggal", tanggalIso);

  if (error || !data || data.length === 0) return null;

  const bundle: GasScheduleBundle = {
    fetchedAt: Date.now(),
    tanggalIso,
    siswa: null,
    guru: null,
    kepsek: null,
    userSchedules: {},
    pulangAwalMap: {},
    globalPulangAwalReason: "",
    globalPulangAwalJam: "",
  };

  for (const row of data) {
    const key = String(row.target_key || "").trim().toUpperCase();
    const alasanRow = sanitizePulangAwalReason(
      row.alasan_pulang_awal || row.alasan || ""
    );
    const isPaRow = Boolean(row.is_pulang_awal) || Boolean(alasanRow);

    const entry: ScheduleEntry = {
      jamMasuk: row.jam_masuk,
      toleransi: row.toleransi,
      jamPulang: row.jam_pulang,
      statusHari: row.status_hari,
      isPulangAwal: isPaRow,
      alasanPulangAwal: alasanRow,
    };

    if (isPaRow && alasanRow && !bundle.globalPulangAwalReason) {
      bundle.globalPulangAwalReason = alasanRow;
      bundle.globalPulangAwalJam = normalizeTimeColon(row.jam_pulang);
    }

    if (key === "SISWA") bundle.siswa = entry;
    else if (key === "GURU" || key === "TENDIK") bundle.guru = entry;
    else if (key === "KEPSEK" || key === "KEPALA_SEKOLAH") bundle.kepsek = entry;
    else if (key) bundle.userSchedules[key] = entry;
  }

  return bundle;
}

async function resolveScheduleFromSupabase(
  tanggalIso: string
): Promise<GasScheduleBundle> {
  const safeDate =
    tanggalIso && /^\d{4}-\d{2}-\d{2}$/.test(tanggalIso)
      ? tanggalIso
      : getWibTimestamp().tanggalIso;

  // Hitung hari ISO (1 = Senin ... 7 = Minggu)
  const jsDay = new Date(`${safeDate}T00:00:00+07:00`).getDay();
  const hariIso = jsDay === 0 ? 7 : jsDay;

  const bundle: GasScheduleBundle = {
    fetchedAt: Date.now(),
    tanggalIso: safeDate,
    siswa: null,
    guru: null,
    kepsek: null,
    userSchedules: {},
    pulangAwalMap: {},
    globalPulangAwalReason: "",
    globalPulangAwalJam: "",
  };

  // Ambil 4 tabel jadwal sekaligus secara paralel
  const [liburRes, hteRes, mingguanRes, pulangAwalRes] = await Promise.all([
    supabase
      .from("hari_libur")
      .select("keterangan")
      .eq("tanggal", safeDate)
      .maybeSingle(),
    supabase
      .from("hari_tidak_efektif")
      .select("target, keterangan")
      .lte("tanggal_mulai", safeDate)
      .gte("tanggal_selesai", safeDate),
    supabase
      .from("jadwal_mingguan")
      .select("*")
      .eq("hari", hariIso),
    supabase
      .from("jadwal_pulang_awal")
      .select("target_key, jam_pulang, alasan")
      .eq("tanggal", safeDate),
  ]);

  const liburData = liburRes.data;
  const hteList = hteRes.data || [];
  const mingguanList = mingguanRes.data || [];
  const pulangAwalList = pulangAwalRes.data || [];

  // 1. Cek apakah hari ini Libur Nasional / Tanggal Merah
  const isTanggalMerah = Boolean(liburData);
  const alasanLibur = liburData?.keterangan || "Hari Libur Nasional";

  // 2. Cek apakah ada Hari Tidak Efektif untuk SEMUA / SISWA / GURU
  let hteSemua = "";
  let hteSiswa = "";
  let hteGuru = "";
  for (const row of hteList) {
    const targets: string[] = (row.target || []).map((t: string) =>
      String(t || "").trim().toUpperCase()
    );
    const ket = String(row.keterangan || "Hari Tidak Efektif").trim();
    if (targets.includes("SEMUA")) hteSemua = ket;
    if (targets.includes("SISWA")) hteSiswa = ket;
    if (targets.includes("GURU") || targets.includes("TENDIK")) hteGuru = ket;
  }

  // 3. Map jadwal_mingguan ke format ScheduleEntry
  for (const row of mingguanList) {
    const key = String(row.target_key || "").trim().toUpperCase();
    if (!key) continue;
    const entry: ScheduleEntry = {
      jamMasuk: normalizeTimeColon(row.jam_masuk) || "07:00",
      toleransi: key === "SISWA" ? 0 : Number(row.toleransi ?? TOLERANSI_MENIT),
      jamPulang: normalizeTimeColon(row.jam_pulang) || "14:00",
      statusHari: row.status_hari === "Libur" ? "Libur" : "Aktif",
      isPulangAwal: false,
      alasanPulangAwal: "",
    };

    if (key === "SISWA") bundle.siswa = entry;
    else if (key === "GURU" || key === "TENDIK") bundle.guru = entry;
    else if (key === "KEPSEK" || key === "KEPALA_SEKOLAH") bundle.kepsek = entry;
    else bundle.userSchedules[key] = entry;
  }

  // Pastikan fallback default ada jika tabel belum terisi
  const defaultPulang = hariIso === 5 ? "10:30" : "13:30";
  const defaultStatus = hariIso === 6 || hariIso === 7 ? "Libur" : "Aktif";
  if (!bundle.siswa) {
    bundle.siswa = {
      jamMasuk: "07:00",
      toleransi: 0,
      jamPulang: defaultPulang,
      statusHari: defaultStatus,
      isPulangAwal: false,
      alasanPulangAwal: "",
    };
  }
  if (!bundle.guru) {
    bundle.guru = {
      jamMasuk: "07:00",
      toleransi: TOLERANSI_MENIT,
      jamPulang: defaultPulang,
      statusHari: defaultStatus,
      isPulangAwal: false,
      alasanPulangAwal: "",
    };
  }

  // 4. Terapkan status Libur dari hari_libur atau hari_tidak_efektif
  if (isTanggalMerah || hteSemua) {
    const reason = isTanggalMerah ? alasanLibur : hteSemua;
    bundle.siswa.statusHari = "Libur";
    bundle.guru.statusHari = "Libur";
    if (bundle.kepsek) bundle.kepsek.statusHari = "Libur";
    for (const k of Object.keys(bundle.userSchedules)) {
      bundle.userSchedules[k].statusHari = "Libur";
    }
    bundle.globalPulangAwalReason = "";
    void reason;
  } else {
    if (hteSiswa) bundle.siswa.statusHari = "Libur";
    if (hteGuru) {
      bundle.guru.statusHari = "Libur";
      if (bundle.kepsek) bundle.kepsek.statusHari = "Libur";
    }
  }

  // 5. Terapkan jadwal_pulang_awal jika hari ini Aktif
  for (const pa of pulangAwalList) {
    const key = String(pa.target_key || "SISWA").trim().toUpperCase();
    const jamPa = normalizeTimeColon(pa.jam_pulang);
    const alasanPa = sanitizePulangAwalReason(pa.alasan || "Pulang Lebih Awal");
    if (!alasanPa) continue;

    if (key === "SISWA" || key === "SEMUA") {
      if (bundle.siswa.statusHari !== "Libur") {
        if (jamPa) bundle.siswa.jamPulang = jamPa;
        bundle.siswa.isPulangAwal = true;
        bundle.siswa.alasanPulangAwal = alasanPa;
        bundle.globalPulangAwalReason = alasanPa;
        bundle.globalPulangAwalJam = jamPa;
      }
    } else {
      bundle.pulangAwalMap[key] = alasanPa;
      if (bundle.userSchedules[key] && bundle.userSchedules[key].statusHari !== "Libur") {
        if (jamPa) bundle.userSchedules[key].jamPulang = jamPa;
        bundle.userSchedules[key].isPulangAwal = true;
        bundle.userSchedules[key].alasanPulangAwal = alasanPa;
      }
    }
  }

  return bundle;
}

async function fetchScheduleFromGas(
  forceRefresh = false,
  tanggalIso = ""
): Promise<GasScheduleBundle> {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedGasSchedule.fetchedAt > 0 &&
    cachedGasSchedule.tanggalIso === tanggalIso &&
    now - cachedGasSchedule.fetchedAt < SCHEDULE_CACHE_TTL_MS
  ) {
    return cachedGasSchedule;
  }

  const freshBundle = await resolveScheduleFromSupabase(tanggalIso);
  cachedGasSchedule = freshBundle;
  return freshBundle;
}

function getEffectiveEntryForUser(params: {
  idUser: string;
  userRow: Record<string, unknown>;
  peran: "GURU" | "SISWA";
  bundle: GasScheduleBundle;
}) {
  const normId = params.idUser.trim().toUpperCase();
  const isKepsek = isKepalaSekolah(params.userRow, params.idUser);
  const perUser =
    params.bundle.userSchedules[normId] ||
    (isKepsek
      ? params.bundle.userSchedules["KEPSEK"] ||
        params.bundle.userSchedules["KEPALA_SEKOLAH"]
      : undefined);

  const baseSiswa = params.bundle.siswa || {};
  const baseGuru =
    params.bundle.guru || params.bundle.userSchedules["TENDIK"] || {};
  const baseKepsek = params.bundle.kepsek || {};

  if (params.peran === "SISWA" && !isKepsek) {
    const rawJamMasukSiswa = normalizeTimeColon(baseSiswa?.jamMasuk);
    const rawJamPulangSiswa = normalizeTimeColon(baseSiswa?.jamPulang);
    const isLiburSiswa =
      String(baseSiswa?.statusHari || "").trim().toLowerCase() === "libur" ||
      rawJamMasukSiswa.toUpperCase() === "LIBUR" ||
      rawJamMasukSiswa === "-";
    const alasanPaSiswa = sanitizePulangAwalReason(
      baseSiswa?.alasanPulangAwal ||
        params.bundle.globalPulangAwalReason ||
        ""
    );

    return {
      jamMasuk:
        rawJamMasukSiswa && !isLiburSiswa ? rawJamMasukSiswa : "07:00",
      jamPulang:
        rawJamPulangSiswa && !isLiburSiswa ? rawJamPulangSiswa : "14:00",
      toleransi: 0,
      isLibur: isLiburSiswa,
      isPulangAwal: Boolean(baseSiswa?.isPulangAwal) || Boolean(alasanPaSiswa),
      alasanPulangAwal: alasanPaSiswa,
    };
  }

  let chosen: ScheduleEntry | null = null;
  let fallbackJamMasuk = normalizeTimeColon(JAM_MASUK_DEFAULT) || "07:00";
  let fallbackJamPulang = normalizeTimeColon(baseSiswa.jamPulang) || "14:00";
  let fallbackTol = TOLERANSI_MENIT;

  if (perUser) {
    chosen = perUser;
    fallbackJamMasuk = isKepsek
      ? normalizeTimeColon(baseKepsek.jamMasuk) ||
        normalizeTimeColon(baseGuru.jamMasuk) ||
        "07:00"
      : normalizeTimeColon(baseGuru.jamMasuk) ||
        normalizeTimeColon(baseSiswa.jamMasuk) ||
        fallbackJamMasuk;
    fallbackJamPulang = isKepsek
      ? normalizeTimeColon(baseKepsek.jamPulang) ||
        normalizeTimeColon(baseGuru.jamPulang) ||
        "14:00"
      : normalizeTimeColon(baseGuru.jamPulang) ||
        normalizeTimeColon(baseSiswa.jamPulang) ||
        "14:00";
    fallbackTol = Number(
      perUser.toleransi ??
        (isKepsek ? baseKepsek.toleransi : undefined) ??
        baseGuru.toleransi ??
        TOLERANSI_MENIT
    );
  } else if (isKepsek) {
    chosen = baseKepsek.jamMasuk ? baseKepsek : baseGuru;
    fallbackJamMasuk =
      normalizeTimeColon(baseKepsek.jamMasuk) ||
      normalizeTimeColon(baseGuru.jamMasuk) ||
      "07:00";
    fallbackJamPulang =
      normalizeTimeColon(baseKepsek.jamPulang) ||
      normalizeTimeColon(baseGuru.jamPulang) ||
      "14:00";
    fallbackTol = Number(
      baseKepsek.toleransi ?? baseGuru.toleransi ?? TOLERANSI_MENIT
    );
  } else {
    chosen = baseGuru.jamMasuk ? baseGuru : baseSiswa;
    fallbackJamMasuk =
      normalizeTimeColon(baseGuru.jamMasuk) ||
      normalizeTimeColon(baseSiswa.jamMasuk) ||
      fallbackJamMasuk;
    fallbackJamPulang =
      normalizeTimeColon(baseGuru.jamPulang) ||
      normalizeTimeColon(baseSiswa.jamPulang) ||
      "14:00";
    fallbackTol = Number(baseGuru.toleransi ?? TOLERANSI_MENIT);
  }

  const rawJamMasuk = normalizeTimeColon(chosen?.jamMasuk);
  const rawJamPulang = normalizeTimeColon(chosen?.jamPulang);
  const isLibur =
    String(chosen?.statusHari || "").trim().toLowerCase() === "libur" ||
    rawJamMasuk.toUpperCase() === "LIBUR" ||
    rawJamMasuk === "-";

  const jamMasuk = rawJamMasuk && !isLibur ? rawJamMasuk : fallbackJamMasuk;
  const isPulangSiswaFlag =
    rawJamPulang.toUpperCase() === "IKUT_SISWA" ||
    rawJamPulang.toUpperCase().includes("SISWA");
  const jamPulang =
    rawJamPulang && !isLibur && !(isKepsek && isPulangSiswaFlag)
      ? rawJamPulang
      : fallbackJamPulang;

  const toleransi = isNaN(fallbackTol) ? TOLERANSI_MENIT : fallbackTol;
  const alasanPaGuru = sanitizePulangAwalReason(
    chosen?.alasanPulangAwal ||
      baseGuru?.alasanPulangAwal ||
      params.bundle.globalPulangAwalReason ||
      ""
  );

  return {
    jamMasuk,
    jamPulang,
    toleransi,
    isLibur,
    isPulangAwal: Boolean(chosen?.isPulangAwal) || Boolean(alasanPaGuru),
    alasanPulangAwal: alasanPaGuru,
  };
}

function isTestingOrEventSabtu(params: {
  isWeekendWib: boolean;
  isScheduleLibur?: boolean;
  metode?: string;
  alasan?: string;
  explicitTesting?: unknown;
  explicitBypass?: unknown;
}): boolean {
  if (
    params.explicitTesting === true ||
    params.explicitBypass === true ||
    params.isWeekendWib ||
    params.isScheduleLibur
  ) {
    return true;
  }
  const combined = `${params.metode || ""} ${params.alasan || ""}`.toUpperCase();
  return [
    "TEST",
    "UJI COBA",
    "DEV",
    "SABTU",
    "RAPAT",
  ].some((kw) => combined.includes(kw));
}

function resolveGasPulangAwalReason(params: {
  idUser: string;
  peran: "GURU" | "SISWA";
  isKepsek: boolean;
  rawPayloadAlasan: string;
  effectiveSchedule: { alasanPulangAwal?: string };
  bundle: GasScheduleBundle;
}): string {
  if (params.peran !== "SISWA" || params.isKepsek) return "";
  const normId = String(params.idUser || "").trim().toUpperCase();

  const sheetReason = sanitizePulangAwalReason(
    params.effectiveSchedule?.alasanPulangAwal ||
      params.bundle?.globalPulangAwalReason ||
      ""
  );
  if (sheetReason) return sheetReason;

  const perUserReason = sanitizePulangAwalReason(
    params.bundle?.pulangAwalMap?.[normId] || ""
  );
  if (perUserReason) return perUserReason;

  const payloadReason = sanitizePulangAwalReason(params.rawPayloadAlasan);
  if (
    payloadReason &&
    !/lupa\s*kartu|input\s*piket|scan\s*qr|multi-scanner|darurat\s*kiosk/i.test(
      payloadReason
    )
  ) {
    return payloadReason;
  }
  return "";
}

async function syncScanToGas(bodyObj: Record<string, unknown>): Promise<{
  status: string;
  synced: boolean;
  message: string;
}> {
  if (!GAS_WEBAPP_URL.startsWith("http")) {
    return {
      status: "SKIPPED_NO_GAS",
      synced: false,
      message: "GAS_WEBAPP_URL belum dikonfigurasi",
    };
  }

  const isBypassMode = Boolean(bodyObj.isTesting || bodyObj.bypassHoliday);
  let lastError = "ERROR: Gagal menghubungi GAS";

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        GAS_FETCH_TIMEOUT_MS
      );

      const resGas = await fetch(GAS_WEBAPP_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "follow",
        signal: controller.signal,
        body: JSON.stringify(bodyObj),
      });
      clearTimeout(timeoutId);

      const gasText = await resGas.text();
      let parsed: { success?: boolean; message?: string } | null = null;
      try {
        parsed = JSON.parse(gasText);
      } catch (_) {}

      if (!resGas.ok) {
        lastError = `HTTP_${resGas.status}: ${gasText.slice(0, 120)}`;
      } else if (parsed && parsed.success === false) {
        const rejectMsg = parsed.message || "Gagal di GAS";
        if (isBypassMode) {
          return {
            status: `TEST_SKIPPED: ${rejectMsg}`,
            synced: true,
            message: rejectMsg,
          };
        }
        lastError = `GAS_REJECTED: ${rejectMsg}`;
      } else {
        return {
          status: "SYNCED",
          synced: true,
          message: parsed?.message || "OK",
        };
      }
    } catch (e) {
      lastError = `ERROR: ${e instanceof Error ? e.message : String(e)}`;
    }

    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }

  return { status: lastError, synced: false, message: lastError };
}

// =========================================================================
// ENTRYPOINT EDGE FUNCTION
// =========================================================================
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  try {
    const payload = await req.json();
    const action = String(payload.action || "").trim();

    // Guard tegas untuk webhook INSERT scan_logs yang berisi record izin/sakit/dinas
    const candidateRecord = (
      payload?.record && typeof payload.record === "object"
        ? payload.record
        : payload
    ) as Record<string, unknown>;

    if (
      !action &&
      isLeaveRecord(candidateRecord)
    ) {
      console.log("SKIP_NOTIF_LEAVE_GUARD:", {
        id: candidateRecord?.id,
        mode: candidateRecord?.mode,
        approval_status: candidateRecord?.approval_status,
        status_kehadiran: candidateRecord?.status_kehadiran,
        source_leave_id: candidateRecord?.source_leave_id,
      });

      if (candidateRecord?.id) {
        await supabase
          .from("scan_logs")
          .update({ gsheet_status: "SKIPPED_LEAVE" })
          .eq("id", candidateRecord.id);
      }

      return new Response(
        JSON.stringify({
          success: true,
          skipped: true,
          reason: "LEAVE_OR_PENDING_GUARD",
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // -----------------------------------------------------------------------
    // 0. NOTIFIKASI PERSETUJUAN IZIN / SAKIT / DINAS (PAYLOAD LANGSUNG)
    // -----------------------------------------------------------------------
    if (action === "notify_leave_approved" || action === "leave_approved") {
      const idUser = String(
        payload.id_user || payload.idUser || payload.code || ""
      )
        .trim()
        .toUpperCase();
      const jenis = normalizeLeaveJenis(payload.jenis || payload.status || "IZIN");
      const alasan = String(payload.alasan || payload.keterangan || "").trim();

      if (!idUser) {
        return new Response(
          JSON.stringify({ success: false, message: "id_user wajib diisi." }),
          { status: 400, headers: CORS_HEADERS }
        );
      }

      const { data: userRow } = await supabase
        .from("users")
        .select("*")
        .ilike("id_user", idUser)
        .maybeSingle();

      const userObj = (userRow || {}) as Record<string, unknown>;
      const peran = resolveUserRole(userObj, idUser);
      const kepsekFlag = isKepalaSekolah(userObj, idUser);

      if (jenis === "DINAS" && peran === "SISWA" && !kepsekFlag) {
        return new Response(
          JSON.stringify({
            success: false,
            code: "FORBIDDEN_LEAVE_TYPE",
            message: "Notifikasi DINAS hanya berlaku untuk Guru/Tendik.",
          }),
          { status: 403, headers: CORS_HEADERS }
        );
      }

      const { tanggalDash: todayDash, tanggalIso: todayIso } = getWibTimestamp();
      const tglMulai = String(payload.tanggal_mulai || "").trim();
      const tglSelesai = String(payload.tanggal_selesai || "").trim();
      const tanggalLabel =
        String(payload.tanggal_label || "").trim() ||
        (tglMulai && tglSelesai && tglMulai !== tglSelesai
          ? `${tglMulai} s.d. ${tglSelesai}`
          : tglMulai || todayDash);

      const nama = String(payload.nama || userObj.nama || idUser).trim();
      const kelasJabatan = String(
        payload.kelas_jabatan || userObj.kelas_jabatan || "-"
      ).trim();

      const extraChats = [
        ...(Array.isArray(payload.chat_ids) ? payload.chat_ids : []),
        ...String(payload.telegram_chat_id || "").split(","),
      ];
      const chatIds = collectTelegramRecipients(
        userObj,
        peran,
        kepsekFlag,
        extraChats
      );

      const targetUrl = `${ORTU_BASE_URL}?id=${encodeURIComponent(idUser)}`;
      const notif = buildLeaveApprovedNotif({
        jenis,
        peran,
        isKepsek: kepsekFlag,
        nama,
        kelasJabatan,
        tanggalLabel,
        alasan,
        url: targetUrl,
      });

      let sentViaTelegram = false;
      let lastTgError = "";
      let kepsekMsgId: number | null = null;

      for (const cid of chatIds) {
        const tgRes = await sendTelegramMessage(cid, notif.telegramText);
        if (tgRes.ok) {
          sentViaTelegram = true;
          if (KEPSEK_TELEGRAM_CHAT_ID && cid === KEPSEK_TELEGRAM_CHAT_ID) {
            const msgId = (tgRes.raw as Record<string, any>)?.result?.message_id;
            if (msgId) kepsekMsgId = Number(msgId);
          }
        } else {
          lastTgError = JSON.stringify(tgRes.raw || "FAILED").slice(0, 120);
        }
      }

      if (kepsekMsgId) {
        const leaveIdParam = Number(payload.leave_id || 0);
        let targetLeaveId = leaveIdParam;

        // Jika leave_id tidak dikirim, cari baris izin_sakit terbaru milik id_user ini
        if (!(targetLeaveId > 0)) {
          const { data: latestLeave } = await supabase
            .from("izin_sakit")
            .select("id")
            .ilike("id_user", idUser)
            .order("id", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (latestLeave?.id) targetLeaveId = Number(latestLeave.id);
        }

        if (targetLeaveId > 0) {
          await supabase
            .from("izin_sakit")
            .update({ kepsek_message_id: kepsekMsgId })
            .eq("id", targetLeaveId);
        }
      }

      const pushRes = await sendWebPushToUser(idUser, {
        title: notif.pushTitle,
        body: notif.pushBody,
        url: targetUrl,
        jenis,
        event: "LEAVE_APPROVED",
      });

      if (TELEGRAM_LOG_CHAT_ID && (sentViaTelegram || pushRes.sent > 0)) {
        const kanal =
          sentViaTelegram && pushRes.sent > 0
            ? "TG+PUSH"
            : sentViaTelegram
            ? "TG"
            : "PUSH";
        await sendTelegramMessage(
          TELEGRAM_LOG_CHAT_ID,
          `✅ <b>APPROVED ${escapeTelegramHtml(jenis)} [${kanal}]</b> | ${escapeTelegramHtml(nama)} (${escapeTelegramHtml(kelasJabatan)}) | ${escapeTelegramHtml(tanggalLabel)}`
        );
      }

      const statusSheet =
        jenis === "DINAS" ? "Dinas Luar" : jenis === "SAKIT" ? "Sakit" : "Izin";
      const tglIsoFinal = normalizeDateToIso(tglMulai || todayDash, todayIso);

      await syncScanToGas({
        action: "scan",
        id_user: idUser,
        idUser,
        code: idUser,
        nama,
        peran,
        role: kepsekFlag ? "KEPSEK" : peran,
        kelasJabatan,
        tanggal: isoToSlash(tglIsoFinal),
        mode: "LEAVE",
        status_kehadiran: statusSheet,
        status: statusSheet,
        metode: `APPROVAL_${jenis}`,
        alasan: alasan || `APPROVAL_${jenis}`,
        keterangan: alasan || `APPROVAL_${jenis}`,
        skipWa: true,
        allowOutWithoutIn: true,
        isTesting: true,
        bypassHoliday: true,
      });

      return new Response(
        JSON.stringify({
          success: true,
          id_user: idUser,
          jenis,
          peran,
          tanggal_label: tanggalLabel,
          sent_telegram: sentViaTelegram,
          sent_push: pushRes.sent > 0,
          last_tg_error: lastTgError || null,
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // -----------------------------------------------------------------------
    // 1. APPROVAL PENGAJUAN IZIN / SAKIT / DINAS (TABEL izin_sakit + GAS)
    // -----------------------------------------------------------------------
    if (action === "approve_leave") {
      const leaveId = Number(
        payload.leave_id ?? payload.id ?? payload.p_leave_id ?? 0
      );
      const approvedBy = String(
        payload.approved_by ??
          payload.admin_id ??
          payload.p_approved_by ??
          "ADMIN"
      ).trim();
      const catatanAdmin =
        payload.catatan_admin ?? payload.p_catatan_admin ?? null;
      const skipNotif = Boolean(payload.skip_notif);

      if (!Number.isFinite(leaveId) || leaveId <= 0) {
        return new Response(
          JSON.stringify({
            success: false,
            message: "leave_id wajib diisi dan berupa angka valid.",
          }),
          { status: 400, headers: CORS_HEADERS }
        );
      }

      const { data: leaveRow, error: leaveErr } = await supabase
        .from("izin_sakit")
        .select("*")
        .eq("id", leaveId)
        .maybeSingle();

      if (leaveErr || !leaveRow) {
        return new Response(
          JSON.stringify({
            success: false,
            message: `Pengajuan izin/sakit/dinas #${leaveId} tidak ditemukan.`,
          }),
          { status: 404, headers: CORS_HEADERS }
        );
      }

      const idUser = String(leaveRow.id_user || "").trim();
      const jenisLeave = normalizeLeaveJenis(
        payload.jenis || leaveRow.jenis || "IZIN"
      );
      const alasanLeave = String(leaveRow.alasan || jenisLeave).trim();
      const tglMulaiIso = normalizeDateToIso(leaveRow.tanggal_mulai, "");
      const tglSelesaiIso = normalizeDateToIso(
        leaveRow.tanggal_selesai,
        tglMulaiIso
      );

      const { data: user } = await supabase
        .from("users")
        .select("*")
        .ilike("id_user", idUser)
        .maybeSingle();

      const userObj = (user || {}) as Record<string, unknown>;
      const nama = String(user?.nama || idUser);
      const kelasJabatan = String(user?.kelas_jabatan || "-");
      const peran = resolveUserRole(userObj, idUser);
      const kepsekFlag = isKepalaSekolah(userObj, idUser);
      const canonicalUserId = String(user?.id_user || idUser).trim();

      if (jenisLeave === "DINAS" && peran !== "GURU") {
        return new Response(
          JSON.stringify({
            success: false,
            message: `Pengajuan DINAS #${leaveId} ditolak: ${nama} bukan Guru/Tendik.`,
          }),
          { status: 400, headers: CORS_HEADERS }
        );
      }

      const wasAlreadyApproved =
        String(leaveRow.status || "").toUpperCase() === "APPROVED";

      const { error: updErr } = await supabase
        .from("izin_sakit")
        .update({
          status: "APPROVED",
          catatan_admin:
            catatanAdmin || `Disetujui oleh ${approvedBy || "ADMIN"}`,
        })
        .eq("id", leaveId);

      if (updErr) {
        return new Response(
          JSON.stringify({
            success: false,
            message: `Gagal memperbarui status izin_sakit: ${updErr.message}`,
          }),
          { status: 500, headers: CORS_HEADERS }
        );
      }

      const tanggalLabel =
        tglMulaiIso === tglSelesaiIso
          ? tglMulaiIso
          : `${tglMulaiIso} s/d ${tglSelesaiIso}`;

      const notifContent = buildLeaveApprovedNotif({
        jenis: jenisLeave,
        peran,
        isKepsek: kepsekFlag,
        nama,
        kelasJabatan,
        tanggalLabel,
        alasan: alasanLeave,
        url: `${ORTU_BASE_URL}?id=${encodeURIComponent(canonicalUserId.toUpperCase())}`,
      });

      let tgPushStatus = skipNotif
        ? "SKIPPED_BY_CALLER"
        : "SKIPPED_ALREADY_APPROVED";

      if (!wasAlreadyApproved && !skipNotif) {
        const pushResult = await sendWebPushToUser(canonicalUserId, {
          title: notifContent.pushTitle,
          body: notifContent.pushBody,
          url: notifContent.url,
          jenis: jenisLeave,
          event: "LEAVE_APPROVED",
        });

        const chatIds = collectTelegramRecipients(userObj, peran, kepsekFlag);
        let sentViaTelegram = false;
        let lastTgError = "";

        let kepsekMsgId: number | null = null;
        const cleanKepsekId = String(KEPSEK_TELEGRAM_CHAT_ID || "").trim();

        for (const cid of chatIds) {
          const tgRes = await sendTelegramMessage(cid, notifContent.telegramText);
          if (tgRes.ok) {
            sentViaTelegram = true;
            if (cleanKepsekId && String(cid).trim() === cleanKepsekId) {
              const msgId = (tgRes.raw as Record<string, any>)?.result?.message_id;
              if (msgId) kepsekMsgId = Number(msgId);
            }
          } else {
            lastTgError = JSON.stringify(tgRes.raw || "FAILED").slice(0, 80);
          }
        }

        if (kepsekMsgId) {
          await supabase
            .from("izin_sakit")
            .update({ kepsek_message_id: kepsekMsgId })
            .eq("id", leaveId);
        }

        if (TELEGRAM_LOG_CHAT_ID) {
          const kanal =
            sentViaTelegram && pushResult.sent > 0
              ? "TG+PUSH"
              : sentViaTelegram
              ? "TG"
              : "PUSH";
          await sendTelegramMessage(
            TELEGRAM_LOG_CHAT_ID,
            `✅ <b>APPROVE ${escapeTelegramHtml(jenisLeave)} [${kanal}]</b> | ${escapeTelegramHtml(nama)} (${escapeTelegramHtml(kelasJabatan)}) | ${escapeTelegramHtml(tanggalLabel)}`
          );
        }

        const sentViaPush = pushResult.sent > 0;
        tgPushStatus =
          sentViaTelegram && sentViaPush
            ? "TELEGRAM_SENT | PUSH_SENT"
            : sentViaTelegram
            ? "TELEGRAM_SENT"
            : sentViaPush
            ? `PUSH_SENT | TG_FAIL: ${lastTgError || "NO_CHAT_ID"}`
            : chatIds.length === 0
            ? "NO_TELEGRAM_ID"
            : `TELEGRAM_FAILED: ${lastTgError}`;
      }

      const dateList = listDatesInRange(tglMulaiIso, tglSelesaiIso);
      const { jamMenit } = getWibTimestamp();
      let syncedDays = 0;
      const syncErrors: Array<{ tanggal: string; reason: string }> = [];

      for (const tglIso of dateList) {
        const gasRes = await syncScanToGas({
          action: "approve_leave",
          id_user: idUser,
          idUser,
          code: idUser,
          nama,
          peran,
          role: kepsekFlag ? "KEPSEK" : peran,
          kelasJabatan,
          mode: "LEAVE",
          metode: jenisLeave,
          status_kehadiran: jenisLeave,
          approval_status: "APPROVED",
          source_leave_id: leaveId,
          waktu: jamMenit,
          tanggal: isoToSlash(tglIso),
          tanggal_iso: tglIso,
          alasan: alasanLeave,
          keterangan: alasanLeave,
          skipWa: true,
          allowOutWithoutIn: true,
          isTesting: true,
          bypassHoliday: true,
        });

        if (gasRes.synced) syncedDays++;
        else syncErrors.push({ tanggal: tglIso, reason: gasRes.status });
      }

      return new Response(
        JSON.stringify({
          success: true,
          leave_id: leaveId,
          jenis: jenisLeave,
          status: "APPROVED",
          already_approved: wasAlreadyApproved,
          synced_to_gas: syncedDays,
          sync_errors: syncErrors,
          tg_push_status: tgPushStatus,
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // -----------------------------------------------------------------------
    // 2. RESET ABSEN HARI INI (SUPABASE + GAS)
    // -----------------------------------------------------------------------
    if (action === "reset_scan_today" || action === "resetAbsen") {
      const targetId = String(
        payload.id_user || payload.idUser || payload.code || ""
      ).trim();
      const targetMode = String(payload.mode || "ALL").trim().toUpperCase();
      const { tanggalIso: todayWib } = getWibTimestamp();
      const targetDateIso = normalizeDateToIso(payload.tanggal, todayWib);

      if (!targetId) {
        return new Response(
          JSON.stringify({ success: false, message: "id_user wajib diisi." }),
          { status: 400, headers: CORS_HEADERS }
        );
      }

      let delLogsQuery = supabase
        .from("scan_logs")
        .delete()
        .ilike("id_user", targetId)
        .gte("created_at", `${targetDateIso}T00:00:00+07:00`)
        .lte("created_at", `${targetDateIso}T23:59:59.999+07:00`);

      if (["IN", "OUT", "LEAVE"].includes(targetMode)) {
        delLogsQuery = delLogsQuery.eq("mode", targetMode);
      }

      const { data: deletedLogs, error: delLogsErr } =
        await delLogsQuery.select("id");
      if (delLogsErr) {
        return new Response(
          JSON.stringify({ success: false, message: delLogsErr.message }),
          { status: 500, headers: CORS_HEADERS }
        );
      }

      let kepsekMsgDeleted = 0;
      if (targetMode === "ALL" || targetMode === "LEAVE") {
        const { data: leaveRows } = await supabase
          .from("izin_sakit")
          .select("id, kepsek_message_id")
          .ilike("id_user", targetId)
          .lte("tanggal_mulai", targetDateIso)
          .gte("tanggal_selesai", targetDateIso);

        for (const lr of leaveRows || []) {
          const msgId = Number(lr.kepsek_message_id || 0);
          if (msgId > 0 && KEPSEK_TELEGRAM_CHAT_ID) {
            const okDel = await deleteTelegramMessage(KEPSEK_TELEGRAM_CHAT_ID, msgId);
            if (okDel) kepsekMsgDeleted++;
            await supabase
              .from("izin_sakit")
              .update({ kepsek_message_id: null })
              .eq("id", lr.id);
          }
        }
      }

      const gasRes = await syncScanToGas({
        action: "reset_scan_today",
        id_user: targetId,
        idUser: targetId,
        mode: targetMode,
        tanggal: targetDateIso,
        isTesting: true,
        bypassHoliday: true,
      });

      return new Response(
        JSON.stringify({
          success: true,
          id_user: targetId,
          mode: targetMode,
          tanggal: targetDateIso,
          supabase_deleted: deletedLogs?.length || 0,
          kepsek_msg_deleted: kepsekMsgDeleted,
          gas_result: gasRes,
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // -----------------------------------------------------------------------
    // 3. SINKRONISASI PAKSA JADWAL & PASSTHROUGH PULANG AWAL
    // -----------------------------------------------------------------------
    if (action === "sync_schedule") {
      const { tanggalIso: todayWib } = getWibTimestamp();
      const targetDateIso = normalizeDateToIso(payload.tanggal, todayWib);
      cachedGasSchedule.fetchedAt = 0;
      const freshBundle = await resolveScheduleFromSupabase(targetDateIso);
      cachedGasSchedule = freshBundle;

      return new Response(
        JSON.stringify({
          success: true,
          source: "supabase_4_tables",
          tanggal: targetDateIso,
          status_siswa: freshBundle.siswa?.statusHari || "Aktif",
          jam_masuk_siswa: freshBundle.siswa?.jamMasuk || "07:00",
          jam_pulang_siswa: freshBundle.siswa?.jamPulang || "13:30",
          pulang_awal_alasan: freshBundle.globalPulangAwalReason || null,
          total_user_schedules: Object.keys(freshBundle.userSchedules).length,
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    if (action === "savePulangAwal" || action === "deletePulangAwal") {
      cachedGasSchedule.fetchedAt = 0;
      const resGas = await fetch(GAS_WEBAPP_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "follow",
        body: JSON.stringify(payload),
      });
      return new Response(await resGas.text(), {
        status: resGas.ok ? 200 : 400,
        headers: CORS_HEADERS,
      });
    }

    // -----------------------------------------------------------------------
    // 4. RETRY GAS PER BATCH
    // -----------------------------------------------------------------------
    if (action === "retry_gas") {
      const targetDateWib = String(payload.tanggal || "").trim();
      const batchLimit = Math.min(Number(payload.limit || 10), 20);

      let query = supabase
        .from("scan_logs")
        .select("*")
        .or(
          "gsheet_status.ilike.GAS_REJECTED%,gsheet_status.ilike.ERROR%,gsheet_status.ilike.HTTP_%,gsheet_status.eq.PENDING_SYNC,gsheet_status.eq.PENDING"
        )
        .order("created_at", { ascending: true })
        .limit(batchLimit);

      if (targetDateWib) {
        query = query
          .gte("created_at", `${targetDateWib}T00:00:00+07:00`)
          .lte("created_at", `${targetDateWib}T23:59:59.999+07:00`);
      }

      const { data: failedLogs, error: fetchErr } = await query;
      if (fetchErr) {
        return new Response(
          JSON.stringify({ success: false, message: fetchErr.message }),
          { status: 500, headers: CORS_HEADERS }
        );
      }

      const rawLogs = failedLogs || [];
      const skippedLeaveLogs = rawLogs.filter((r) =>
        isLeaveRecord(r as Record<string, unknown>)
      );
      const eligibleLogs = rawLogs.filter(
        (r) => !isLeaveRecord(r as Record<string, unknown>)
      );

      if (skippedLeaveLogs.length > 0) {
        const ids = skippedLeaveLogs.map((r) => r.id).filter(Boolean);
        if (ids.length > 0) {
          await supabase
            .from("scan_logs")
            .update({ gsheet_status: "SKIPPED_LEAVE_RECORD" })
            .in("id", ids);
        }
      }

      let syncedCount = 0;
      const stillFailed: Array<{ id_user: string; reason: string }> = [];

      for (const row of eligibleLogs) {
        const uid = String(row.id_user || "").trim();
        const { data: u } = await supabase
          .from("users")
          .select("*")
          .ilike("id_user", uid)
          .maybeSingle();

        const userObj = (u || {}) as Record<string, unknown>;
        const kepsekRow = isKepalaSekolah(userObj, uid);
        const resolvedPeran = resolveUserRole(userObj, uid);
        const rawRowAlasan = String(row.alasan || row.keterangan || "").trim();
        const { tanggalIso: rowIso, tanggalSlash, jamMenit, isWeekendWib } =
          getWibTimestamp(row.created_at);
        const isBypassRow = isTestingOrEventSabtu({
          isWeekendWib,
          metode: String(row.metode || ""),
          alasan: rawRowAlasan,
        });
        const bundle = await fetchScheduleFromGas(false, rowIso);
        const eff = getEffectiveEntryForUser({
          idUser: uid,
          userRow: userObj,
          peran: resolvedPeran,
          bundle,
        });
        const validAlasan = resolveGasPulangAwalReason({
          idUser: uid,
          peran: resolvedPeran,
          isKepsek: kepsekRow,
          rawPayloadAlasan: rawRowAlasan,
          effectiveSchedule: eff,
          bundle,
        });

        const gasRes = await syncScanToGas({
          action: "scan",
          id_user: uid,
          idUser: uid,
          code: uid,
          nama: u?.nama || uid,
          peran: resolvedPeran,
          role: kepsekRow ? "KEPSEK" : resolvedPeran,
          kelasJabatan: u?.kelas_jabatan || "-",
          mode: String(row.mode || "OUT").toUpperCase(),
          metode: String(row.metode || "Multi-Scanner"),
          status_kehadiran: String(row.status_kehadiran || "HADIR"),
          waktu: jamMenit,
          tanggal: tanggalSlash,
          alasan: validAlasan,
          keterangan: validAlasan,
          isPulangAwal: Boolean(validAlasan),
          skipWa: true,
          allowOutWithoutIn: true,
          isTesting: isBypassRow,
          bypassHoliday: isBypassRow,
        });

        await supabase
          .from("scan_logs")
          .update({ gsheet_status: gasRes.status })
          .eq("id", row.id);

        if (gasRes.synced) syncedCount++;
        else stillFailed.push({ id_user: uid, reason: gasRes.status });

        await new Promise((r) => setTimeout(r, 300));
      }

      return new Response(
        JSON.stringify({
          success: true,
          batch_checked: rawLogs.length,
          skipped_leave: skippedLeaveLogs.length,
          synced: syncedCount,
          failed: stillFailed.length,
          remaining: rawLogs.length === batchLimit,
          details: stillFailed,
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // -----------------------------------------------------------------------
    // 5. PEMROSESAN SCAN NORMAL (TELEGRAM HTML, WEB PUSH & SYNC GAS)
    // -----------------------------------------------------------------------
    const record = (payload.record || payload) as Record<string, unknown>;
    if (!record || !record.id_user) {
      return new Response(
        JSON.stringify({ success: false, message: "Payload id_user kosong" }),
        { status: 400, headers: CORS_HEADERS }
      );
    }

    if (isLeaveRecord(record)) {
      if (record.id) {
        await supabase
          .from("scan_logs")
          .update({ gsheet_status: "SKIPPED_LEAVE_RECORD" })
          .eq("id", record.id);
      }
      return new Response(
        JSON.stringify({
          success: true,
          skipped: true,
          reason: "LEAVE_OR_PENDING_GUARD",
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    const logId = record.id;
    const idUser = String(record.id_user).trim();
    const hasJamPulang =
      record.jam_pulang !== null &&
      record.jam_pulang !== undefined &&
      String(record.jam_pulang).trim() !== "";
    const mode =
      hasJamPulang || String(record.mode || "").trim().toUpperCase() === "OUT"
        ? "OUT"
        : "IN";
    const metode = String(record.metode || "Multi-Scanner");
    const rawAlasan = String(
      record.alasan ||
        record.keterangan ||
        record.pulang_awal_reason ||
        payload.alasan ||
        payload.keterangan ||
        ""
    ).trim();
    const modeLabel = mode === "OUT" ? "PULANG" : "MASUK";
    const {
      tanggalIso,
      tanggalSlash,
      tanggalDash,
      jam,
      jamMenit,
      isWeekendWib,
    } = getWibTimestamp(String(record.created_at || ""));

    const { data: user, error: userErr } = await supabase
      .from("users")
      .select("*")
      .ilike("id_user", idUser)
      .maybeSingle();

    if (userErr || !user) {
      if (logId) {
        await supabase
          .from("scan_logs")
          .update({
            tg_push_status: "USER_NOT_FOUND",
            gsheet_status: "USER_NOT_FOUND",
          })
          .eq("id", logId);
      }
      return new Response(
        JSON.stringify({
          success: false,
          message: `ID User ${idUser} tidak ditemukan di tabel users`,
        }),
        { status: 404, headers: CORS_HEADERS }
      );
    }

    const nama = String(user.nama || idUser);
    const userObj = user as Record<string, unknown>;
    const peran = resolveUserRole(userObj, idUser);
    const kepsekFlag = isKepalaSekolah(userObj, idUser);
    const kelasJabatan = String(user.kelas_jabatan || "-");
    const canonicalUserId = String(user.id_user || idUser).trim();

    const scheduleBundle = await fetchScheduleFromGas(false, tanggalIso);
    const effectiveSchedule = getEffectiveEntryForUser({
      idUser,
      userRow: userObj,
      peran,
      bundle: scheduleBundle,
    });

    const isBypassMode = isTestingOrEventSabtu({
      isWeekendWib,
      isScheduleLibur: effectiveSchedule.isLibur,
      metode,
      alasan: rawAlasan,
      explicitTesting: record.is_testing ?? payload.is_testing,
      explicitBypass: record.bypass_holiday ?? payload.bypass_holiday,
    });

    const gasPulangAwalReason = resolveGasPulangAwalReason({
      idUser,
      peran,
      isKepsek: kepsekFlag,
      rawPayloadAlasan: rawAlasan,
      effectiveSchedule,
      bundle: scheduleBundle,
    });

    const payloadLateFlag =
      record.is_late === true ||
      payload.is_late === true ||
      String(record.status_kehadiran || payload.status_kehadiran || "")
        .trim()
        .toUpperCase() === "TERLAMBAT";

    const batasMenitScan = timeToMinutes(effectiveSchedule.jamMasuk);
    const scanMenitActual = timeToMinutes(jamMenit);
    const isTerlambatByClock =
      batasMenitScan >= 0 &&
      scanMenitActual >= 0 &&
      scanMenitActual > batasMenitScan + effectiveSchedule.toleransi;

    const isTerlambatScan =
      mode !== "OUT" &&
      !effectiveSchedule.isLibur &&
      !isBypassMode &&
      (payloadLateFlag || isTerlambatByClock);

    const hasIn = Boolean(record.jam_masuk || mode === "IN");
    const hasOut = Boolean(record.jam_pulang || mode === "OUT");
    const isRealPulangAwal = mode === "OUT" && Boolean(gasPulangAwalReason);

    const statusKehadiran =
      hasIn && hasOut
        ? "HADIR"
        : hasOut
        ? isRealPulangAwal
          ? "PULANG AWAL"
          : "PULANG"
        : isTerlambatScan
        ? "TERLAMBAT"
        : "MASUK";

    const backgroundJob = (async () => {
      const { message: messageText, eventType } = buildNotifMessage({
        mode,
        peran,
        isKepsek: kepsekFlag,
        isTerlambat: isTerlambatScan,
        gasPulangAwalReason,
        nama,
        kelasJabatan,
        tanggalDash,
        jamMenit,
      });

      const ikonMap: Record<string, string> = {
        MASUK: "🟢",
        TERLAMBAT: "🟡",
        PULANG: "🔵",
        PULANG_AWAL: "🟠",
      };
      const ikon = ikonMap[eventType] || "📌";
      const statusJudul = eventType.replace("_", " ");

      const pushTitle =
        eventType === "TERLAMBAT"
          ? `🟡 NOTIFIKASI TERLAMBAT - ${NAMA_SEKOLAH}`
          : eventType === "PULANG_AWAL"
          ? `🟠 NOTIFIKASI PULANG AWAL - ${NAMA_SEKOLAH}`
          : eventType === "PULANG"
          ? `🔵 NOTIFIKASI PULANG - ${NAMA_SEKOLAH}`
          : `🟢 NOTIFIKASI MASUK - ${NAMA_SEKOLAH}`;

      const pushBody =
        eventType === "TERLAMBAT"
          ? `${nama} (${kelasJabatan}) hadir TERLAMBAT pada ${tanggalDash} pukul ${jamMenit} WIB. Mohon perhatian untuk hadir lebih awal.`
          : eventType === "PULANG_AWAL"
          ? `${nama} (${kelasJabatan}) tercatat PULANG LEBIH AWAL pada ${tanggalDash} pukul ${jamMenit} WIB karena ${gasPulangAwalReason}.`
          : eventType === "PULANG"
          ? `${nama} (${kelasJabatan}) tercatat PULANG dari ${NAMA_SEKOLAH} pada ${tanggalDash} pukul ${jamMenit} WIB. Semoga selamat sampai di rumah.`
          : `${nama} (${kelasJabatan}) tercatat MASUK pada ${tanggalDash} pukul ${jamMenit} WIB. Terima kasih.`;

      const notifTask = async () => {
        try {
          const pushPromise = sendWebPushToUser(canonicalUserId, {
            title: pushTitle,
            body: pushBody,
            event: eventType,
          });

          const chatIds = collectTelegramRecipients(userObj, peran, kepsekFlag);
          let sentViaTelegram = false;
          let lastTgError = "";

          if (chatIds.length > 0 && messageText) {
            const telegramText = `${ikon} <b>NOTIFIKASI ${escapeTelegramHtml(statusJudul)}</b>\n\n${messageText}`;
            for (const cid of chatIds) {
              const tgRes = await sendTelegramMessage(cid, telegramText);
              if (tgRes.ok) sentViaTelegram = true;
              else {
                lastTgError = JSON.stringify(tgRes.raw || "FAILED").slice(
                  0,
                  80
                );
              }
            }
          }

          const pushResult = await pushPromise;
          const sentViaPush = pushResult.sent > 0;

          if (TELEGRAM_LOG_CHAT_ID) {
            if (sentViaTelegram || sentViaPush) {
              const kanal =
                sentViaTelegram && sentViaPush
                  ? "TG+PUSH"
                  : sentViaTelegram
                  ? "TG"
                  : "PUSH";
              await sendTelegramMessage(
                TELEGRAM_LOG_CHAT_ID,
                `${ikon} <b>TERKIRIM [${kanal}]</b> | ${escapeTelegramHtml(nama)} (${escapeTelegramHtml(kelasJabatan)}) | ${escapeTelegramHtml(statusJudul)} ${escapeTelegramHtml(jamMenit)} WIB`
              );
            } else {
              await sendTelegramMessage(
                TELEGRAM_LOG_CHAT_ID,
                `⚠️ <b>GAGAL</b> | ${escapeTelegramHtml(nama)} (${escapeTelegramHtml(kelasJabatan)}) | ${escapeTelegramHtml(statusJudul)} ${escapeTelegramHtml(jamMenit)} WIB | ${escapeTelegramHtml(lastTgError || "NO_TG_AND_NO_PUSH")}`
              );
            }
          }

          if (sentViaTelegram && sentViaPush) return "TELEGRAM_SENT | PUSH_SENT";
          if (sentViaTelegram) return "TELEGRAM_SENT";
          if (sentViaPush) {
            return `PUSH_SENT | TG_FAIL: ${lastTgError || "NO_CHAT_ID"}`;
          }
          if (chatIds.length === 0) return "NO_TELEGRAM_ID";
          return `TELEGRAM_FAILED: ${lastTgError}`;
        } catch (e) {
          return `ERROR: ${e instanceof Error ? e.message : String(e)}`;
        }
      };

      const gasTask = async () => {
        const res = await syncScanToGas({
          action: "scan",
          id_user: idUser,
          idUser,
          code: idUser,
          nama,
          peran,
          role: kepsekFlag ? "KEPSEK" : peran,
          kelasJabatan,
          mode,
          metode,
          status_kehadiran: statusKehadiran,
          waktu: jamMenit,
          tanggal: tanggalSlash,
          alasan: gasPulangAwalReason,
          keterangan: gasPulangAwalReason,
          isPulangAwal: isRealPulangAwal,
          skipWa: true,
          allowOutWithoutIn: true,
          isTesting: isBypassMode,
          bypassHoliday: isBypassMode,
        });
        return res.status;
      };

      const [statusNotif, statusGas] = await Promise.all([
        notifTask(),
        gasTask(),
      ]);

      if (logId) {
        await supabase
          .from("scan_logs")
          .update({
            tg_push_status: statusNotif,
            gsheet_status: statusGas,
            status_kehadiran: statusKehadiran,
          })
          .eq("id", logId);
      }
      return { statusNotif, statusGas };
    })();

    const pendingAwait = runInBackground(backgroundJob);
    if (pendingAwait) await pendingAwait;

    return new Response(
      JSON.stringify({
        success: true,
        id_user: idUser,
        nama,
        peran,
        mode: modeLabel,
        status_kehadiran: statusKehadiran,
        is_pulang_awal: isRealPulangAwal,
        alasan_pulang_awal: gasPulangAwalReason || null,
        is_late: isTerlambatScan,
        waktu: jam,
        is_bypass: isBypassMode,
        jadwal_acuan: effectiveSchedule.jamMasuk,
        toleransi_acuan: effectiveSchedule.toleransi,
        is_libur_jadwal: effectiveSchedule.isLibur,
        batas_menit:
          batasMenitScan >= 0
            ? batasMenitScan + effectiveSchedule.toleransi
            : -1,
        scan_menit: scanMenitActual,
        jam_pulang_acuan: effectiveSchedule.jamPulang,
        tg_push_status: "PROCESSING",
        gsheet_status: "SYNCING",
      }),
      { status: 200, headers: CORS_HEADERS }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      }),
      { status: 500, headers: CORS_HEADERS }
    );
  }
});
