import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const PRESENSI_ENGINE_URL =
  Deno.env.get("PRESENSI_ENGINE_URL") ||
  (SUPABASE_URL
    ? `${SUPABASE_URL.replace(/\/+$/, "")}/functions/v1/presensi-engine`
    : "");
const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") || "";
const TELEGRAM_WEBHOOK_SECRET = (Deno.env.get("TELEGRAM_WEBHOOK_SECRET") || "").trim();
const INTERNAL_ENGINE_SECRET = (Deno.env.get("INTERNAL_ENGINE_SECRET") || "").trim();
const PRESENSI_ENGINE_TIMEOUT_MS = 9000;
const ORTU_BASE_URL = (
  Deno.env.get("ORTU_BASE_URL") ||
  (SUPABASE_URL ? SUPABASE_URL.replace(/\/+$/, "") : "") ||
  ""
).trim();

// Konfigurasi Web Push (VAPID) untuk notifikasi balik ke orang tua / guru
const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY") || "";
const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY") || "";
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") || "mailto:admin@smppb.sch.id";

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

// Ambil dari Secret ADMIN_TELEGRAM_CHAT_IDS (pisahkan koma jika lebih dari 1)
const ADMIN_CHAT_IDS = new Set(
  String(Deno.env.get("ADMIN_TELEGRAM_CHAT_IDS") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

const ADMIN_DISPLAY_NAMES: Record<string, string> = {};
for (const entry of String(Deno.env.get("ADMIN_DISPLAY_NAMES") || "").split(",")) {
  const sepIdx = entry.indexOf(":");
  if (sepIdx === -1) continue;
  const id = entry.slice(0, sepIdx).trim();
  const name = entry.slice(sepIdx + 1).trim();
  if (id && name) {
    ADMIN_DISPLAY_NAMES[id] = name;
  }
}

const KEPSEK_TELEGRAM_CHAT_ID = (Deno.env.get("KEPSEK_TELEGRAM_CHAT_ID") || "").trim();

// Jam pengajuan /izin & /sakit dari Supabase Secrets (format HH:MM WIB)
const IZIN_START_TIME = (Deno.env.get("IZIN_START_TIME") || "05:00").trim();
const IZIN_END_TIME = (Deno.env.get("IZIN_END_TIME") || "10:00").trim();

const USERS_TABLE = "users";
const PRESENSI_TABLE = "scan_logs";
const REKAP_TABLE = "rekap_bulanan";
const QUEUE_MSG_TABLE = "admin_queue_messages";
const BROADCAST_RETRY_TABLE = "broadcast_retry_batches";

// Concurrency untuk broadcast 500+ pengguna
const TG_BROADCAST_BATCH_SIZE = 10;
const PUSH_BROADCAST_BATCH_SIZE = 15;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

// Jalankan tugas berat di background agar response Telegram instan
function runInBackground(task: Promise<unknown>) {
  // @ts-ignore - EdgeRuntime tersedia di Supabase Edge Functions
  if (typeof EdgeRuntime !== "undefined" && typeof EdgeRuntime.waitUntil === "function") {
    // @ts-ignore
    EdgeRuntime.waitUntil(task);
  } else {
    task.catch((err) => console.error("BG_TASK_ERR:", err));
  }
}

// Helper pencarian user case-insensitive agar aman dari huruf kecil/besar
async function findUserByIdCI(
  rawId: string,
  columns = "id_user, nama, kelas_jabatan, peran, telegram_chat_id, telegram_chat_id_2"
): Promise<LinkedUserRow | null> {
  const cleanId = String(rawId || "").trim();
  if (!cleanId) return null;
  const { data, error } = await supabase
    .from(USERS_TABLE)
    .select(columns)
    .ilike("id_user", cleanId)
    .maybeSingle();
  if (error || !data) return null;
  return data as unknown as LinkedUserRow;
}

// Daftar perintah publik (Orang Tua / Siswa / Guru) di tombol Menu biru
const PUBLIC_COMMANDS = [
  { command: "start", description: "Hubungkan notifikasi presensi SMP Pembangunan" },
  { command: "kehadiran", description: "Rekap H/S/I/A (hari ini, tanggal, bulan, rentang, total)" },
  { command: "izin", description: "Ajukan izin tidak hadir hari ini (/izin alasan)" },
  { command: "sakit", description: "Ajukan keterangan sakit hari ini (/sakit alasan)" },
  { command: "dinas", description: "Ajukan dinas luar hari ini — khusus Guru (/dinas ket)" },
  { command: "id", description: "Cek Chat ID & User ID Telegram" },
];

// Daftar perintah ringkas khusus Operator Sekolah di tombol Menu biru
const ADMIN_COMMANDS = [
  { command: "admin", description: "Buka panel menu ringkas operator" },
  { command: "antrian", description: "Antrian, tolak & riwayat izin/sakit/dinas" },
  { command: "rekap", description: "Rekap harian, per kelas, izin/sakit & guru" },
  { command: "kehadiran", description: "Rekap H/S/I/A (/kehadiran [ID_USER] [periode])" },
  { command: "izin", description: "Catat izin (/izin [ID_USER] alasan)" },
  { command: "sakit", description: "Catat sakit (/sakit [ID_USER] alasan)" },
  { command: "dinas", description: "Catat dinas luar (/dinas [ID_USER] ket)" },
  { command: "stats", description: "Statistik, belum terhubung & cek notif" },
  { command: "notif", description: "Kirim pengumuman (semua atau ID tertentu)" },
  { command: "migrasi", description: "Broadcast migrasi domain sekolah (khusus Web Push)" },
  { command: "start", description: "Hubungkan notifikasi presensi" },
];

type StatusPresensi = "HADIR" | "IZIN" | "SAKIT" | "DINAS" | "DISPEN";
type LeaveJenis = "IZIN" | "SAKIT" | "DINAS" | "DISPEN";

type LinkedUserRow = {
  id_user: string;
  nama?: string | null;
  kelas_jabatan?: string | null;
  peran?: string | null;
  telegram_chat_id?: string | null;
  telegram_chat_id_2?: string | null;
};

type PendingLeaveItem = {
  id: number;
  id_user: string;
  jenis: LeaveJenis;
  tanggal: string;
  alasan: string | null;
  created_at?: string;
  nama?: string;
  kelas_jabatan?: string;
  log_id?: number | null;
};

type TodayDecisionItem = {
  id: number;
  id_user: string;
  jenis: LeaveJenis;
  status: "APPROVED" | "REJECTED";
  nama: string;
  kelas_jabatan: string;
  catatan_admin?: string | null;
};

type LeaveNotifInfo = {
  leaveId: number;
  nama: string;
  kelasJabatan: string;
  jenis: LeaveJenis;
  tanggal: string;
  alasan: string;
  isGuru?: boolean;
};

type PersonalKehadiranStats = {
  ok: boolean;
  error?: string;
  id_user: string;
  nama: string;
  kelas_jabatan: string;
  is_guru: boolean;
  mode: "day" | "month" | "range" | "total";
  range_start: string;
  range_end: string;
  title_label: string;
  hadir: number;
  sakit: number;
  izin: number;
  dinas: number;
  alpa: number;
  hari_efektif?: number;
  persentase?: number;
  status_hari?: string;
  catatan_hari?: string;
  jam_masuk?: string;
  jam_pulang?: string;
};

type BroadcastFailureItem = {
  channel: "TELEGRAM" | "WEB_PUSH";
  target: string;
  owners: string;
  reason: string;
};

type RetryPushTarget = {
  endpoint: string;
  p256dh: string;
  auth: string;
  id_user: string;
};

type BroadcastRetryBatch = {
  batch_id: string;
  message: string;
  tg_chat_ids: string[];
  push_targets: RetryPushTarget[];
  created_at: string;
  retry_count?: number;
};

type BroadcastResult = {
  tgOk: number;
  tgFail: number;
  pushOk: number;
  pushFail: number;
  pushCleaned: number;
  tgFailedItems: BroadcastFailureItem[];
  pushFailedItems: BroadcastFailureItem[];
  retryBatchId?: string;
};

export interface PushMessageInput {
  idUser: string;
  title: string;
  body: string;
  source: "attendance" | "test_broadcast";
  tagPrefix?: string;
  urlOverride?: string;
}

export function buildOrtuPushPayload(input: PushMessageInput) {
  const cleanId = String(input.idUser || "").trim().toUpperCase();
  const baseUrl = ORTU_BASE_URL
    ? ORTU_BASE_URL.endsWith("/")
      ? ORTU_BASE_URL
      : `${ORTU_BASE_URL}/`
    : "/";
  const defaultUrl = cleanId
    ? `${baseUrl}?id=${encodeURIComponent(cleanId)}`
    : baseUrl;
  const url = input.urlOverride || defaultUrl;
  const tag = `${input.tagPrefix || input.source}-${cleanId || "ALL"}-${Date.now()}`;

  const payload = {
    title: input.title,
    body: input.body,
    url,
    tag,
    renotify: true,
    id_user: cleanId,
    data: {
      id_user: cleanId,
      url,
      tag,
      source: input.source,
    },
  };

  const options = {
    TTL: 86400,
    urgency: "high" as const,
  };

  return { payload, options };
}

// Fallback memori jika tabel broadcast_retry_batches belum dibuat di Supabase
const memoryRetryBatches = new Map<string, BroadcastRetryBatch>();

const STATUS_PRIORITY: Record<StatusPresensi, number> = {
  HADIR: 1,
  DINAS: 2,
  DISPEN: 2,
  IZIN: 3,
  SAKIT: 4,
};

// Preset alasan penolakan cepat untuk tombol inline /antrian
const REJECT_REASONS: Record<string, { label: string; text: string }> = {
  tanpa_alasan: {
    label: "❌ Tolak Tanpa Catatan",
    text: "",
  },
  surat_kurang: {
    label: "📎 Surat/Bukti Kurang Lengkap",
    text: "Surat atau bukti pendukung belum lengkap",
  },
  data_tidak_sesuai: {
    label: "⚠️ Data Tidak Sesuai",
    text: "Data pengajuan tidak sesuai dengan kondisi sebenarnya",
  },
  sudah_hadir: {
    label: "✅ Sudah Scan Hadir",
    text: "Yang bersangkutan tercatat sudah melakukan presensi hadir di sekolah",
  },
  duplikat: {
    label: "🔁 Pengajuan Duplikat",
    text: "Pengajuan ganda / duplikat untuk tanggal yang sama",
  },
};

function escapeHtml(raw: string): string {
  return String(raw || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeLeaveJenis(raw: unknown): LeaveJenis {
  const s = String(raw || "").trim().toUpperCase();
  if (s.includes("SAKIT")) return "SAKIT";
  if (s.includes("DISPEN") || s.includes("LOMBA")) return "DISPEN";
  if (s.includes("DINAS") || s.includes("DL") || s.includes("TUGAS")) return "DINAS";
  return "IZIN";
}

function getLeaveIcon(jenis: LeaveJenis): string {
  if (jenis === "SAKIT") return "🤒";
  if (jenis === "DINAS") return "🧳";
  if (jenis === "DISPEN") return "🏆";
  return "📩";
}

async function saveRetryBatch(batch: BroadcastRetryBatch): Promise<void> {
  memoryRetryBatches.set(batch.batch_id, batch);
  try {
    const { error } = await supabase.from(BROADCAST_RETRY_TABLE).upsert(
      {
        batch_id: batch.batch_id,
        message: batch.message,
        tg_chat_ids: batch.tg_chat_ids,
        push_targets: batch.push_targets,
        retry_count: batch.retry_count || 0,
        created_at: batch.created_at,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "batch_id" }
    );
    if (error) console.warn("RETRY_BATCH_SAVE_WARN:", error.message);
  } catch (err) {
    console.warn("RETRY_BATCH_SAVE_WARN:", err);
  }
}

async function loadRetryBatch(batchId: string): Promise<BroadcastRetryBatch | null> {
  const cleanId = String(batchId || "").trim();
  if (!cleanId) return null;

  try {
    const { data, error } = await supabase
      .from(BROADCAST_RETRY_TABLE)
      .select("batch_id, message, tg_chat_ids, push_targets, retry_count, created_at")
      .eq("batch_id", cleanId)
      .maybeSingle();

    if (!error && data) {
      return {
        batch_id: String(data.batch_id),
        message: String(data.message || ""),
        tg_chat_ids: Array.isArray(data.tg_chat_ids) ? data.tg_chat_ids : [],
        push_targets: Array.isArray(data.push_targets) ? data.push_targets : [],
        retry_count: Number(data.retry_count || 0),
        created_at: String(data.created_at || new Date().toISOString()),
      };
    }
  } catch (_) {}

  return memoryRetryBatches.get(cleanId) || null;
}

async function deleteRetryBatch(batchId: string): Promise<void> {
  const cleanId = String(batchId || "").trim();
  if (!cleanId) return;
  memoryRetryBatches.delete(cleanId);
  try {
    await supabase.from(BROADCAST_RETRY_TABLE).delete().eq("batch_id", cleanId);
  } catch (_) {}
}

async function sendWebPushToUser(
  idUser: string,
  title: string,
  body: string,
  url?: string
) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;

  const { data: subs } = await supabase
    .from("push_subscriptions")
    .select("endpoint, p256dh, auth")
    .eq("id_user", idUser);

  if (!subs || subs.length === 0) return;

  const { payload, options } = buildOrtuPushPayload({
    idUser,
    title,
    body,
    source: "attendance",
    tagPrefix: "notif",
    urlOverride: url,
  });

  const payloadStr = JSON.stringify(payload);

  await Promise.allSettled(
    subs.map(async (sub) => {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payloadStr,
          options
        );
      } catch (err: any) {
        if (err?.statusCode === 410 || err?.statusCode === 404) {
          await supabase.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
        }
      }
    })
  );
}

function parseTesNotifArgs(rawArgs: string): {
  targetIds: string[];
  messageText: string;
} {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return {
      targetIds: [],
      messageText:
        "Ini adalah pesan pengumuman / uji coba notifikasi presensi SMP Pembangunan.",
    };
  }

  const firstSpaceIdx = trimmed.search(/\s/);
  const firstToken =
    firstSpaceIdx === -1 ? trimmed : trimmed.slice(0, firstSpaceIdx);
  const restToken =
    firstSpaceIdx === -1 ? "" : trimmed.slice(firstSpaceIdx + 1).trim();

  const candidateIds = firstToken
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const looksLikeIdList =
    candidateIds.length > 0 &&
    candidateIds.every((tok) => /^[A-Z0-9_-]{3,32}$/.test(tok) && /\d/.test(tok));

  if (!looksLikeIdList) {
    return { targetIds: [], messageText: trimmed };
  }

  return {
    targetIds: [...new Set(candidateIds)],
    messageText:
      restToken ||
      "Ini adalah pesan uji coba notifikasi presensi SMP Pembangunan.",
  };
}

async function resolveBroadcastTargets(targetIds?: string[]): Promise<{
  tgChatIds: string[];
  pushTargets: RetryPushTarget[];
  matchedUsers: LinkedUserRow[];
  missingIds: string[];
  usersWithoutAnyChannel: LinkedUserRow[];
}> {
  const cleanIds = [
    ...new Set(
      (targetIds || []).map((s) => s.trim().toUpperCase()).filter(Boolean)
    ),
  ];
  const cleanSet = new Set(cleanIds);

  const { data: allUsers } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, peran, telegram_chat_id, telegram_chat_id_2");

  const userRows = (
    cleanSet.size > 0
      ? (allUsers || []).filter((u) =>
          cleanSet.has(String(u.id_user || "").trim().toUpperCase())
        )
      : allUsers || []
  ) as LinkedUserRow[];

  const foundSet = new Set(
    userRows.map((u) => String(u.id_user || "").trim().toUpperCase())
  );
  const missingIds = cleanIds.filter((id) => !foundSet.has(id));

  const tgSet = new Set<string>();
  const usersWithoutAnyChannel: LinkedUserRow[] = [];

  const { data: allSubs } = await supabase
    .from("push_subscriptions")
    .select("endpoint, p256dh, auth, id_user");

  const subs =
    cleanSet.size > 0
      ? (allSubs || []).filter((s) =>
          cleanSet.has(String(s.id_user || "").trim().toUpperCase())
        )
      : allSubs || [];

  const pushUserSet = new Set(
    subs.map((s) => String(s.id_user || "").trim().toUpperCase())
  );

  for (const u of userRows) {
    const uid = String(u.id_user || "").trim().toUpperCase();
    const s1 = String(u.telegram_chat_id || "").trim();
    const s2 = String(u.telegram_chat_id_2 || "").trim();
    if (s1) tgSet.add(s1);
    if (s2) tgSet.add(s2);
    if (!s1 && !s2 && !pushUserSet.has(uid)) {
      usersWithoutAnyChannel.push(u);
    }
  }

  const pushTargets: RetryPushTarget[] =
    VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY
      ? subs.map((sub) => ({
          endpoint: String(sub.endpoint || ""),
          p256dh: String(sub.p256dh || ""),
          auth: String(sub.auth || ""),
          id_user: String(sub.id_user || ""),
        }))
      : [];

  return {
    tgChatIds: [...tgSet],
    pushTargets,
    matchedUsers: userRows,
    missingIds,
    usersWithoutAnyChannel,
  };
}

async function countBroadcastTargets(targetIds?: string[]): Promise<{
  tgCount: number;
  pushCount: number;
  matchedCount: number;
  missingIds: string[];
  noChannelUsers: LinkedUserRow[];
}> {
  const resolved = await resolveBroadcastTargets(targetIds);
  return {
    tgCount: resolved.tgChatIds.length,
    pushCount: resolved.pushTargets.length,
    matchedCount: resolved.matchedUsers.length,
    missingIds: resolved.missingIds,
    noChannelUsers: resolved.usersWithoutAnyChannel,
  };
}

async function buildCekNotifMessage(filterRaw?: string): Promise<string> {
  const filter = String(filterRaw || "").trim();
  const filterLower = filter.toLowerCase();

  const { data: users, error: uErr } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, peran, telegram_chat_id, telegram_chat_id_2")
    .order("kelas_jabatan", { ascending: true })
    .order("nama", { ascending: true });

  if (uErr) return `❌ Gagal mengambil data user: ${escapeHtml(uErr.message)}`;

  const { data: pushRows, error: pErr } = await supabase
    .from("push_subscriptions")
    .select("id_user");

  if (pErr) return `❌ Gagal mengambil data push_subscriptions: ${escapeHtml(pErr.message)}`;

  const pushUserSet = new Set(
    (pushRows || []).map((r) => String(r.id_user || "").trim().toUpperCase())
  );

  const today = getTodayWIB();
  const failedLogUsers = new Map<string, string[]>();
  try {
    const { data: logs } = await supabase
      .from(PRESENSI_TABLE)
      .select("id_user, mode, tg_push_status_masuk, tg_push_status_pulang")
      .gte("created_at", `${today}T00:00:00+07:00`)
      .lte("created_at", `${today}T23:59:59.999+07:00`)
      .limit(500);

    for (const row of logs || []) {
      const uid = String(row.id_user || "").trim().toUpperCase();
      if (!uid) continue;

      const modeUpper = String((row as any).mode || "").trim().toUpperCase();
      const isOut = modeUpper === "OUT";

      const issues: string[] = [];
      const notifSt = String(
        (isOut
          ? (row as any).tg_push_status_pulang
          : (row as any).tg_push_status_masuk) || ""
      ).trim();
      const notifStUpper = notifSt.toUpperCase();

      // Deteksi gagal kirim notifikasi Telegram / Web Push
      if (
        notifStUpper.includes("FAIL") ||
        notifStUpper.includes("ERR") ||
        notifStUpper === "NO_TELEGRAM_ID" ||
        notifStUpper === "USER_NOT_FOUND"
      ) {
        const labelMode = isOut ? "Pulang" : "Masuk";
        issues.push(`Notif ${labelMode}:${notifSt.slice(0, 50)}`);
      }

      if (issues.length > 0) {
        failedLogUsers.set(uid, [
          ...new Set([...(failedLogUsers.get(uid) || []), ...issues]),
        ]);
      }
    }
  } catch (err) {
    console.warn("CEKNOTIF_LOG_WARN:", err);
  }

  let rows = (users || []) as LinkedUserRow[];
  let scopeLabel = "Siswa & Guru/Tendik";

  if (filterLower === "guru" || filterLower === "tendik") {
    rows = rows.filter((u) => isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan));
    scopeLabel = "Guru / Tendik";
  } else if (filterLower === "siswa") {
    rows = rows.filter((u) => !isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan));
    scopeLabel = "Siswa";
  } else if (filter) {
    rows = rows.filter((u) =>
      String(u.kelas_jabatan || "").toLowerCase().includes(filterLower)
    );
    scopeLabel = `Kelas ${filter.toUpperCase()}`;
  }

  const noBoth: LinkedUserRow[] = [];
  const hasChannelButFailed: Array<{ user: LinkedUserRow; channels: string; reasons: string[] }> = [];

  for (const u of rows) {
    const uid = String(u.id_user || "").trim().toUpperCase();
    const hasTg = Boolean(
      String(u.telegram_chat_id || "").trim() ||
        String(u.telegram_chat_id_2 || "").trim()
    );
    const hasPush = pushUserSet.has(uid);

    if (!hasTg && !hasPush) {
      noBoth.push(u);
    } else {
      const logReasons = failedLogUsers.get(uid);
      if (logReasons && logReasons.length > 0) {
        const ch = hasTg && hasPush ? "TG+Push" : hasTg ? "TG" : "Push";
        hasChannelButFailed.push({ user: u, channels: ch, reasons: logReasons });
      }
    }
  }

  if (noBoth.length === 0 && hasChannelButFailed.length === 0) {
    return (
      `✅ <b>Cek Notifikasi — ${escapeHtml(scopeLabel)}</b>\n\n` +
      `Semua pengguna (<b>${rows.length}</b>) sudah terhubung ke minimal 1 jalur notifikasi (<b>Telegram</b> atau <b>Web Push</b>) dan tidak ada log gagal menerima hari ini (<b>${today}</b>).`
    );
  }

  const maxDisplay = 30;
  const sections: string[] = [
    `📵 <b>Cek Notifikasi — ${escapeHtml(scopeLabel)}</b> (${today})`,
    `• <b>Total dicek:</b> ${rows.length} user\n` +
      `• <b>Tanpa TG & Push:</b> ${noBoth.length} | <b>Punya tapi Gagal Terima:</b> ${hasChannelButFailed.length}`,
  ];

  if (noBoth.length > 0) {
    const lines = noBoth.slice(0, maxDisplay).map((u, idx) => {
      const roleTag = isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
        ? "Guru/Tendik"
        : u.kelas_jabatan || "Siswa";
      return `${idx + 1}. <b>${escapeHtml(String(u.nama || u.id_user))}</b> (${escapeHtml(roleTag)}) — <code>${escapeHtml(String(u.id_user))}</code>`;
    });
    const more =
      noBoth.length > maxDisplay ? `\n<i>...+${noBoth.length - maxDisplay} lainnya</i>` : "";
    sections.push(
      `🚫 <b>Tanpa TG & Push Sama Sekali (${noBoth.length}):</b>\n${lines.join("\n")}${more}`
    );
  } else {
    sections.push(`🚫 <b>Tanpa TG & Push Sama Sekali:</b> <i>Tidak ada ✅</i>`);
  }

  if (hasChannelButFailed.length > 0) {
    const failLines = hasChannelButFailed.slice(0, maxDisplay).map((item, idx) => {
      const u = item.user;
      const roleTag = isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
        ? "Guru/Tendik"
        : u.kelas_jabatan || "Siswa";
      return (
        `${idx + 1}. <b>${escapeHtml(String(u.nama || u.id_user))}</b> (${escapeHtml(roleTag)}) — <code>${escapeHtml(String(u.id_user))}</code> [${item.channels}]\n` +
        `   <i>Gagal: ${escapeHtml(item.reasons.join(", "))}</i>`
      );
    });
    const moreFail =
      hasChannelButFailed.length > maxDisplay
        ? `\n<i>...+${hasChannelButFailed.length - maxDisplay} lainnya</i>`
        : "";
    sections.push(
      `⚠️ <b>Punya TG/Push tapi Gagal Menerima (${hasChannelButFailed.length}):</b>\n${failLines.join("\n")}${moreFail}`
    );
  } else {
    sections.push(`⚠️ <b>Punya TG/Push tapi Gagal Menerima:</b> <i>Tidak ada ✅</i>`);
  }

  sections.push(
    `<i>Filter: <code>/ceknotif</code> | <code>/ceknotif guru</code> | <code>/ceknotif siswa</code> | <code>/ceknotif 7A</code></i>`
  );

  return sections.join("\n\n");
}

function formatBroadcastFailuresSection(
  tgFailedItems: BroadcastFailureItem[],
  pushFailedItems: BroadcastFailureItem[],
  maxPerChannel = 15
): string {
  const blocks: string[] = [];

  if (tgFailedItems.length > 0) {
    const lines = tgFailedItems.slice(0, maxPerChannel).map((item, idx) => {
      return (
        `${idx + 1}. <b>${escapeHtml(item.owners)}</b>\n` +
        `   • Chat ID: <code>${escapeHtml(item.target)}</code>\n` +
        `   • Alasan: <i>${escapeHtml(item.reason)}</i>`
      );
    });
    const more =
      tgFailedItems.length > maxPerChannel
        ? `\n<i>...+${tgFailedItems.length - maxPerChannel} gagal Telegram lainnya</i>`
        : "";
    blocks.push(
      `❌ <b>Rincian Gagal Telegram (${tgFailedItems.length}):</b>\n${lines.join("\n")}${more}`
    );
  }

  if (pushFailedItems.length > 0) {
    const lines = pushFailedItems.slice(0, maxPerChannel).map((item, idx) => {
      return (
        `${idx + 1}. <b>${escapeHtml(item.owners)}</b>\n` +
        `   • Endpoint: <code>${escapeHtml(item.target)}</code>\n` +
        `   • Alasan: <i>${escapeHtml(item.reason)}</i>`
      );
    });
    const more =
      pushFailedItems.length > maxPerChannel
        ? `\n<i>...+${pushFailedItems.length - maxPerChannel} gagal Web Push lainnya</i>`
        : "";
    blocks.push(
      `❌ <b>Rincian Gagal Web Push (${pushFailedItems.length}):</b>\n${lines.join("\n")}${more}`
    );
  }

  return blocks.join("\n\n");
}

async function executeBroadcastTargets(params: {
  messageText: string;
  tgChatIds: string[];
  pushTargets: RetryPushTarget[];
  isRetry?: boolean;
}): Promise<BroadcastResult> {
  const { messageText, tgChatIds, pushTargets, isRetry = false } = params;

  let tgOk = 0;
  let tgFail = 0;
  let pushOk = 0;
  let pushFail = 0;
  let pushCleaned = 0;

  const tgFailedItems: BroadcastFailureItem[] = [];
  const pushFailedItems: BroadcastFailureItem[] = [];
  const retryTgIds: string[] = [];
  const retryPushTargets: RetryPushTarget[] = [];

  const cleanMsg =
    messageText.trim() ||
    "Ini adalah pesan pengumuman / uji coba notifikasi presensi SMP Pembangunan.";

  const { data: users } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, telegram_chat_id, telegram_chat_id_2");

  const userById = new Map<
    string,
    { id_user: string; nama: string; kelas_jabatan: string }
  >();

  const tgOwners = new Map<
    string,
    Array<{ id_user: string; nama: string; kelas_jabatan: string }>
  >();

  const pushOwner = (
    chatId: string,
    owner: { id_user: string; nama: string; kelas_jabatan: string }
  ) => {
    const list = tgOwners.get(chatId) || [];
    if (!list.some((item) => item.id_user === owner.id_user)) {
      list.push(owner);
      tgOwners.set(chatId, list);
    }
  };

  for (const u of users || []) {
    const owner = {
      id_user: String(u.id_user || "").trim(),
      nama: String(u.nama || u.id_user || "-").trim(),
      kelas_jabatan: String(u.kelas_jabatan || "-").trim(),
    };
    if (owner.id_user) {
      userById.set(owner.id_user.toUpperCase(), owner);
    }

    const s1 = String(u.telegram_chat_id || "").trim();
    const s2 = String(u.telegram_chat_id_2 || "").trim();
    if (s1) pushOwner(s1, owner);
    if (s2) pushOwner(s2, owner);
  }

  // Batching Telegram agar 500+ penerima cepat & aman di bawah rate limit
  const uniqueTgIds = [...new Set(tgChatIds.map((s) => s.trim()).filter(Boolean))];
  for (let i = 0; i < uniqueTgIds.length; i += TG_BROADCAST_BATCH_SIZE) {
    const batch = uniqueTgIds.slice(i, i + TG_BROADCAST_BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (targetChatId) => {
        const owners = tgOwners.get(targetChatId) || [];
        const ownerSummary = owners
          .map((o) => `${o.nama} (${o.kelas_jabatan}) [${o.id_user}]`)
          .join(", ");

        if (!TELEGRAM_BOT_TOKEN) {
          tgFail++;
          retryTgIds.push(targetChatId);
          tgFailedItems.push({
            channel: "TELEGRAM",
            target: targetChatId,
            owners: ownerSummary || "Tidak diketahui",
            reason: "TELEGRAM_BOT_TOKEN kosong",
          });
          return;
        }

        const ownerLines =
          owners.length > 0
            ? owners
                .map(
                  (o) =>
                    `• <b>${escapeHtml(o.nama)}</b> (${escapeHtml(o.kelas_jabatan)}) — <code>${escapeHtml(o.id_user)}</code>`
                )
                .join("\n")
            : `• Chat ID <code>${escapeHtml(targetChatId)}</code>`;

        const prefixHeader = isRetry
          ? `🔁 <b>Pengumuman Ulang — SMP Pembangunan</b>`
          : `📢 <b>Pengumuman — SMP Pembangunan</b>`;

        const tgMessage =
          `${prefixHeader}\n\n` +
          `${escapeHtml(cleanMsg)}\n\n` +
          `👤 <b>Terhubung dengan data:</b>\n${ownerLines}\n\n` +
          `<i>Dikirim oleh Admin Sekolah via Sistem Presensi SMP Pembangunan.</i>`;

        try {
          const res = await fetch(
            `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: targetChatId,
                text: tgMessage,
                parse_mode: "HTML",
              }),
            }
          );
          const json = await res.json();
          if (res.ok && json?.ok === true) {
            tgOk++;
          } else {
            tgFail++;
            retryTgIds.push(targetChatId);
            const reason = String(json?.description || `HTTP ${res.status}`);
            tgFailedItems.push({
              channel: "TELEGRAM",
              target: targetChatId,
              owners: ownerSummary || "Tidak diketahui",
              reason,
            });
            console.error("TG_BROADCAST_FAIL:", targetChatId, ownerSummary, reason);
          }
        } catch (err) {
          tgFail++;
          retryTgIds.push(targetChatId);
          const reason = err instanceof Error ? err.message : String(err);
          tgFailedItems.push({
            channel: "TELEGRAM",
            target: targetChatId,
            owners: ownerSummary || "Tidak diketahui",
            reason,
          });
          console.error("TG_BROADCAST_ERR:", targetChatId, ownerSummary, reason);
        }
      })
    );
    if (i + TG_BROADCAST_BATCH_SIZE < uniqueTgIds.length) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  // Batching Web Push agar 500+ perangkat tidak timeout
  if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    for (let i = 0; i < pushTargets.length; i += PUSH_BROADCAST_BATCH_SIZE) {
      const batch = pushTargets.slice(i, i + PUSH_BROADCAST_BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async (sub) => {
          const uid = String(sub.id_user || "").trim();
          const owner = userById.get(uid.toUpperCase());
          const ownerLabel = owner
            ? `${owner.nama} (${owner.kelas_jabatan}) [${owner.id_user}]`
            : uid
            ? `ID ${uid}`
            : "Tanpa ID";

          const identitasText = owner
            ? `(${owner.nama} - ${owner.kelas_jabatan} | ID: ${owner.id_user})`
            : uid
            ? `(ID: ${uid})`
            : "";

          const bodyText = identitasText ? `${cleanMsg}\n${identitasText}` : cleanMsg;

          const { payload, options } = buildOrtuPushPayload({
            idUser: uid,
            title: isRetry
              ? "🔁 Pengumuman Ulang - SMP Pembangunan"
              : "📢 Pengumuman - SMP Pembangunan",
            body: bodyText,
            source: "test_broadcast",
            tagPrefix: isRetry ? "pengumuman-retry" : "pengumuman",
          });

          const endpointShort = String(sub.endpoint || "").slice(-28) || "-";

          try {
            await webpush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: { p256dh: sub.p256dh, auth: sub.auth },
              },
              JSON.stringify(payload),
              options
            );
            pushOk++;
          } catch (err: any) {
            const statusCode = Number(err?.statusCode || 0);
            if (statusCode === 410 || statusCode === 404) {
              await supabase
                .from("push_subscriptions")
                .delete()
                .eq("endpoint", sub.endpoint);
              pushCleaned++;
              pushFailedItems.push({
                channel: "WEB_PUSH",
                target: `...${endpointShort}`,
                owners: ownerLabel,
                reason: `Expired (${statusCode}) — otomatis dihapus`,
              });
            } else {
              pushFail++;
              retryPushTargets.push(sub);
              const reason =
                err?.body || err?.message || `HTTP ${statusCode || "ERR"}`;
              pushFailedItems.push({
                channel: "WEB_PUSH",
                target: `...${endpointShort}`,
                owners: ownerLabel,
                reason: String(reason).slice(0, 120),
              });
              console.error("PUSH_BROADCAST_FAIL:", ownerLabel, endpointShort, reason);
            }
          }
        })
      );
    }
  }

  let retryBatchId: string | undefined;
  if (retryTgIds.length > 0 || retryPushTargets.length > 0) {
    retryBatchId = `bcast_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 7)}`;
    await saveRetryBatch({
      batch_id: retryBatchId,
      message: cleanMsg,
      tg_chat_ids: retryTgIds,
      push_targets: retryPushTargets,
      retry_count: isRetry ? 1 : 0,
      created_at: new Date().toISOString(),
    });
  }

  return {
    tgOk,
    tgFail,
    pushOk,
    pushFail,
    pushCleaned,
    tgFailedItems,
    pushFailedItems,
    retryBatchId,
  };
}

async function sendBroadcastTestNotif(
  messageText: string,
  targetIds?: string[]
): Promise<BroadcastResult> {
  const resolved = await resolveBroadcastTargets(targetIds);
  return executeBroadcastTargets({
    messageText,
    tgChatIds: resolved.tgChatIds,
    pushTargets: resolved.pushTargets,
    isRetry: false,
  });
}

async function retryBroadcastFailedBatch(
  batchId: string
): Promise<{
  found: boolean;
  result?: BroadcastResult;
  prevRetryCount?: number;
}> {
  const batch = await loadRetryBatch(batchId);
  if (!batch) {
    return { found: false };
  }

  const prevRetryCount = Number(batch.retry_count || 0);
  const result = await executeBroadcastTargets({
    messageText: batch.message,
    tgChatIds: batch.tg_chat_ids,
    pushTargets: batch.push_targets,
    isRetry: true,
  });

  if (result.retryBatchId) {
    const nextBatch = await loadRetryBatch(result.retryBatchId);
    if (nextBatch) {
      nextBatch.retry_count = prevRetryCount + 1;
      await saveRetryBatch(nextBatch);
    }
  }

  await deleteRetryBatch(batchId);

  return { found: true, result, prevRetryCount };
}

function buildBroadcastResultMarkup(
  result: BroadcastResult
): Record<string, unknown> | undefined {
  if (!result.retryBatchId) return undefined;
  return {
    inline_keyboard: [
      [
        {
          text: `🔁 Kirim Ulang Gagal (${result.tgFail + result.pushFail})`,
          callback_data: `bcast_retry:${result.retryBatchId}`,
        },
      ],
    ],
  };
}

function parseTimeToMinutes(hhmm: string, fallbackMinutes: number): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return fallbackMinutes;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return fallbackMinutes;
  return h * 60 + m;
}

function getTodayWIB(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function isWithinIzinWindowWIB(): {
  allowed: boolean;
  reason?: "WEEKEND" | "TIME";
  currentTime: string;
  dayName: string;
} {
  const now = new Date();

  const timeFormatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  const dayCodeFormatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jakarta",
    weekday: "short",
  });

  const dayNameFormatter = new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta",
    weekday: "long",
  });

  const currentTime = timeFormatter.format(now);
  const dayCode = dayCodeFormatter.format(now);
  const dayName = dayNameFormatter.format(now);

  if (dayCode === "Sat" || dayCode === "Sun") {
    return { allowed: false, reason: "WEEKEND", currentTime, dayName };
  }

  const [hourStr, minuteStr] = currentTime.split(":");
  const totalMinutes = Number(hourStr) * 60 + Number(minuteStr);

  const startMinutes = parseTimeToMinutes(IZIN_START_TIME, 5 * 60);
  const endMinutes = parseTimeToMinutes(IZIN_END_TIME, 10 * 60);

  if (totalMinutes < startMinutes || totalMinutes > endMinutes) {
    return { allowed: false, reason: "TIME", currentTime, dayName };
  }

  return { allowed: true, currentTime, dayName };
}

function buildIzinWindowClosedMessage(windowCheck: {
  reason?: "WEEKEND" | "TIME";
  currentTime: string;
  dayName: string;
}): string {
  const pesanTolak =
    windowCheck.reason === "WEEKEND"
      ? `📅 <b>Hari Libur (${windowCheck.dayName})</b>\n\n` +
        `Pengajuan <b>/izin</b> dan <b>/sakit</b> melalui bot hanya dibuka pada hari kerja (<b>Senin – Jumat</b>).`
      : `⏰ <b>Di Luar Jam Pengajuan</b>\n\n` +
        `Pengajuan <b>/izin</b> dan <b>/sakit</b> melalui bot hanya dibuka pukul <b>${IZIN_START_TIME} – ${IZIN_END_TIME} WIB</b>.\n` +
        `Waktu saat ini: <b>${windowCheck.dayName}, ${windowCheck.currentTime} WIB</b>.`;

  return `${pesanTolak}\n\n<i>Untuk keperluan mendesak di luar jadwal tersebut, silakan hubungi wali kelas atau operator sekolah.</i>`;
}

async function setBotCommands(
  scope: Record<string, unknown>,
  commands: Array<{ command: string; description: string }>
): Promise<{ ok: boolean; error?: string }> {
  if (!TELEGRAM_BOT_TOKEN) return { ok: false, error: "Token bot kosong" };
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setMyCommands`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope, commands }),
      }
    );
    const json = await res.json();
    if (res.ok && json?.ok === true) return { ok: true };
    return { ok: false, error: json?.description || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function syncTelegramMenus(): Promise<string> {
  const pubRes = await setBotCommands({ type: "default" }, PUBLIC_COMMANDS);
  const lines: string[] = [
    pubRes.ok
      ? `✅ <b>Publik (default):</b> ${PUBLIC_COMMANDS.length} perintah`
      : `❌ <b>Publik (default):</b> ${escapeHtml(String(pubRes.error || "-"))}`,
  ];

  for (const adminId of ADMIN_CHAT_IDS) {
    const numericId = Number(adminId);
    const targetChatId = Number.isNaN(numericId) ? adminId : numericId;
    const admRes = await setBotCommands(
      { type: "chat", chat_id: targetChatId },
      ADMIN_COMMANDS
    );
    lines.push(
      admRes.ok
        ? `✅ <b>Admin <code>${escapeHtml(adminId)}</code>:</b> ${ADMIN_COMMANDS.length} perintah`
        : `❌ <b>Admin <code>${escapeHtml(adminId)}</code>:</b> ${escapeHtml(String(admRes.error || "-"))}`
    );
  }

  return (
    `🔄 <b>Sinkronisasi Menu Telegram Selesai</b>\n\n` +
    lines.join("\n") +
    `\n\n<i>Tutup lalu buka kembali chat bot jika tombol Menu biru belum berubah.</i>`
  );
}

function isGuruOrTendik(
  peranRaw: unknown,
  idUserRaw?: unknown,
  kelasJabatanRaw?: unknown
): boolean {
  const p = String(peranRaw || "").trim().toUpperCase();
  const idU = String(idUserRaw || "").trim().toUpperCase();
  const kj = String(kelasJabatanRaw || "").trim().toUpperCase();

  const byPeran = [
    "GURU",
    "TENDIK",
    "KEPSEK",
    "KEPALA_SEKOLAH",
    "STAF",
    "STAFF",
    "TU",
    "OPERATOR",
    "PEGAWAI",
  ].some((kw) => p.includes(kw));

  const byPrefix = /^(GURU|TENDIK|NIP|NIPY|PTK|KEPSEK)/.test(idU);
  const byJabatan =
    /(GURU|TENDIK|KEPSEK|KEPALA SEKOLAH|OPERATOR|TU|TATA USAHA|PEGAWAI|STAF|STAFF)/.test(
      kj
    );

  return byPeran || byPrefix || byJabatan;
}

async function getLinkedUsersByChatId(chatId: string): Promise<LinkedUserRow[]> {
  const { data, error } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, peran, telegram_chat_id, telegram_chat_id_2")
    .or(`telegram_chat_id.eq.${chatId},telegram_chat_id_2.eq.${chatId}`)
    .order("nama", { ascending: true });

  if (error || !data) return [];
  return data as LinkedUserRow[];
}

function hasGuruAccount(users: LinkedUserRow[]): boolean {
  return users.some((u) =>
    isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
  );
}

function formatPct(part: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.round((part / total) * 100)}%`;
}

function classifyStatus(statusRaw: unknown): StatusPresensi {
  const s = String(statusRaw || "").trim().toUpperCase();
  if (s.includes("SAKIT")) return "SAKIT";
  if (s.includes("DINAS") || s.includes("DL") || s.includes("TUGAS")) return "DINAS";
  if (s.includes("IZIN") || s.includes("IJIN")) return "IZIN";
  return "HADIR";
}

function isValidDateString(dateStr: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateStr);
}

function isValidMonthString(str: string): boolean {
  return /^\d{4}-\d{2}$/.test(str);
}

function getWibDateFromIso(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

function isWeekdayIso(dateIso: string): boolean {
  const [y, m, d] = dateIso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 5, 0, 0));
  const day = dt.getUTCDay();
  return day !== 0 && day !== 6;
}

function listDatesInRange(startIso: string, endIso: string): string[] {
  const result: string[] = [];
  const [sy, sm, sd] = startIso.split("-").map(Number);
  const [ey, em, ed] = endIso.split("-").map(Number);
  const cur = new Date(Date.UTC(sy, sm - 1, sd, 5, 0, 0));
  const end = new Date(Date.UTC(ey, em - 1, ed, 5, 0, 0));
  while (cur <= end) {
    result.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return result;
}

function listWeekdaysInRange(startIso: string, endIso: string): string[] {
  const result: string[] = [];
  const [sy, sm, sd] = startIso.split("-").map(Number);
  const [ey, em, ed] = endIso.split("-").map(Number);
  const cur = new Date(Date.UTC(sy, sm - 1, sd, 5, 0, 0));
  const end = new Date(Date.UTC(ey, em - 1, ed, 5, 0, 0));
  while (cur <= end) {
    const iso = cur.toISOString().slice(0, 10);
    if (isWeekdayIso(iso)) result.push(iso);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return result;
}

async function fetchHolidayDatesInRange(
  startIso: string,
  endIso: string,
  targetKey: "SISWA" | "GURU"
): Promise<Set<string>> {
  const holidaySet = new Set<string>();
  const { data } = await supabase
    .from("jadwal_harian")
    .select("tanggal, target_key, status_hari, jam_masuk")
    .gte("tanggal", startIso)
    .lte("tanggal", endIso)
    .in("target_key", [targetKey, "SEMUA", "ALL"]);

  for (const row of data || []) {
    const tgl = String(row.tanggal || "").trim();
    const stHari = String(row.status_hari || "").trim().toLowerCase();
    const jm = String(row.jam_masuk || "").trim().toUpperCase();
    const isLibur =
      stHari.includes("libur") ||
      stHari.includes("tidak efektif") ||
      stHari.includes("non aktif") ||
      jm === "LIBUR" ||
      jm === "-";
    if (tgl && isLibur) {
      holidaySet.add(tgl);
    }
  }
  return holidaySet;
}

async function getRekapBulan(sbClient: any, idUser: string, bulan: string) {
  const { data, error } = await sbClient
    .from(REKAP_TABLE)
    .select("*")
    .eq("id_user", idUser)
    .eq("bulan", bulan)
    .maybeSingle();

  if (error) {
    console.error("Error getRekapBulan:", error);
    return null;
  }
  return data;
}

async function getRekapRentangBulan(
  sbClient: any,
  idUser: string,
  startYm: string,
  endYm: string
) {
  let s = startYm;
  let e = endYm;
  if (s > e) [s, e] = [e, s];

  const { data, error } = await sbClient
    .from(REKAP_TABLE)
    .select("hadir, terlambat, sakit, izin, dinas, alpa, hari_efektif, bulan")
    .eq("id_user", idUser)
    .gte("bulan", s)
    .lte("bulan", e);

  if (error || !data || data.length === 0) return null;

  const total = data.reduce(
    (acc: any, row: any) => ({
      hadir: acc.hadir + Number(row.hadir || 0),
      terlambat: acc.terlambat + Number(row.terlambat || 0),
      sakit: acc.sakit + Number(row.sakit || 0),
      izin: acc.izin + Number(row.izin || 0),
      dinas: acc.dinas + Number(row.dinas || 0),
      alpa: acc.alpa + Number(row.alpa || 0),
      hari_efektif: acc.hari_efektif + Number(row.hari_efektif || 0),
    }),
    { hadir: 0, terlambat: 0, sakit: 0, izin: 0, dinas: 0, alpa: 0, hari_efektif: 0 }
  );

  const totalHadirEfektif = total.hadir + total.terlambat + total.dinas;
  total.persentase =
    total.hari_efektif > 0
      ? Number(((totalHadirEfektif / total.hari_efektif) * 100).toFixed(2))
      : 0;

  return total;
}

async function getRekapTotal(sbClient: any, idUser: string) {
  const { data, error } = await sbClient
    .from(REKAP_TABLE)
    .select("hadir, terlambat, sakit, izin, dinas, alpa, hari_efektif")
    .eq("id_user", idUser);

  if (error || !data || data.length === 0) return null;

  const total = data.reduce(
    (acc: any, row: any) => ({
      hadir: acc.hadir + Number(row.hadir || 0),
      terlambat: acc.terlambat + Number(row.terlambat || 0),
      sakit: acc.sakit + Number(row.sakit || 0),
      izin: acc.izin + Number(row.izin || 0),
      dinas: acc.dinas + Number(row.dinas || 0),
      alpa: acc.alpa + Number(row.alpa || 0),
      hari_efektif: acc.hari_efektif + Number(row.hari_efektif || 0),
    }),
    { hadir: 0, terlambat: 0, sakit: 0, izin: 0, dinas: 0, alpa: 0, hari_efektif: 0 }
  );

  const totalHadirEfektif = total.hadir + total.terlambat + total.dinas;
  total.persentase =
    total.hari_efektif > 0
      ? Number(((totalHadirEfektif / total.hari_efektif) * 100).toFixed(2))
      : 0;

  return total;
}

async function computePersonalKehadiran(params: {
  user: LinkedUserRow;
  mode: "day" | "month" | "range" | "total";
  value?: string;
  valueEnd?: string;
}): Promise<PersonalKehadiranStats> {
  const { user, mode } = params;
  const today = getTodayWIB();
  const thisMonth = today.slice(0, 7);
  const isGuru = isGuruOrTendik(user.peran, user.id_user, user.kelas_jabatan);

  let rangeStart = today;
  let rangeEnd = today;
  let titleLabel = "";

  if (mode === "day") {
    const targetDay =
      params.value && isValidDateString(params.value) ? params.value : today;
    rangeStart = targetDay;
    rangeEnd = targetDay;
    titleLabel = `Tanggal ${targetDay}`;
  } else if (mode === "month") {
    const targetMonth =
      params.value && isValidMonthString(params.value)
        ? params.value
        : thisMonth;
    const [y, m] = targetMonth.split("-").map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    rangeStart = `${targetMonth}-01`;
    rangeEnd = `${targetMonth}-${String(lastDay).padStart(2, "0")}`;
    if (rangeEnd > today) rangeEnd = today;
    titleLabel = `Bulan ${targetMonth}`;
  } else if (mode === "range") {
    let startYm =
      params.value && isValidMonthString(params.value) ? params.value : thisMonth;
    let endYm =
      params.valueEnd && isValidMonthString(params.valueEnd) ? params.valueEnd : startYm;
    if (startYm > endYm) [startYm, endYm] = [endYm, startYm];
    const [ey, em] = endYm.split("-").map(Number);
    const lastDay = new Date(Date.UTC(ey, em, 0)).getUTCDate();
    rangeStart = `${startYm}-01`;
    rangeEnd = `${endYm}-${String(lastDay).padStart(2, "0")}`;
    if (rangeEnd > today) rangeEnd = today;
    titleLabel = startYm === endYm ? `Bulan ${startYm}` : `Rentang ${startYm} s/d ${endYm}`;
  } else {
    rangeStart = "2020-01-01";
    rangeEnd = today;
    titleLabel = "Total Keseluruhan";
  }

  if (mode === "total") {
    const cachedTotal = await getRekapTotal(supabase, user.id_user);
    if (cachedTotal) {
      return {
        ok: true,
        id_user: user.id_user,
        nama: String(user.nama || user.id_user),
        kelas_jabatan: String(user.kelas_jabatan || "-"),
        is_guru: isGuru,
        mode,
        range_start: rangeStart,
        range_end: rangeEnd,
        title_label: titleLabel,
        hadir: Number(cachedTotal.hadir || 0) + Number(cachedTotal.terlambat || 0),
        sakit: Number(cachedTotal.sakit || 0),
        izin: Number(cachedTotal.izin || 0),
        dinas: Number(cachedTotal.dinas || 0),
        alpa: Number(cachedTotal.alpa || 0),
        hari_efektif: Number(cachedTotal.hari_efektif || 0),
        persentase: Number(cachedTotal.persentase || 0),
      };
    }
  } else if (mode === "range") {
    const startYm = rangeStart.slice(0, 7);
    const endYm = rangeEnd.slice(0, 7);
    const cachedRange = await getRekapRentangBulan(supabase, user.id_user, startYm, endYm);
    if (cachedRange) {
      return {
        ok: true,
        id_user: user.id_user,
        nama: String(user.nama || user.id_user),
        kelas_jabatan: String(user.kelas_jabatan || "-"),
        is_guru: isGuru,
        mode,
        range_start: rangeStart,
        range_end: rangeEnd,
        title_label: titleLabel,
        hadir: Number(cachedRange.hadir || 0) + Number(cachedRange.terlambat || 0),
        sakit: Number(cachedRange.sakit || 0),
        izin: Number(cachedRange.izin || 0),
        dinas: Number(cachedRange.dinas || 0),
        alpa: Number(cachedRange.alpa || 0),
        hari_efektif: Number(cachedRange.hari_efektif || 0),
        persentase: Number(cachedRange.persentase || 0),
      };
    }
  } else if (mode === "month") {
    const bulanKey = rangeStart.slice(0, 7);
    const cachedBulan = await getRekapBulan(supabase, user.id_user, bulanKey);
    if (cachedBulan) {
      return {
        ok: true,
        id_user: user.id_user,
        nama: String(user.nama || user.id_user),
        kelas_jabatan: String(user.kelas_jabatan || "-"),
        is_guru: isGuru,
        mode,
        range_start: rangeStart,
        range_end: rangeEnd,
        title_label: titleLabel,
        hadir: Number(cachedBulan.hadir || 0) + Number(cachedBulan.terlambat || 0),
        sakit: Number(cachedBulan.sakit || 0),
        izin: Number(cachedBulan.izin || 0),
        dinas: Number(cachedBulan.dinas || 0),
        alpa: Number(cachedBulan.alpa || 0),
        hari_efektif: Number(cachedBulan.hari_efektif || 0),
        persentase: Number(cachedBulan.persentase || 0),
      };
    }
  }

  const startWIB = `${rangeStart}T00:00:00+07:00`;
  const endWIB = `${rangeEnd}T23:59:59.999+07:00`;

  const [logsRes, leavesRes] = await Promise.all([
    supabase
      .from(PRESENSI_TABLE)
      .select("created_at, mode, status_kehadiran")
      .eq("id_user", user.id_user)
      .gte("created_at", startWIB)
      .lte("created_at", endWIB)
      .order("created_at", { ascending: true }),
    supabase
      .from("izin_sakit")
      .select("jenis, alasan, tanggal, status")
      .eq("id_user", user.id_user)
      .eq("status", "APPROVED")
      .gte("tanggal", rangeStart)
      .lte("tanggal", rangeEnd),
  ]);

  if (logsRes.error || leavesRes.error) {
    return {
      ok: false,
      error: logsRes.error?.message || leavesRes.error?.message || "DB Error",
      id_user: user.id_user,
      nama: String(user.nama || user.id_user),
      kelas_jabatan: String(user.kelas_jabatan || "-"),
      is_guru: isGuru,
      mode,
      range_start: rangeStart,
      range_end: rangeEnd,
      title_label: titleLabel,
      hadir: 0,
      sakit: 0,
      izin: 0,
      dinas: 0,
      alpa: 0,
    };
  }

  type DayTrack = {
    hasIn: boolean;
    hasOut: boolean;
    jamMasuk?: string;
    jamPulang?: string;
    leave: StatusPresensi | null;
  };
  const dailyMap = new Map<string, DayTrack>();

  const formatJamWib = (iso: string) =>
    new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(iso));

  const setLeave = (tgl: string, nextLeave: StatusPresensi) => {
    const entry = dailyMap.get(tgl) || { hasIn: false, hasOut: false, leave: null };
    if (!entry.leave || STATUS_PRIORITY[nextLeave] > STATUS_PRIORITY[entry.leave]) {
      entry.leave = nextLeave;
    }
    dailyMap.set(tgl, entry);
  };

  for (const row of logsRes.data || []) {
    const tgl = getWibDateFromIso(String(row.created_at));
    const entry = dailyMap.get(tgl) || { hasIn: false, hasOut: false, leave: null };
    const modeUpper = String(row.mode || "").trim().toUpperCase();
    if (modeUpper === "IN") {
      entry.hasIn = true;
      if (!entry.jamMasuk) entry.jamMasuk = formatJamWib(String(row.created_at));
      dailyMap.set(tgl, entry);
    } else if (modeUpper === "OUT") {
      entry.hasOut = true;
      entry.jamPulang = formatJamWib(String(row.created_at));
      dailyMap.set(tgl, entry);
    }
  }

  for (const l of leavesRes.data || []) {
    const jenis = normalizeLeaveJenis(`${l.jenis || ""} ${l.alasan || ""}`);
    const tgl = String(l.tanggal || rangeStart);
    if (tgl >= rangeStart && tgl <= rangeEnd) {
      setLeave(tgl, jenis);
    }
  }

  const holidayDates = await fetchHolidayDatesInRange(
    rangeStart,
    rangeEnd,
    isGuru ? "GURU" : "SISWA"
  );

  const effectiveStart =
    mode === "total" && dailyMap.size > 0
      ? [...dailyMap.keys()].sort()[0]
      : rangeStart;

  const evalDates =
    effectiveStart <= rangeEnd
      ? listWeekdaysInRange(effectiveStart, rangeEnd)
      : [];

  let hadir = 0,
    sakit = 0,
    izin = 0,
    dinas = 0,
    alpa = 0;

  const resolveDayStatus = (tgl: string): string => {
    if (!isWeekdayIso(tgl) || holidayDates.has(tgl)) {
      return "LIBUR / TIDAK EFEKTIF";
    }
    const track = dailyMap.get(tgl);
    if (track?.leave === "SAKIT") return "SAKIT";
    if (track?.leave === "IZIN") return "IZIN";
    if (track?.leave === "DINAS") return "DINAS";
    if (track?.hasIn && track?.hasOut) return "HADIR";
    return "ALPA";
  };

  for (const tgl of evalDates) {
    if (holidayDates.has(tgl)) continue;
    const st = resolveDayStatus(tgl);
    if (st === "HADIR") hadir++;
    else if (st === "SAKIT") sakit++;
    else if (st === "IZIN") izin++;
    else if (st === "DINAS") dinas++;
    else if (st === "ALPA") alpa++;
  }

  const statusHari = mode === "day" ? resolveDayStatus(rangeStart) : undefined;
  let catatanHari = "";
  if (mode === "day" && statusHari === "ALPA") {
    const t = dailyMap.get(rangeStart);
    if (t?.hasIn && !t?.hasOut) catatanHari = "(hanya scan masuk)";
    else if (!t?.hasIn && t?.hasOut) catatanHari = "(hanya scan pulang)";
  }

  const todayTrack = mode === "day" ? dailyMap.get(rangeStart) : undefined;

  return {
    ok: true,
    id_user: user.id_user,
    nama: String(user.nama || user.id_user),
    kelas_jabatan: String(user.kelas_jabatan || "-"),
    is_guru: isGuru,
    mode,
    range_start: rangeStart,
    range_end: rangeEnd,
    title_label: titleLabel,
    hadir,
    sakit,
    izin,
    dinas,
    alpa,
    status_hari: statusHari,
    catatan_hari: catatanHari,
    jam_masuk: todayTrack?.jamMasuk,
    jam_pulang: todayTrack?.jamPulang,
  };
}

async function buildPersonalKehadiranMessage(params: {
  user: LinkedUserRow;
  mode: "day" | "month" | "range" | "total";
  value?: string;
  valueEnd?: string;
}): Promise<{ text: string; replyMarkup: Record<string, unknown> }> {
  const { user, mode } = params;
  const today = getTodayWIB();
  const thisMonth = today.slice(0, 7);

  const stats = await computePersonalKehadiran(params);
  if (!stats.ok) {
    return {
      text: `❌ Gagal mengambil rekap kehadiran: ${escapeHtml(String(stats.error || "-"))}`,
      replyMarkup: { inline_keyboard: [] },
    };
  }

  const dinasLine = stats.is_guru ? `• 🧳 Dinas (D): <b>${stats.dinas}</b>\n` : "";
  const extraInfo = stats.catatan_hari ? ` <i>(${escapeHtml(stats.catatan_hari)})</i>` : "";
  const jamLine =
    mode === "day" && (stats.jam_masuk || stats.jam_pulang)
      ? `• <b>Jam Masuk:</b> ${escapeHtml(stats.jam_masuk || "-")} WIB | <b>Pulang:</b> ${escapeHtml(stats.jam_pulang || "-")} WIB\n`
      : "";

  const detailLine =
    mode === "day"
      ? `\n📌 <b>Status:</b> <b>${escapeHtml(String(stats.status_hari || "-"))}</b>${extraInfo}\n${jamLine}`
      : (mode === "month" || mode === "range" || mode === "total") &&
        stats.hari_efektif !== undefined
      ? `\n📌 <b>Hari Efektif:</b> ${stats.hari_efektif} hari • <b>Kehadiran:</b> ${stats.persentase ?? 0}%\n`
      : "";

  const text =
    `📊 <b>Rekap Kehadiran — ${escapeHtml(stats.title_label)}</b>\n` +
    `• <b>Nama:</b> ${escapeHtml(stats.nama)} (${escapeHtml(stats.kelas_jabatan)})\n` +
    `• <b>ID:</b> <code>${escapeHtml(stats.id_user)}</code>\n` +
    detailLine +
    `\n• 🟢 Hadir (H): <b>${stats.hadir}</b>\n` +
    `• 🤒 Sakit (S): <b>${stats.sakit}</b>\n` +
    `• 📩 Izin (I): <b>${stats.izin}</b>\n` +
    dinasLine +
    `• 🔴 Alpa (A): <b>${stats.alpa}</b>\n\n` +
    `<i>*Hadir dihitung jika sudah scan masuk & pulang.\n` +
    `*Sabtu, Minggu, tanggal merah & hari tidak efektif tidak dihitung alpa.</i>\n\n` +
    `<i>Format manual:\n` +
    `• Per tanggal: <code>/kehadiran ${today}</code>\n` +
    `• Per bulan: <code>/kehadiran ${thisMonth}</code>\n` +
    `• Rentang bulan: <code>/kehadiran 2026-07 ${thisMonth}</code>\n` +
    `• Total: <code>/kehadiran total</code></i>`;

  const replyMarkup = {
    inline_keyboard: [
      [
        { text: "📅 Hari Ini", callback_data: `khd:day:${user.id_user}:${today}` },
        { text: "🗓️ Bulan Ini", callback_data: `khd:month:${user.id_user}:${thisMonth}` },
      ],
      [
        { text: "📈 Total Keseluruhan", callback_data: `khd:total:${user.id_user}:all` },
      ],
    ],
  };

  return { text, replyMarkup };
}

async function fetchStatusMapByDate(
  tanggal: string
): Promise<{ statusMap: Map<string, StatusPresensi>; error?: string }> {
  const startWIB = `${tanggal}T00:00:00+07:00`;
  const endWIB = `${tanggal}T23:59:59.999+07:00`;

  const [logsRes, leavesRes] = await Promise.all([
    supabase
      .from(PRESENSI_TABLE)
      .select("id_user, mode, status_kehadiran")
      .gte("created_at", startWIB)
      .lte("created_at", endWIB),
   supabase
      .from("izin_sakit")
      .select("id_user, jenis, alasan, status")
      .eq("status", "APPROVED")
      .eq("tanggal", tanggal),
  ]);

  if (logsRes.error || leavesRes.error) {
    return {
      statusMap: new Map(),
      error: logsRes.error?.message || leavesRes.error?.message,
    };
  }

  const statusMap = new Map<string, StatusPresensi>();
  const applyStatus = (idUser: string, next: StatusPresensi) => {
    if (!idUser) return;
    const current = statusMap.get(idUser);
    if (!current || STATUS_PRIORITY[next] > STATUS_PRIORITY[current]) {
      statusMap.set(idUser, next);
    }
  };

  for (const row of logsRes.data || []) {
    const idUser = String(row.id_user || "").trim().toUpperCase();
    const modeUpper = String(row.mode || "").trim().toUpperCase();
    if (modeUpper === "LEAVE") continue;

    applyStatus(idUser, "HADIR");
  }

  for (const l of leavesRes.data || []) {
    const idUser = String(l.id_user || "").trim().toUpperCase();
    const next = normalizeLeaveJenis(`${l.jenis || ""} ${l.alasan || ""}`);
    applyStatus(idUser, next);
  }

  return { statusMap };
}

type PresensiEngineResult = {
  ok: boolean;
  status: number;
  parsed: Record<string, unknown> | null;
  rawText: string;
  errorMessage?: string;
};

async function callPresensiEngine(
  payload: Record<string, unknown>,
  timeoutMs = PRESENSI_ENGINE_TIMEOUT_MS
): Promise<PresensiEngineResult> {
  if (!PRESENSI_ENGINE_URL) {
    return {
      ok: false,
      status: 0,
      parsed: null,
      rawText: "",
      errorMessage: "PRESENSI_ENGINE_URL belum diset",
    };
  }

  if (!SUPABASE_SERVICE_ROLE_KEY) {
    const msg =
      "SUPABASE_SERVICE_ROLE_KEY kosong; panggilan mutasi ke presensi-engine dibatalkan";
    console.error("PRESENSI_ENGINE_AUTH_ERR:", msg, {
      action: payload.action,
      leave_id: payload.leave_id ?? null,
      id_user: payload.id_user ?? null,
    });
    return {
      ok: false,
      status: 401,
      parsed: null,
      rawText: "",
      errorMessage: msg,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    apikey: SUPABASE_SERVICE_ROLE_KEY,
  };

  if (INTERNAL_ENGINE_SECRET) {
    headers["x-internal-secret"] = INTERNAL_ENGINE_SECRET;
  }

  try {
    const res = await fetch(PRESENSI_ENGINE_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
    } catch (_) {
      parsed = null;
    }

    const ok = res.ok && parsed?.success !== false;
    return {
      ok,
      status: res.status,
      parsed,
      rawText,
      errorMessage: ok
        ? undefined
        : String(
            parsed?.message ||
              parsed?.error ||
              rawText.slice(0, 180) ||
              `HTTP ${res.status}`
          ),
    };
  } catch (err) {
    const isAbort =
      err instanceof DOMException
        ? err.name === "AbortError"
        : err instanceof Error && err.name === "AbortError";
    const msg = isAbort
      ? `Timeout setelah ${timeoutMs}ms`
      : err instanceof Error
      ? err.message
      : String(err);

    console.error("PRESENSI_ENGINE_FETCH_ERR:", {
      action: payload.action,
      error: msg,
    });

    return {
      ok: false,
      status: isAbort ? 408 : 0,
      parsed: null,
      rawText: "",
      errorMessage: msg,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function resetApprovedLeavesForUser(
  rawTargetId: string,
  tanggal: string
): Promise<string> {
  const startWIB = `${tanggal}T00:00:00+07:00`;
  const endWIB = `${tanggal}T23:59:59.999+07:00`;

  const user = await findUserByIdCI(rawTargetId, "id_user, nama, kelas_jabatan");
  if (!user) {
    return `⚠️ User dengan ID <code>${escapeHtml(rawTargetId)}</code> tidak ditemukan.`;
  }

  const targetId = String(user.id_user);

  const { data: deletedLogs, error: delLogErr } = await supabase
    .from(PRESENSI_TABLE)
    .delete()
    .eq("id_user", targetId)
    .eq("mode", "LEAVE")
    .gte("created_at", startWIB)
    .lte("created_at", endWIB)
    .select("id");

  if (delLogErr) {
    return `❌ Gagal menghapus log LEAVE di scan_logs: ${escapeHtml(delLogErr.message)}`;
  }

  const { data: deletedLeaves, error: delLeaveErr } = await supabase
    .from("izin_sakit")
    .delete()
    .eq("id_user", targetId)
    .eq("tanggal", tanggal)
    .select("id");

  if (delLeaveErr) {
    return `❌ Gagal menghapus data di izin_sakit: ${escapeHtml(delLeaveErr.message)}`;
  }

  const logCount = deletedLogs?.length || 0;
  const leaveCount = deletedLeaves?.length || 0;

  let engineStatusText = "ℹ️ Dilewati (PRESENSI_ENGINE_URL belum diset)";
  if (PRESENSI_ENGINE_URL) {
    const engineRes = await callPresensiEngine({
      action: "reset_scan_today",
      id_user: user.id_user,
      idUser: user.id_user,
      mode: "ALL",
      tanggal: tanggal,
    });

    if (!engineRes.ok) {
      engineStatusText = `⚠️ Engine: ${escapeHtml(
        engineRes.errorMessage || `HTTP ${engineRes.status}`
      )}`;
    } else {
      engineStatusText = "✅ Sinkronisasi reset ke presensi-engine selesai";
    }
  }

  if (logCount === 0 && leaveCount === 0 && engineStatusText.startsWith("⚠️")) {
    return (
      `ℹ️ Tidak ditemukan data izin/sakit/dinas di Supabase untuk <b>${escapeHtml(String(user.nama))}</b> (<code>${escapeHtml(String(user.id_user))}</code>) pada tanggal <b>${tanggal}</b>.\n` +
      `• <b>Engine:</b> ${engineStatusText}`
    );
  }

  return (
    `♻️ <b>Reset Izin/Sakit/Dinas Berhasil</b>\n` +
    `• <b>Nama:</b> ${escapeHtml(String(user.nama))} (${escapeHtml(String(user.kelas_jabatan || "-"))})\n` +
    `• <b>ID:</b> <code>${escapeHtml(String(user.id_user))}</code>\n` +
    `• <b>Tanggal:</b> ${tanggal}\n` +
    `• <b>Supabase:</b> ${leaveCount} pengajuan (izin_sakit) & ${logCount} log LEAVE (scan_logs) terhapus\n` +
    `• <b>Engine:</b> ${engineStatusText}`
  );
}

// ==================== HELPER ANTRIAN & RIWAYAT HARI INI ====================

async function fetchPendingQueue(limit = 20): Promise<PendingLeaveItem[]> {
  const { data: leaves } = await supabase
    .from("izin_sakit")
    .select("id, id_user, jenis, tanggal, alasan, created_at")
    .eq("status", "PENDING")
    .order("id", { ascending: true })
    .limit(limit);

  if (!leaves || leaves.length === 0) return [];

  const ids = [...new Set(leaves.map((l) => String(l.id_user)))];
  const { data: users } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan")
    .in("id_user", ids);

  const userMap = new Map((users || []).map((u) => [String(u.id_user), u]));

  return leaves.map((l) => {
    const u = userMap.get(String(l.id_user));
    const jenisNorm = normalizeLeaveJenis(`${l.jenis || ""} ${l.alasan || ""}`);
    return {
      id: Number(l.id),
      id_user: String(l.id_user),
      jenis: jenisNorm,
      tanggal: String(l.tanggal || ""),
      alasan: l.alasan,
      created_at: l.created_at,
      nama: u?.nama || String(l.id_user),
      kelas_jabatan: u?.kelas_jabatan || "-",
      log_id: null,
    };
  });
}

function getQueueDisplayNumber(queue: PendingLeaveItem[], leaveId: number): number {
  const idx = queue.findIndex((q) => q.id === leaveId);
  return idx >= 0 ? idx + 1 : 0;
}

async function fetchTodayDecisionHistory(limit = 15): Promise<TodayDecisionItem[]> {
  const { data: leaves } = await supabase
    .from("izin_sakit")
    .select("id, id_user, jenis, status, catatan_admin, tanggal")
    .eq("tanggal", today)
    .in("status", ["APPROVED", "REJECTED"])
    .order("id", { ascending: false })
    .limit(limit);

  if (!leaves || leaves.length === 0) return [];

  const ids = [...new Set(leaves.map((l) => String(l.id_user)))];
  const { data: users } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan")
    .in("id_user", ids);

  const userMap = new Map((users || []).map((u) => [String(u.id_user), u]));

  return leaves.map((l) => {
    const u = userMap.get(String(l.id_user));
    return {
      id: Number(l.id),
      id_user: String(l.id_user),
      jenis: normalizeLeaveJenis(l.jenis),
      status: String(l.status).toUpperCase() === "APPROVED" ? "APPROVED" : "REJECTED",
      nama: String(u?.nama || l.id_user),
      kelas_jabatan: String(u?.kelas_jabatan || "-"),
      catatan_admin: l.catatan_admin,
    };
  });
}

async function buildRiwayatIzinMessage(tanggalInput?: string): Promise<string> {
  const targetDate =
    tanggalInput && isValidDateString(tanggalInput)
      ? tanggalInput
      : getTodayWIB();

  const { data: leaves, error: lErr } = await supabase
    .from("izin_sakit")
    .select("id, id_user, jenis, status, alasan, catatan_admin, tanggal")
    .eq("tanggal", targetDate)
    .in("status", ["APPROVED", "REJECTED"])
    .order("id", { ascending: false });

  if (lErr) {
    return `❌ Gagal mengambil riwayat izin: ${escapeHtml(lErr.message)}`;
  }

  if (!leaves || leaves.length === 0) {
    return (
      `📜 <b>Riwayat Izin/Sakit/Dinas (${targetDate})</b>\n\n` +
      `<i>Belum ada pengajuan yang disetujui atau ditolak pada tanggal tersebut.</i>\n\n` +
      `<i>Cek tanggal lain: <code>/riwayatizin YYYY-MM-DD</code></i>`
    );
  }

  const ids = [...new Set(leaves.map((l) => String(l.id_user)))];
  const { data: users } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan")
    .in("id_user", ids);

  const userMap = new Map((users || []).map((u) => [String(u.id_user), u]));

  let countApproved = 0;
  let countRejected = 0;

  const lines = leaves.map((l, idx) => {
    const u = userMap.get(String(l.id_user));
    const nama = escapeHtml(String(u?.nama || l.id_user));
    const kelas = escapeHtml(String(u?.kelas_jabatan || "-"));
    const jenis = normalizeLeaveJenis(l.jenis);
    const isApproved = String(l.status).toUpperCase() === "APPROVED";

    if (isApproved) countApproved++;
    else countRejected++;

    const icon = isApproved ? "✅" : "❌";
    const statusLabel = isApproved ? "Disetujui" : "Ditolak";
    const alasan = escapeHtml(String(l.alasan || "-").trim());
    const catatan = String(l.catatan_admin || "").trim();
    const catatanLine =
      !isApproved && catatan
        ? `\n   <i>Catatan: ${escapeHtml(catatan)}</i>`
        : "";

    return (
      `${idx + 1}. ${icon} <b>${nama}</b> (${kelas}) — <b>${jenis}</b> [${statusLabel}]\n` +
      `   • Alasan: ${alasan}${catatanLine}`
    );
  });

  return (
    `📜 <b>Riwayat Izin/Sakit/Dinas (${targetDate})</b>\n` +
    `• ✅ Disetujui: <b>${countApproved}</b> | ❌ Ditolak: <b>${countRejected}</b>\n\n` +
    lines.join("\n\n") +
    `\n\n<i>Cek tanggal lain: <code>/riwayatizin YYYY-MM-DD</code></i>`
  );
}

function buildQueueListPayload(
  queue: PendingLeaveItem[],
  offset = 0,
  historyToday: TodayDecisionItem[] = []
) {
  const today = getTodayWIB();

  let historyBlock = "";
  if (historyToday.length > 0) {
    const hLines = historyToday.slice(0, 10).map((h) => {
      const iconSt = h.status === "APPROVED" ? "✅" : "❌";
      const labelSt = h.status === "APPROVED" ? "Disetujui" : "Ditolak";
      return `${iconSt} <b>${escapeHtml(h.nama)}</b> (${escapeHtml(h.kelas_jabatan)}) — ${h.jenis} [${labelSt}]`;
    });
    const moreH =
      historyToday.length > 10
        ? `\n<i>+${historyToday.length - 10} riwayat lainnya hari ini</i>`
        : "";
    historyBlock =
      `\n\n📜 <b>Riwayat Diproses Hari Ini (${today}):</b>\n` +
      hLines.join("\n") +
      moreH;
  } else {
    historyBlock = `\n\n📜 <b>Riwayat Hari Ini (${today}):</b> <i>Belum ada yang diproses.</i>`;
  }

  if (queue.length === 0) {
    return {
      text:
        `📭 <b>Antrian Persetujuan Kosong</b>\n` +
        `Tidak ada pengajuan PENDING saat ini.` +
        historyBlock,
      replyMarkup: {
        inline_keyboard: [
          [
            { text: "🔄 Refresh Papan", callback_data: "q_list:0" },
            { text: "📜 Riwayat Lengkap", callback_data: "admin_riwayatizin" },
          ],
        ],
      },
    };
  }

  const safeOffset = ((offset % queue.length) + queue.length) % queue.length;
  const lines = queue.slice(0, 10).map((item, idx) => {
    const marker = idx === safeOffset ? "👉" : "•";
    const icon = getLeaveIcon(item.jenis);
    const alasanSingkat = (item.alasan || "-").slice(0, 32);
    return `${marker} <b>${idx + 1}.</b> ${icon} <b>${escapeHtml(String(item.nama || "-"))}</b> (${escapeHtml(String(item.kelas_jabatan || "-"))}) — <i>${escapeHtml(alasanSingkat)}</i>`;
  });

  const extra =
    queue.length > 10 ? `\n<i>+${queue.length - 10} pengajuan lainnya</i>` : "";

  return {
    text:
      `🗂️ <b>Antrian Persetujuan (${queue.length} menunggu)</b>\n\n` +
      lines.join("\n") +
      extra +
      `\n\n<i>Klik <b>Review</b> untuk memproses satu per satu.</i>` +
      historyBlock,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: `🔍 Review`,
            callback_data: `q_review:${queue[safeOffset].id}`,
          },
          { text: "🔄 Refresh", callback_data: `q_list:${safeOffset}` },
        ],
        [
          { text: "📜 Riwayat Lengkap", callback_data: "admin_riwayatizin" },
        ],
      ],
    },
  };
}

function buildSingleReviewPayload(queue: PendingLeaveItem[], leaveId: number) {
  const idx = queue.findIndex((q) => q.id === leaveId);
  if (idx === -1) return buildQueueListPayload(queue, 0);

  const item = queue[idx];
  const nomorUrut = idx + 1;
  const nextItem = queue[(idx + 1) % queue.length];
  const icon = getLeaveIcon(item.jenis);
  const logRef = item.log_id ?? 0;

  return {
    text:
      `${icon} <b>Review Persetujuan (${nomorUrut} dari ${queue.length})</b>\n\n` +
      `• <b>Nama:</b> ${escapeHtml(String(item.nama || "-"))} (${escapeHtml(String(item.kelas_jabatan || "-"))})\n` +
      `• <b>ID User:</b> <code>${escapeHtml(item.id_user)}</code>\n` +
      `• <b>Jenis:</b> <b>${item.jenis}</b> (${escapeHtml(item.tanggal)})\n` +
      `• <b>Alasan:</b> ${escapeHtml(item.alasan || "-")}\n\n` +
      `<i>Tolak dengan alasan kustom: <code>/tolak ${item.id} alasan Anda</code></i>`,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: `✅ Setujui`,
            callback_data: `q_ok:${item.id}:${logRef}:${item.jenis}`,
          },
          {
            text: `❌ Tolak`,
            callback_data: `q_no_menu:${item.id}:${logRef}:${item.jenis}`,
          },
        ],
        [
          { text: "⏭️ Lewati", callback_data: `q_review:${nextItem.id}` },
          { text: "📋 Daftar", callback_data: `q_list:${idx}` },
        ],
      ],
    },
  };
}

function buildRejectReasonMenuPayload(
  leaveId: number,
  logRef: number,
  jenis: LeaveJenis,
  nama = "",
  nomorUrut = 0
) {
  const headerNama = nama ? ` untuk <b>${escapeHtml(nama)}</b>` : "";
  const labelNo = nomorUrut > 0 ? `#${nomorUrut}` : `#${leaveId}`;
  return {
    text:
      `❌ <b>Pilih Alasan Penolakan</b>${headerNama}\n\n` +
      `Pilih salah satu alasan cepat di bawah ini, atau ketik manual:\n` +
      `<code>/tolak ${leaveId} alasan kustom Anda</code>`,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: REJECT_REASONS.surat_kurang.label,
            callback_data: `q_no:${leaveId}:${logRef}:${jenis}:surat_kurang`,
          },
        ],
        [
          {
            text: REJECT_REASONS.data_tidak_sesuai.label,
            callback_data: `q_no:${leaveId}:${logRef}:${jenis}:data_tidak_sesuai`,
          },
        ],
        [
          {
            text: REJECT_REASONS.sudah_hadir.label,
            callback_data: `q_no:${leaveId}:${logRef}:${jenis}:sudah_hadir`,
          },
        ],
        [
          {
            text: REJECT_REASONS.duplikat.label,
            callback_data: `q_no:${leaveId}:${logRef}:${jenis}:duplikat`,
          },
        ],
        [
          {
            text: REJECT_REASONS.tanpa_alasan.label,
            callback_data: `q_no:${leaveId}:${logRef}:${jenis}:tanpa_alasan`,
          },
        ],
        [
          {
            text: "↩️ Batal / Kembali",
            callback_data: `q_review:${leaveId}`,
          },
        ],
      ],
    },
  };
}

async function editTelegramMessageWithMarkup(
  chatId: number | string,
  messageId: number,
  text: string,
  replyMarkup?: Record<string, unknown>
): Promise<boolean> {
  if (!TELEGRAM_BOT_TOKEN || !chatId || !messageId) return false;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          text,
          parse_mode: "HTML",
          reply_markup: replyMarkup || { inline_keyboard: [] },
        }),
      }
    );
    const json = await res.json();
    return Boolean(res.ok && json?.ok === true);
  } catch (_) {
    return false;
  }
}

async function deleteTelegramMessage(
  chatId: number | string,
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
    return Boolean(res.ok && json?.ok === true);
  } catch (_) {
    return false;
  }
}

async function saveQueueMessageId(adminChatId: string, messageId: number) {
  await supabase.from(QUEUE_MSG_TABLE).upsert(
    {
      admin_chat_id: adminChatId,
      queue_message_id: messageId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "admin_chat_id" }
  );
}

async function sendAndTrackQueueMessage(
  chatId: string,
  text: string,
  replyMarkup: Record<string, unknown>
) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return;
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: "HTML",
          reply_markup: replyMarkup,
        }),
      }
    );
    const json = await res.json();
    if (res.ok && json?.ok === true && json?.result?.message_id) {
      await saveQueueMessageId(chatId, Number(json.result.message_id));
    }
  } catch (err) {
    console.error("TG_QUEUE_SEND_ERR:", chatId, err);
  }
}

async function upsertAdminQueueBoard(excludeChatId?: string) {
  const [queue, historyToday] = await Promise.all([
    fetchPendingQueue(),
    fetchTodayDecisionHistory(),
  ]);
  const payload = buildQueueListPayload(queue, 0, historyToday);

  for (const adminId of ADMIN_CHAT_IDS) {
    if (!adminId || adminId === excludeChatId) continue;

    const { data: qRow } = await supabase
      .from(QUEUE_MSG_TABLE)
      .select("queue_message_id")
      .eq("admin_chat_id", adminId)
      .maybeSingle();

    const existingMsgId = Number(qRow?.queue_message_id || 0);
    if (existingMsgId > 0) {
      await deleteTelegramMessage(adminId, existingMsgId);
    }

    await sendAndTrackQueueMessage(adminId, payload.text, payload.replyMarkup);
  }
}

async function notifyAdminsNewLeave(params: {
  leaveId: number;
  nama: string;
  kelasJabatan: string;
  jenis: LeaveJenis;
  tanggal: string;
  alasan: string;
  excludeChatId?: string;
  isGuru?: boolean;
}) {
  const queue = await fetchPendingQueue();
  const nomorUrut = getQueueDisplayNumber(queue, params.leaveId) || queue.length;

  const icon = getLeaveIcon(params.jenis);
  const alertText =
    `${icon} <b>Pengajuan ${params.jenis} Baru</b>\n` +
    `• <b>Nama:</b> ${escapeHtml(params.nama)} (${escapeHtml(params.kelasJabatan)})\n` +
    `• <b>Tanggal:</b> ${escapeHtml(params.tanggal)}\n` +
    `• <b>Alasan:</b> ${escapeHtml(params.alasan || "-")}\n` +
    `<i>Papan /antrian telah diperbarui di bawah.</i>`;

  for (const adminId of ADMIN_CHAT_IDS) {
    if (!adminId || adminId === params.excludeChatId) continue;
    await sendTelegramReply(adminId, alertText);
  }

  await upsertAdminQueueBoard(params.excludeChatId);

  // CC senyap khusus pengajuan Guru/Tendik ke Kepala Sekolah + simpan kepsek_message_id
  if (params.isGuru && KEPSEK_TELEGRAM_CHAT_ID) {
    const kepsekText =
      `${icon} <b>Informasi Pengajuan ${params.jenis} Guru/Tendik (#${nomorUrut}) [TELEGRAM]</b>\n` +
      `• <b>Nama:</b> ${escapeHtml(params.nama)} (${escapeHtml(params.kelasJabatan)})\n` +
      `• <b>Tanggal:</b> ${escapeHtml(params.tanggal)}\n` +
      `• <b>Alasan:</b> ${escapeHtml(params.alasan || "-")}\n` +
      `<i>Status: Menunggu verifikasi operator sekolah.</i>`;

    const kepsekMsgId = await sendTelegramReply(KEPSEK_TELEGRAM_CHAT_ID, kepsekText);
    if (kepsekMsgId && params.leaveId) {
      const { error: updErr } = await supabase
        .from("izin_sakit")
        .update({ kepsek_message_id: kepsekMsgId })
        .eq("id", params.leaveId);
      if (updErr) console.error("TG_KEPSEK_UPDATE_ERR:", updErr);
    }
  }
}

async function triggerLeaveApprovedNotif(params: {
  leaveId: number;
  idUser: string;
  nama: string;
  kelasJabatan?: string;
  isGuru?: boolean;
  jenis: LeaveJenis;
  tanggalMulai?: string;
  alasan?: string | null;
  approverName?: string;
}) {
  const tgl = params.tanggalMulai || getTodayWIB();
  const isGuru = params.isGuru ?? false;
  const labelJenis = params.jenis === "DINAS" ? "DINAS LUAR" : params.jenis;

  const title =
    params.jenis === "SAKIT"
      ? "🤒 PERSETUJUAN SAKIT"
      : params.jenis === "DINAS"
      ? "🧳 PERSETUJUAN DINAS LUAR"
      : "📩 PERSETUJUAN IZIN";

  const closingText =
    params.jenis === "SAKIT"
      ? isGuru
        ? "Semoga Bapak/Ibu lekas sembuh dan dapat kembali bertugas dengan sehat. Terima kasih."
        : "Semoga Ananda lekas sembuh dan dapat kembali belajar dengan sehat. Terima kasih."
      : params.jenis === "DINAS"
      ? "Selamat bertugas dan semoga diberi kelancaran. Terima kasih."
      : isGuru
      ? "Semoga urusan Bapak/Ibu dilancarkan dan dimudahkan. Terima kasih."
      : "Semoga urusan Ananda/keluarga dilancarkan dan dimudahkan. Terima kasih.";

  const identitas = params.kelasJabatan
    ? `${params.nama} (${params.kelasJabatan})`
    : params.nama;

  const body = `${identitas}, pengajuan ${labelJenis} pada ${tgl} dengan keterangan ${params.alasan || "-"} telah DISETUJUI. ${closingText}`;

  const tasks: Promise<unknown>[] = [
    sendWebPushToUser(params.idUser, title, body),
  ];

  if (PRESENSI_ENGINE_URL) {
    tasks.push(
      (async () => {
        const approver = params.approverName || "TG_OPERATOR";
        const engineRes = await callPresensiEngine({
          action: "approve_leave",
          leave_id: params.leaveId,
          jenis: params.jenis,
          preserve_mode: "LEAVE",
          approved_by: approver,
          catatan_admin: `Dicatat langsung via Telegram oleh ${approver}`,
          skip_notif: true,
        });

        console.log("ENGINE_APPROVE_LEAVE_RES:", {
          ok: engineRes.ok,
          status: engineRes.status,
          leaveId: params.leaveId,
          idUser: params.idUser,
          jenis: params.jenis,
          error: engineRes.errorMessage || null,
          body: engineRes.rawText.slice(0, 300),
        });
      })()
    );
  } else {
    console.warn("ENGINE_APPROVE_LEAVE_SKIP: PRESENSI_ENGINE_URL kosong");
  }

  await Promise.allSettled(tasks);
}

async function resolveApproverName(actorId: string): Promise<string> {
  const cleanId = String(actorId || "").trim();
  if (!cleanId) return "TG_OPERATOR";

  if (ADMIN_DISPLAY_NAMES[cleanId]) {
    return ADMIN_DISPLAY_NAMES[cleanId];
  }

  const linked = await getLinkedUsersByChatId(cleanId);
  if (linked.length > 0) {
    const preferred =
      linked.find((u) =>
        isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
      ) || linked[0];
    if (preferred?.nama) {
      return String(preferred.nama).trim();
    }
  }
  return `TG_${cleanId}`;
}

async function processLeaveDecision(params: {
  isApprove: boolean;
  leaveId: number;
  logIdHint?: number;
  targetStatus: LeaveJenis;
  actorId: string;
  catatanAdmin?: string;
}): Promise<{ ok: boolean; summary: string; nextLeaveId?: number }> {
  const { isApprove, leaveId, targetStatus, actorId, catatanAdmin } = params;

  const { data: leaveRow } = await supabase
    .from("izin_sakit")
    .select("id, id_user, jenis, tanggal, alasan, status")
    .eq("id", leaveId)
    .maybeSingle();;

  const idUser = String(leaveRow?.id_user || "").trim();
  if (!idUser || !leaveRow) {
    return { ok: false, summary: `⚠️ Data pengajuan #${leaveId} tidak ditemukan.` };
  }

  const { data: siswa } = await supabase
    .from(USERS_TABLE)
    .select("nama, kelas_jabatan, peran, telegram_chat_id, telegram_chat_id_2")
    .eq("id_user", idUser)
    .maybeSingle();

  const ortuTargets = [
    ...new Set(
      [
        String(siswa?.telegram_chat_id || "").trim(),
        String(siswa?.telegram_chat_id_2 || "").trim(),
      ].filter(Boolean)
    ),
  ];

  if (ortuTargets.includes(String(actorId).trim())) {
    return {
      ok: false,
      summary: `⛔ <b>Tidak Diizinkan</b>\nAnda tidak dapat menyetujui atau menolak pengajuan milik sendiri (#${leaveId}). Silakan minta <b>admin lain</b> untuk memprosesnya.`,
    };
  }

  const namaUser = String(siswa?.nama || idUser);
  const kelasUser = String(siswa?.kelas_jabatan || "-");
  const tglUser = String(leaveRow.tanggal || getTodayWIB());
  const alasanUser = String(leaveRow.alasan || "-").trim();
  const isGuru = isGuruOrTendik(siswa?.peran, idUser, kelasUser);
  const currentDbStatus = String(leaveRow.status || "").toUpperCase();
  const approverName = await resolveApproverName(actorId);

  if (isApprove) {
    if (currentDbStatus === "APPROVED") {
      const remaining = await fetchPendingQueue();
      return {
        ok: true,
        summary: `ℹ️ Pengajuan #${leaveId} sudah APPROVED sebelumnya.`,
        nextLeaveId: remaining[0]?.id,
      };
    }

    await supabase
      .from("izin_sakit")
      .update({
        jenis: targetStatus,
        status: "APPROVED",
        catatan_admin: `Disetujui via Telegram oleh ${approverName}`,
        approved_by: approverName,
        approved_at: new Date().toISOString(),
      })
      .eq("id", leaveId);

    const penutup =
      targetStatus === "SAKIT"
        ? isGuru
          ? "Semoga Bapak/Ibu lekas sembuh dan dapat kembali bertugas dengan sehat. Terima kasih."
          : "Semoga Ananda lekas sembuh dan dapat kembali belajar dengan sehat. Terima kasih."
        : targetStatus === "DINAS"
        ? "Selamat bertugas dan semoga diberi kelancaran. Terima kasih."
        : isGuru
        ? "Semoga urusan Bapak/Ibu dilancarkan dan dimudahkan. Terima kasih."
        : "Semoga urusan Ananda/keluarga dilancarkan dan dimudahkan. Terima kasih.";

    const labelJudul =
      targetStatus === "SAKIT"
        ? "🤒 PERSETUJUAN SAKIT"
        : targetStatus === "DINAS"
        ? "🧳 PERSETUJUAN DINAS LUAR"
        : "📩 PERSETUJUAN IZIN";

    const labelJenis = targetStatus === "DINAS" ? "DINAS LUAR" : targetStatus;

    const tgApprovedText =
      `<b>${labelJudul}</b>\n\n` +
      `${escapeHtml(namaUser)} (${escapeHtml(kelasUser)}), pengajuan <b>${labelJenis}</b> pada ${escapeHtml(tglUser)} dengan keterangan ${escapeHtml(alasanUser)} telah <b>DISETUJUI</b>. ${penutup}`;
    const pushTitle = labelJudul;
    const pushBody = `${namaUser} (${kelasUser}), pengajuan ${labelJenis} pada ${tglUser} dengan keterangan ${alasanUser} telah DISETUJUI. ${penutup}`;

    const bgApproveTasks = async () => {
      const tasks: Promise<unknown>[] = [
        ...ortuTargets.map(async (tId) => {
          const msgId = await sendTelegramReply(tId, tgApprovedText);
          if (
            msgId &&
            KEPSEK_TELEGRAM_CHAT_ID &&
            String(tId).trim() === KEPSEK_TELEGRAM_CHAT_ID
          ) {
            await supabase
              .from("izin_sakit")
              .update({ kepsek_message_id: msgId })
              .eq("id", leaveId);
          }
        }),
        sendWebPushToUser(idUser, pushTitle, pushBody),
      ];

      if (PRESENSI_ENGINE_URL) {
        tasks.push(
          (async () => {
            const engineRes = await callPresensiEngine({
              action: "approve_leave",
              leave_id: leaveId,
              jenis: targetStatus,
              preserve_mode: "LEAVE",
              approved_by: approverName,
              catatan_admin: `Disetujui via Telegram oleh ${approverName}`,
              skip_notif: true,
            });

            if (!engineRes.ok) {
              console.error(
                "PRESENSI_ENGINE_APPROVE_ERR:",
                leaveId,
                engineRes.errorMessage || `HTTP ${engineRes.status}`
              );
            }
          })()
        );
      }

      await Promise.allSettled(tasks);
    };

    runInBackground(bgApproveTasks());

    const remaining = await fetchPendingQueue();
    return {
      ok: true,
      summary: `✅ Disetujui: <b>${escapeHtml(namaUser)}</b> (${targetStatus})`,
      nextLeaveId: remaining[0]?.id,
    };
  }

  // Idempotency guard untuk penolakan ganda
  if (currentDbStatus === "REJECTED") {
    const remaining = await fetchPendingQueue();
    return {
      ok: true,
      summary: `ℹ️ Pengajuan #${leaveId} sudah REJECTED sebelumnya.`,
      nextLeaveId: remaining[0]?.id,
    };
  }

  const cleanCatatan = String(catatanAdmin || "").trim();
  const dbCatatan = cleanCatatan
    ? `Ditolak via Telegram oleh ${approverName}: ${cleanCatatan}`
    : `Ditolak via Telegram oleh ${approverName}`;

  await supabase
    .from("izin_sakit")
    .update({
      jenis: targetStatus,
      status: "REJECTED",
      catatan_admin: dbCatatan,
      approved_by: approverName,
      approved_at: new Date().toISOString(),
    })
    .eq("id", leaveId);

  const penutupTolak =
    targetStatus === "DINAS" || isGuru
      ? "Apabila terdapat kekeliruan atau memerlukan konfirmasi lebih lanjut, silakan hubungi bagian kepegawaian atau operator sekolah. Terima kasih."
      : "Apabila terdapat kekeliruan atau memerlukan konfirmasi lebih lanjut, silakan hubungi wali kelas atau operator sekolah. Terima kasih.";

  const labelJudulTolak =
    targetStatus === "SAKIT"
      ? "❌ PENOLAKAN KETERANGAN SAKIT"
      : targetStatus === "DINAS"
      ? "❌ PENOLAKAN DINAS LUAR"
      : "❌ PENOLAKAN IZIN";

  const labelJenisTolak = targetStatus === "DINAS" ? "DINAS LUAR" : targetStatus;

  const alasanTolakTg = cleanCatatan
    ? `\n\n<b>Catatan Operator:</b> ${escapeHtml(cleanCatatan)}`
    : "";
  const alasanTolakPush = cleanCatatan
    ? ` Catatan Operator: ${cleanCatatan}.`
    : "";

  const tgRejectedText =
    `<b>${labelJudulTolak}</b>\n\n` +
    `${escapeHtml(namaUser)} (${escapeHtml(kelasUser)}), pengajuan <b>${labelJenisTolak}</b> pada ${escapeHtml(tglUser)} dengan keterangan ${escapeHtml(alasanUser)} dinyatakan <b>DITOLAK</b> oleh operator sekolah.${alasanTolakTg}\n\n` +
    `${penutupTolak}`;

  const pushRejectTitle = labelJudulTolak;
  const pushRejectBody = `${namaUser} (${kelasUser}), pengajuan ${labelJenisTolak} pada ${tglUser} dengan keterangan ${alasanUser} dinyatakan DITOLAK.${alasanTolakPush} ${penutupTolak}`;

  const bgRejectNotifs = Promise.allSettled([
    ...ortuTargets.map((tId) => sendTelegramReply(tId, tgRejectedText)),
    sendWebPushToUser(idUser, pushRejectTitle, pushRejectBody),
  ]);

  runInBackground(bgRejectNotifs);

  const remaining = await fetchPendingQueue();
  return {
    ok: true,
    summary: `❌ Ditolak: <b>${escapeHtml(namaUser)}</b> (${targetStatus})${
      cleanCatatan ? ` — <i>${escapeHtml(cleanCatatan)}</i>` : ""
    }`,
    nextLeaveId: remaining[0]?.id,
  };
}

// ==================== STATISTIK & REKAP ====================

async function buildTelegramStatsMessage(): Promise<string> {
  const { data: users, error } = await supabase
    .from(USERS_TABLE)
    .select("id_user, peran, kelas_jabatan, telegram_chat_id, telegram_chat_id_2");

  if (error) return `❌ Gagal mengambil statistik: ${escapeHtml(error.message)}`;

  const { data: pushRows, error: pushErr } = await supabase
    .from("push_subscriptions")
    .select("id_user");

  if (pushErr) {
    return `❌ Gagal mengambil data Web Push: ${escapeHtml(pushErr.message)}`;
  }

  const pushUserSet = new Set(
    (pushRows || []).map((r) => String(r.id_user || "").trim().toUpperCase())
  );

  const rows = users || [];

  let siswaTotal = 0,
    siswaTg = 0,
    siswaOneSlot = 0,
    siswaTwoSlot = 0,
    siswaPush = 0,
    siswaBoth = 0,
    siswaNone = 0;

  let guruTotal = 0,
    guruTg = 0,
    guruOneSlot = 0,
    guruTwoSlot = 0,
    guruPush = 0,
    guruBoth = 0,
    guruNone = 0;

  const kelasStats = new Map<
    string,
    { total: number; unlinkedTg: number; push: number; both: number; none: number }
  >();

  for (const u of rows) {
    const idUpper = String(u.id_user || "").trim().toUpperCase();
    const s1 = String(u.telegram_chat_id || "").trim();
    const s2 = String(u.telegram_chat_id_2 || "").trim();
    const countSlot = (s1 ? 1 : 0) + (s2 ? 1 : 0);

    const hasTg = countSlot > 0;
    const hasPush = pushUserSet.has(idUpper);
    const hasBoth = hasTg && hasPush;
    const hasNone = !hasTg && !hasPush;

    if (isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)) {
      guruTotal++;
      if (hasTg) guruTg++;
      if (countSlot === 1) guruOneSlot++;
      if (countSlot === 2) guruTwoSlot++;
      if (hasPush) guruPush++;
      if (hasBoth) guruBoth++;
      if (hasNone) guruNone++;
    } else {
      siswaTotal++;
      const namaKelas =
        String(u.kelas_jabatan || "Tanpa Kelas").trim() || "Tanpa Kelas";
      const entry = kelasStats.get(namaKelas) || {
        total: 0,
        unlinkedTg: 0,
        push: 0,
        both: 0,
        none: 0,
      };
      entry.total++;
      if (hasTg) {
        if (countSlot === 1) siswaOneSlot++;
        if (countSlot === 2) siswaTwoSlot++;
        siswaTg++;
      } else {
        entry.unlinkedTg++;
      }
      if (hasPush) {
        siswaPush++;
        entry.push++;
      }
      if (hasBoth) {
        siswaBoth++;
        entry.both++;
      }
      if (hasNone) {
        siswaNone++;
        entry.none++;
      }
      kelasStats.set(namaKelas, entry);
    }
  }

  const grandTotal = siswaTotal + guruTotal;
  const grandTg = siswaTg + guruTg;
  const grandPush = siswaPush + guruPush;
  const grandBoth = siswaBoth + guruBoth;
  const grandAny = grandTotal - (siswaNone + guruNone);
  const grandNone = siswaNone + guruNone;

  const sortedKelas = [...kelasStats.entries()].sort((a, b) =>
    a[0].localeCompare(b[0], "id", { numeric: true })
  );

  const rincianKelas =
    sortedKelas.length > 0
      ? sortedKelas
          .map(([kelas, st]) => {
            if (st.none === 0) {
              return `• <b>${escapeHtml(kelas)}:</b> 0 belum ✅ <i>(TG:${st.total - st.unlinkedTg} | Push:${st.push} | Keduanya:${st.both})</i>`;
            }
            return `• <b>${escapeHtml(kelas)}:</b> <b>${st.none}</b> belum | TG:${st.total - st.unlinkedTg} • Push:${st.push} • 2-2nya:${st.both}`;
          })
          .join("\n")
      : "• <i>Tidak ada data kelas</i>";

  return (
    `📊 <b>Statistik Notifikasi — SMP Pembangunan</b>\n\n` +
    `👨‍🎓 <b>Siswa (${siswaTotal} total)</b>\n` +
    `• Telegram: <b>${siswaTg}</b> (${formatPct(siswaTg, siswaTotal)}) <i>[1 slot: ${siswaOneSlot} | 2 slot: ${siswaTwoSlot}]</i>\n` +
    `• Web Push: <b>${siswaPush}</b> (${formatPct(siswaPush, siswaTotal)})\n` +
    `• Keduanya (TG + Push): <b>${siswaBoth}</b> (${formatPct(siswaBoth, siswaTotal)})\n` +
    `• Belum sama sekali: <b>${siswaNone}</b>\n\n` +
    `🏫 <b>Rincian per Kelas:</b>\n` +
    `${rincianKelas}\n\n` +
    `👨‍🏫 <b>Guru / Tendik (${guruTotal} total)</b>\n` +
    `• Telegram: <b>${guruTg}</b> (${formatPct(guruTg, guruTotal)}) <i>[1 slot: ${guruOneSlot} | 2 slot: ${guruTwoSlot}]</i>\n` +
    `• Web Push: <b>${guruPush}</b> (${formatPct(guruPush, guruTotal)})\n` +
    `• Keduanya (TG + Push): <b>${guruBoth}</b> (${formatPct(guruBoth, guruTotal)})\n` +
    `• Belum sama sekali: <b>${guruNone}</b>\n\n` +
    `📌 <b>Total Keseluruhan (${grandTotal} user)</b>\n` +
    `• Telegram: <b>${grandTg}</b> (${formatPct(grandTg, grandTotal)})\n` +
    `• Web Push: <b>${grandPush}</b> (${formatPct(grandPush, grandTotal)})\n` +
    `• Keduanya (TG + Push): <b>${grandBoth}</b> (${formatPct(grandBoth, grandTotal)})\n` +
    `• Terjangkau (minimal 1): <b>${grandAny}</b> (${formatPct(grandAny, grandTotal)})\n` +
    `• Belum sama sekali: <b>${grandNone}</b>`
  );
}

async function buildBelumGuruMessage(): Promise<string> {
  const { data: allUsers, error: gErr } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, peran, telegram_chat_id, telegram_chat_id_2")
    .order("nama", { ascending: true });

  if (gErr) return `❌ Gagal mengambil data: ${escapeHtml(gErr.message)}`;

  const guruList = (allUsers || []).filter((u) =>
    isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
  );
  if (guruList.length === 0) {
    return "⚠️ Tidak ditemukan data Guru / Tendik di database.";
  }

  const belumGuru = guruList.filter((u) => {
    const s1 = String(u.telegram_chat_id || "").trim();
    const s2 = String(u.telegram_chat_id_2 || "").trim();
    return !s1 && !s2;
  });

  if (belumGuru.length === 0) {
    return `✅ <b>Mantap! Seluruh Guru / Tendik sudah 100% terhubung</b> (${guruList.length}/${guruList.length}).`;
  }

  const daftarGuru = belumGuru
    .map(
      (u, idx) =>
        `${idx + 1}. <b>${escapeHtml(String(u.nama || "-"))}</b> (${escapeHtml(String(u.kelas_jabatan || u.peran || "-"))})\n<pre>${escapeHtml(String(u.id_user))}</pre>`
    )
    .join("\n");

  return (
    `📋 <b>Belum Terhubung Telegram — Guru / Tendik</b>\n` +
    `Jumlah: <b>${belumGuru.length}</b> dari ${guruList.length} orang\n\n` +
    `${daftarGuru}\n\n` +
    `<i>Klik tombol Copy di pojok kanan kotak ID untuk menyalin, lalu bagikan agar segera ditautkan.</i>`
  );
}

async function buildRekapGuruMessage(tanggalInput?: string): Promise<string> {
  const targetDate =
    tanggalInput && isValidDateString(tanggalInput)
      ? tanggalInput
      : getTodayWIB();

  const { data: users, error: uErr } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, peran")
    .order("nama", { ascending: true });

  if (uErr) return `❌ Gagal mengambil data guru: ${escapeHtml(uErr.message)}`;

  const guruUsers = (users || []).filter((u) =>
    isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
  );
  if (guruUsers.length === 0) {
    return "⚠️ Tidak ditemukan data Guru / Tendik di database.";
  }

  const guruMap = new Map<string, { nama: string; jabatan: string }>();
  for (const g of guruUsers) {
    const uid = String(g.id_user || "").trim().toUpperCase();
    if (uid) {
      guruMap.set(uid, {
        nama: String(g.nama || uid).trim(),
        jabatan: String(g.kelas_jabatan || g.peran || "-").trim(),
      });
    }
  }

  const { data: leaves, error: lErr } = await supabase
    .from("izin_sakit")
    .select("id_user, jenis, status, alasan, tanggal")
    .eq("tanggal", targetDate)
    .neq("status", "REJECTED");

  if (lErr) return `❌ Gagal mengambil data izin/sakit guru: ${escapeHtml(lErr.message)}`;

  const sakitList: string[] = [];
  const izinList: string[] = [];
  const dinasList: string[] = [];
  const seenKey = new Set<string>();

  for (const row of leaves || []) {
    const uid = String(row.id_user || "").trim().toUpperCase();
    const guru = guruMap.get(uid);
    if (!guru) continue;

    const jenis = normalizeLeaveJenis(`${row.jenis || ""} ${row.alasan || ""}`);
    const pendingTag =
      String(row.status || "").toUpperCase() === "PENDING" ? " (PENDING)" : "";
    const label = `${escapeHtml(guru.nama)}${pendingTag}`;
    const dedup = `${jenis}:${uid}:${pendingTag}`;
    if (seenKey.has(dedup)) continue;
    seenKey.add(dedup);

    if (jenis === "SAKIT") sakitList.push(label);
    else if (jenis === "DINAS") dinasList.push(label);
    else izinList.push(label);
  }

  const startWIB = `${targetDate}T00:00:00+07:00`;
  const endWIB = `${targetDate}T23:59:59.999+07:00`;

  const { data: logs } = await supabase
    .from(PRESENSI_TABLE)
    .select("id_user, status_kehadiran, keterangan")
    .gte("created_at", startWIB)
    .lte("created_at", endWIB);

  for (const log of logs || []) {
    const uid = String(log.id_user || "").trim().toUpperCase();
    const guru = guruMap.get(uid);
    if (!guru) continue;

    const st = classifyStatus(`${log.status_kehadiran || ""} ${log.keterangan || ""}`);
    if (st !== "DINAS") continue;

    const dedup = `DINAS:${uid}:`;
    if (!seenKey.has(dedup)) {
      seenKey.add(dedup);
      dinasList.push(escapeHtml(guru.nama));
    }
  }

  return (
    `👨‍🏫 <b>Rekap Sakit, Izin & Dinas Guru</b> (${targetDate})\n\n` +
    `🤒 <b>Sakit (${sakitList.length}):</b> ${sakitList.length ? sakitList.join(", ") : "-"}\n` +
    `📩 <b>Izin (${izinList.length}):</b> ${izinList.length ? izinList.join(", ") : "-"}\n` +
    `🧳 <b>Dinas (${dinasList.length}):</b> ${dinasList.length ? dinasList.join(", ") : "-"}\n\n` +
    `<i>Cek tanggal lain: <code>/rekapguru YYYY-MM-DD</code></i>`
  );
}

async function buildRekapHariIniMessage(): Promise<string> {
  const today = getTodayWIB();

  const { data: users, error: uErr } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, peran");

  if (uErr) return `❌ Gagal mengambil data user: ${escapeHtml(uErr.message)}`;

  const { statusMap, error: pErr } = await fetchStatusMapByDate(today);
  if (pErr) return `❌ Gagal mengambil data presensi: ${escapeHtml(pErr)}`;

  let total = 0,
    hadir = 0,
    izin = 0,
    sakit = 0;

  const kelasStats = new Map<
    string,
    { total: number; hadir: number; izin: number; sakit: number }
  >();

  for (const u of users || []) {
    if (isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)) continue;

    total++;
    const idUser = String(u.id_user || "").trim().toUpperCase();
    const namaKelas =
      String(u.kelas_jabatan || "Tanpa Kelas").trim() || "Tanpa Kelas";

    const entry = kelasStats.get(namaKelas) || {
      total: 0,
      hadir: 0,
      izin: 0,
      sakit: 0,
    };
    entry.total++;

    const st = statusMap.get(idUser);
    if (st === "HADIR") {
      hadir++;
      entry.hadir++;
    } else if (st === "IZIN") {
      izin++;
      entry.izin++;
    } else if (st === "SAKIT") {
      sakit++;
      entry.sakit++;
    }

    kelasStats.set(namaKelas, entry);
  }

  const belum = total - hadir - izin - sakit;
  const sortedKelas = [...kelasStats.entries()].sort((a, b) =>
    a[0].localeCompare(b[0], "id", { numeric: true })
  );

  const rincianKelas =
    sortedKelas.length > 0
      ? sortedKelas
          .map(([kelas, st]) => {
            const sisa = st.total - st.hadir - st.izin - st.sakit;
            const infoIS =
              st.izin + st.sakit > 0 ? ` | I:${st.izin} S:${st.sakit}` : "";
            return sisa === 0
              ? `• <b>${escapeHtml(kelas)}:</b> ${st.hadir}/${st.total} H${infoIS} ✅`
              : `• <b>${escapeHtml(kelas)}:</b> ${st.hadir}/${st.total} H${infoIS} (<b>${sisa} belum</b>)`;
          })
          .join("\n")
      : "• <i>Tidak ada data kelas</i>";

  return (
    `🗓️ <b>Rekap Presensi Hari Ini</b>\n` +
    `Tanggal: <b>${today}</b> (WIB)\n\n` +
    `👨‍🎓 <b>Ringkasan Siswa (${total} total)</b>\n` +
    `• 🟢 Hadir (scan): <b>${hadir}</b> (${formatPct(hadir, total)})\n` +
    `• 🟡 Izin: <b>${izin}</b> | Sakit: <b>${sakit}</b>\n` +
    `• 🔴 Belum ada ket. (Alpa/belum scan): <b>${belum}</b>\n\n` +
    `🏫 <b>Rincian per Kelas:</b>\n` +
    `${rincianKelas}\n\n` +
    `<i>Ketik <code>/rekap 7A</code> untuk nama per kelas, atau <code>/rekapis ${today}</code> untuk daftar izin/sakit per kelas.</i>`
  );
}

async function buildRekapIzinSakitPerKelasMessage(
  tanggalInput?: string
): Promise<string> {
  const targetDate =
    tanggalInput && isValidDateString(tanggalInput)
      ? tanggalInput
      : getTodayWIB();

  const { data: users, error: uErr } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, peran")
    .order("nama", { ascending: true });

  if (uErr) return `❌ Gagal mengambil data siswa: ${escapeHtml(uErr.message)}`;

  const { statusMap, error: pErr } = await fetchStatusMapByDate(targetDate);
  if (pErr) return `❌ Gagal mengambil data presensi: ${escapeHtml(pErr)}`;

  const kelasMap = new Map<string, { sakit: string[]; izin: string[] }>();

  for (const u of users || []) {
    if (isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)) continue;

    const idUser = String(u.id_user || "").trim().toUpperCase();
    const nama = escapeHtml(String(u.nama || "-").trim());
    const kelas =
      String(u.kelas_jabatan || "Tanpa Kelas").trim() || "Tanpa Kelas";

    if (!kelasMap.has(kelas)) kelasMap.set(kelas, { sakit: [], izin: [] });

    const st = statusMap.get(idUser);
    if (st === "SAKIT") kelasMap.get(kelas)!.sakit.push(nama);
    else if (st === "IZIN") kelasMap.get(kelas)!.izin.push(nama);
  }

  const sortedKelas = [...kelasMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0], "id", { numeric: true })
  );

  let totalSakit = 0,
    totalIzin = 0;

  const blocks = sortedKelas.map(([kelas, data]) => {
    totalSakit += data.sakit.length;
    totalIzin += data.izin.length;
    return [
      `<b>Kelas ${escapeHtml(kelas)}</b>`,
      `🤒 Sakit jumlah : ${data.sakit.length}   ${data.sakit.length ? data.sakit.join(", ") : "-"}`,
      `📩 Izin jumlah : ${data.izin.length}   ${data.izin.length ? data.izin.join(", ") : "-"}`,
    ].join("\n");
  });

  return (
    `📋 <b>Rekap Izin & Sakit per Kelas</b> (${targetDate})\n` +
    `Total Sakit: <b>${totalSakit}</b> | Total Izin: <b>${totalIzin}</b>\n\n` +
    blocks.join("\n\n") +
    `\n\n<i>Cek tanggal lain: <code>/rekapis YYYY-MM-DD</code></i>`
  );
}

async function buildRekapKelasMessage(kelasKeyword: string): Promise<string> {
  const today = getTodayWIB();

  const { data: users, error: uErr } = await supabase
    .from(USERS_TABLE)
    .select("id_user, nama, kelas_jabatan, peran")
    .ilike("kelas_jabatan", `%${kelasKeyword}%`)
    .order("nama", { ascending: true });

  if (uErr) return `❌ Gagal mengambil data siswa: ${escapeHtml(uErr.message)}`;

  const siswaDiKelas = (users || []).filter(
    (u) => !isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
  );
  if (siswaDiKelas.length === 0) {
    return `⚠️ Tidak ditemukan data siswa untuk kelas yang mengandung "<b>${escapeHtml(kelasKeyword)}</b>".`;
  }

  const { statusMap, error: pErr } = await fetchStatusMapByDate(today);
  if (pErr) return `❌ Gagal mengambil data presensi: ${escapeHtml(pErr)}`;

  let hadirCount = 0;
  const izinList: typeof siswaDiKelas = [];
  const sakitList: typeof siswaDiKelas = [];
  const belumList: typeof siswaDiKelas = [];

  for (const u of siswaDiKelas) {
    const st = statusMap.get(String(u.id_user || "").trim().toUpperCase());
    if (st === "HADIR") hadirCount++;
    else if (st === "IZIN") izinList.push(u);
    else if (st === "SAKIT") sakitList.push(u);
    else belumList.push(u);
  }

  const lines: string[] = [
    `📋 <b>Rekap Kelas ${escapeHtml(kelasKeyword.toUpperCase())}</b> (${today})`,
    `🟢 Hadir: <b>${hadirCount}</b> / ${siswaDiKelas.length}`,
    ``,
    `🤒 <b>Sakit (${sakitList.length}):</b> ${sakitList.length ? sakitList.map((u) => escapeHtml(String(u.nama || "-"))).join(", ") : "-"}`,
    `📩 <b>Izin (${izinList.length}):</b> ${izinList.length ? izinList.map((u) => escapeHtml(String(u.nama || "-"))).join(", ") : "-"}`,
  ];

  if (belumList.length > 0) {
    lines.push(
      `🔴 <b>Belum ada ket. (${belumList.length}):</b> ${belumList.map((u) => escapeHtml(String(u.nama || "-"))).join(", ")}`
    );
  } else {
    lines.push(`✅ <b>Semua siswa sudah terdata!</b>`);
  }

  return lines.join("\n");
}

async function recordLeaveRequest(
  status: LeaveJenis,
  rawTargetId: string,
  keterangan: string,
  sourceLabel: "operator" | "guru" | "ortu" = "operator",
  actorId?: string
): Promise<{
  reply: string;
  notifyTargets: string[];
  notifyText?: string;
  useQueueBoard?: boolean;
  leaveInfo?: LeaveNotifInfo;
  leaveId?: number;
}> {
  const today = getTodayWIB();

  const user = await findUserByIdCI(rawTargetId);
  if (!user) {
    return {
      reply: `⚠️ User dengan ID <code>${escapeHtml(rawTargetId)}</code> tidak ditemukan.`,
      notifyTargets: [],
    };
  }

  const targetId = String(user.id_user);
  const isGuru = isGuruOrTendik(user.peran, user.id_user, user.kelas_jabatan);

  const labelStatus = `${getLeaveIcon(status)} ${
    status === "SAKIT" ? "Sakit" : status === "DINAS" ? "Dinas Luar" : "Izin"
  }`;
  const catatan =
    keterangan ||
    (status === "SAKIT" ? "Sakit" : status === "DINAS" ? "Dinas luar" : "Izin");

  if (sourceLabel === "ortu" || sourceLabel === "guru") {
    const { data: leaveRow, error: leaveErr } = await supabase
      .from("izin_sakit")
      .insert({
        id_user: targetId,
        peran: isGuru ? "GURU" : "SISWA",
        jenis: status,
        tanggal: today,
        alasan: catatan,
        sumber_izin: sourceLabel === "guru" ? "telegram_user" : "telegram_user",
        status: "PENDING",
      })
      .select("id")
      .single();

    if (leaveErr || !leaveRow) {
      return {
        reply: `❌ Gagal menyimpan pengajuan: ${escapeHtml(leaveErr?.message || "unknown")}`,
        notifyTargets: [],
      };
    }

    const leaveId = Number(leaveRow.id);

    runInBackground(
      sendWebPushToUser(
        targetId,
        `⏳ Pengajuan ${status === "SAKIT" ? "Sakit" : status === "DINAS" ? "Dinas Luar" : "Izin"} Terkirim`,
        `Pengajuan untuk ${user.nama} (${user.kelas_jabatan || "-"}) tanggal ${today} menunggu persetujuan admin. Alasan: ${catatan}`
      )
    );

    return {
      reply:
        `⏳ <b>Pengajuan ${labelStatus} Terkirim</b>\n` +
        `• <b>Nama:</b> ${escapeHtml(String(user.nama))} (${escapeHtml(String(user.kelas_jabatan || "-"))})\n` +
        `• <b>Tanggal:</b> ${today}\n` +
        `• <b>Alasan:</b> ${escapeHtml(catatan)}\n\n` +
        `<i>Masuk antrian operator sekolah (ketik /antrian jika operator ingin mereview).</i>`,
      notifyTargets: [],
      useQueueBoard: true,
      leaveInfo: {
        leaveId,
        nama: String(user.nama || targetId),
        kelasJabatan: String(user.kelas_jabatan || "-"),
        jenis: status,
        tanggal: today,
        alasan: catatan,
        isGuru,
      },
    };
  }

  const approverName = actorId
    ? await resolveApproverName(actorId)
    : "TG_OPERATOR";

  const { data: existingLeaveRows, error: eErr } = await supabase
    .from("izin_sakit")
    .select("id")
    .eq("id_user", targetId)
    .eq("tanggal", today)
    .limit(1);

  if (eErr) {
    return {
      reply: `❌ Gagal mengecek data izin_sakit: ${escapeHtml(eErr.message)}`,
      notifyTargets: [],
    };
  }

  const existingLeave =
    existingLeaveRows && existingLeaveRows.length > 0 ? existingLeaveRows[0] : null;

  let leaveId = 0;

  if (existingLeave) {
    leaveId = Number(existingLeave.id);
    const { error: updErr } = await supabase
      .from("izin_sakit")
      .update({
        jenis: status,
        alasan: catatan,
        status: "APPROVED",
        catatan_admin: `Dicatat langsung oleh ${approverName}`,
        approved_by: approverName,
        approved_at: new Date().toISOString(),
      })
      .eq("id", leaveId);

    if (updErr) {
      return {
        reply: `❌ Gagal memperbarui status: ${escapeHtml(updErr.message)}`,
        notifyTargets: [],
      };
    }
  } else {
    const { data: insRow, error: insErr } = await supabase
      .from("izin_sakit")
      .insert({
        id_user: targetId,
        peran: isGuru ? "GURU" : "SISWA",
        jenis: status,
        tanggal: today,
        alasan: catatan,
        sumber_izin: "admin_manual",
        status: "APPROVED",
        catatan_admin: `Dicatat langsung oleh ${approverName}`,
        approved_by: approverName,
        approved_at: new Date().toISOString(),
      })
      .select("id")
      .single();

    if (insErr || !insRow) {
      return {
        reply: `❌ Gagal menyimpan data: ${escapeHtml(insErr?.message || "unknown")}`,
        notifyTargets: [],
      };
    }
    leaveId = Number(insRow.id);
  }

  runInBackground(
    triggerLeaveApprovedNotif({
      leaveId,
      idUser: targetId,
      nama: String(user.nama || targetId),
      kelasJabatan: String(user.kelas_jabatan || "-"),
      isGuru,
      jenis: status,
      tanggalMulai: today,
      alasan: catatan,
      approverName,
    })
  );

  const targets = [
    String(user.telegram_chat_id || "").trim(),
    String(user.telegram_chat_id_2 || "").trim(),
  ].filter(Boolean);

  const labelJenis = status === "DINAS" ? "DINAS LUAR" : status;
  const labelJudul =
    status === "SAKIT"
      ? "🤒 PERSETUJUAN SAKIT"
      : status === "DINAS"
      ? "🧳 PERSETUJUAN DINAS LUAR"
      : "📩 PERSETUJUAN IZIN";

  const penutupNotif =
    status === "SAKIT"
      ? isGuru
        ? "Semoga Bapak/Ibu lekas sembuh dan dapat kembali bertugas dengan sehat. Terima kasih."
        : "Semoga Ananda lekas sembuh dan dapat kembali belajar dengan sehat. Terima kasih."
      : status === "DINAS"
      ? "Selamat bertugas dan semoga diberi kelancaran. Terima kasih."
      : isGuru
      ? "Semoga urusan Bapak/Ibu dilancarkan dan dimudahkan. Terima kasih."
      : "Semoga urusan Ananda/keluarga dilancarkan dan dimudahkan. Terima kasih.";

  const notifyText =
    `<b>${labelJudul}</b>\n\n` +
    `${escapeHtml(String(user.nama))} (${escapeHtml(String(user.kelas_jabatan || "-"))}), pengajuan <b>${labelJenis}</b> pada ${today} dengan keterangan ${escapeHtml(catatan)} telah <b>DISETUJUI</b>. ${penutupNotif}`;

  const actionLabel = existingLeave ? "diperbarui" : "dicatat";
  const reply =
    `✅ <b>Berhasil ${actionLabel} (${labelStatus})</b>\n` +
    `• <b>Nama:</b> ${escapeHtml(String(user.nama))} (${escapeHtml(String(user.kelas_jabatan || "-"))})\n` +
    `• <b>ID:</b> <code>${escapeHtml(String(user.id_user))}</code>\n` +
    `• <b>Tanggal:</b> ${today}\n` +
    `• <b>Keterangan:</b> ${escapeHtml(catatan)}`;

  return { reply, notifyTargets: [...new Set(targets)], notifyText, leaveId };
}

async function sendTelegramReply(
  chatId: number | string,
  text: string,
  replyMarkup?: Record<string, unknown>
): Promise<number | null> {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return null;
  try {
    const bodyPayload: Record<string, unknown> = {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
    };
    if (replyMarkup) bodyPayload.reply_markup = replyMarkup;

    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
      }
    );
    const json = await res.json();
    if (!res.ok || json?.ok !== true) {
      console.error("TG_REPLY_ERR:", chatId, JSON.stringify(json));
      return null;
    }
    return json?.result?.message_id ? Number(json.result.message_id) : null;
  } catch (err) {
    console.error("TG_REPLY_FETCH_ERR:", chatId, err);
    return null;
  }
}

async function editTelegramMessageText(
  chatId: number | string,
  messageId: number,
  text: string
) {
  await editTelegramMessageWithMarkup(chatId, messageId, text, {
    inline_keyboard: [],
  });
}

async function sendTelegramLongMessage(
  chatId: number | string,
  text: string,
  maxLen = 3800,
  lastChunkMarkup?: Record<string, unknown>
) {
  if (text.length <= maxLen) {
    await sendTelegramReply(chatId, text, lastChunkMarkup);
    return;
  }

  const parts = text.split("\n\n");
  let chunk = "";
  const chunks: string[] = [];

  for (const part of parts) {
    const candidate = chunk ? `${chunk}\n\n${part}` : part;
    if (candidate.length > maxLen) {
      if (chunk) chunks.push(chunk);
      chunk = part;
    } else {
      chunk = candidate;
    }
  }
  if (chunk) chunks.push(chunk);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await sendTelegramReply(chatId, chunks[i], isLast ? lastChunkMarkup : undefined);
  }
}

async function answerCallbackQuery(callbackQueryId: string, text?: string) {
  if (!TELEGRAM_BOT_TOKEN || !callbackQueryId) return;
  try {
    await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/answerCallbackQuery`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callback_query_id: callbackQueryId,
          ...(text ? { text } : {}),
        }),
      }
    );
  } catch (_) {}
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  // Endpoint GET untuk Rekap Kehadiran di halaman Ortu / Guru
  if (req.method === "GET") {
    const url = new URL(req.url);
    const action = url.searchParams.get("action") || "";
    if (action === "rekap_kehadiran") {
      const idUser = (url.searchParams.get("id_user") || "").trim();
      const modeRaw = (url.searchParams.get("mode") || "month").trim();
      const value = (url.searchParams.get("value") || "").trim() || undefined;
      const valueEnd = (url.searchParams.get("value_end") || "").trim() || undefined;
      const mode = (
        modeRaw === "day" || modeRaw === "range" || modeRaw === "total"
          ? modeRaw
          : "month"
      ) as "day" | "month" | "range" | "total";

      if (!idUser) {
        return new Response(
          JSON.stringify({ ok: false, error: "Parameter id_user wajib diisi." }),
          {
            status: 400,
            headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
          }
        );
      }

      const user = await findUserByIdCI(idUser, "id_user, nama, kelas_jabatan, peran");
      if (!user) {
        return new Response(
          JSON.stringify({ ok: false, error: "User tidak ditemukan." }),
          {
            status: 404,
            headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
          }
        );
      }

      const stats = await computePersonalKehadiran({
        user,
        mode,
        value,
        valueEnd,
      });

      return new Response(JSON.stringify(stats), {
        status: stats.ok ? 200 : 500,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    return new Response("OK", { status: 200, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return new Response("OK", { status: 200 });
  }

  // Jalur khusus: Notifikasi Absen Manual (Telegram + Web Push) dari Web Admin / Piket
  const reqUrl = new URL(req.url);
  if (reqUrl.searchParams.get("action") === "manual_izin_notif") {
    try {
      const { id_user, nama, kelas_jabatan, status, tanggal, keterangan } = await req.json();
      const cleanId = String(id_user || "").trim();
      if (!cleanId) {
        return new Response(JSON.stringify({ ok: false, message: "id_user wajib diisi" }), {
          status: 400,
          headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
        });
      }

      const { data: user } = await supabase
        .from(USERS_TABLE)
        .select("peran, kelas_jabatan, telegram_chat_id, telegram_chat_id_2")
        .eq("id_user", cleanId)
        .maybeSingle();

      const jabatan = String(user?.kelas_jabatan || kelas_jabatan || "-").trim();
      const isGuru = isGuruOrTendik(user?.peran, cleanId, jabatan);

      // 1. Target Telegram: Guru / Orang Tua + CC Kepsek jika Guru
      const targets = [
        String(user?.telegram_chat_id || "").trim(),
        String(user?.telegram_chat_id_2 || "").trim(),
      ].filter(Boolean);

      if (isGuru && KEPSEK_TELEGRAM_CHAT_ID) {
        targets.push(KEPSEK_TELEGRAM_CHAT_ID);
      }

      const uniqueTargets = [...new Set(targets)];
      const jenis = normalizeLeaveJenis(status);
      const icon = getLeaveIcon(jenis);
      const labelJenis =
        jenis === "DINAS"
          ? "DINAS LUAR"
          : jenis === "DISPEN"
          ? "DISPENSASI"
          : jenis;

      const labelJudul =
        jenis === "SAKIT"
          ? `${icon} PERSETUJUAN SAKIT`
          : jenis === "DINAS"
          ? `${icon} PERSETUJUAN DINAS LUAR`
          : jenis === "DISPEN"
          ? `${icon} PERSETUJUAN DISPENSASI`
          : `${icon} PERSETUJUAN IZIN`;

      const penutupNotif =
        jenis === "SAKIT"
          ? isGuru
            ? "Semoga Bapak/Ibu lekas sembuh dan dapat kembali bertugas dengan sehat. Terima kasih."
            : "Semoga Ananda lekas sembuh dan dapat kembali belajar dengan sehat. Terima kasih."
          : jenis === "DINAS"
          ? "Selamat bertugas dan semoga diberi kelancaran. Terima kasih."
          : jenis === "DISPEN"
          ? "Selamat bertugas/berlomba dan semoga diberi kelancaran. Terima kasih."
          : isGuru
          ? "Semoga urusan Bapak/Ibu dilancarkan dan dimudahkan. Terima kasih."
          : "Semoga urusan Ananda/keluarga dilancarkan dan dimudahkan. Terima kasih.";

      const namaText = String(nama || cleanId).trim();
      const tglText = String(tanggal || "-").trim();
      const ketText = String(keterangan || "-").trim();

      // Format pesan Telegram (identik dengan processLeaveDecision & recordLeaveRequest)
      const tgText =
        `<b>${labelJudul}</b>\n\n` +
        `${escapeHtml(namaText)} (${escapeHtml(jabatan)}), pengajuan <b>${labelJenis}</b> pada ${escapeHtml(tglText)} dengan keterangan ${escapeHtml(ketText)} telah <b>DISETUJUI</b>. ${penutupNotif}`;

      // Format pesan Web Push (identik)
      const pushTitle = labelJudul;
      const pushBody = `${namaText} (${jabatan}), pengajuan ${labelJenis} pada ${tglText} dengan keterangan ${ketText} telah DISETUJUI. ${penutupNotif}`;

      let sentTg = 0;
      const tasks: Promise<unknown>[] = [];

      // 2. Kirim Telegram (jika token & chat_id tersedia)
      if (TELEGRAM_BOT_TOKEN && uniqueTargets.length > 0) {
        for (const chatId of uniqueTargets) {
          tasks.push(
            (async () => {
              const msgId = await sendTelegramReply(chatId, tgText);
              if (msgId) sentTg++;
            })()
          );
        }
      }

      // 3. Kirim Web Push ke HP Guru atau Orang Tua (via fungsi yang sudah ada)
      if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
        tasks.push(sendWebPushToUser(cleanId, pushTitle, pushBody));
      }

      await Promise.allSettled(tasks);

      return new Response(
        JSON.stringify({
          ok: true,
          sentTg,
          pushTriggered: Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY),
          isGuru,
          targetsCount: uniqueTargets.length,
        }),
        { headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
      );
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err) }), {
        status: 500,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }
  }

  if (TELEGRAM_WEBHOOK_SECRET) {
    const secretHeader = req.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (secretHeader !== TELEGRAM_WEBHOOK_SECRET) {
      console.warn("TG_WEBHOOK_UNAUTHORIZED");
      return new Response("Unauthorized", { status: 401 });
    }
  }

  try {
    const update = await req.json();
    console.log("TG_UPDATE:", JSON.stringify(update));

    if (update?.callback_query) {
      const cb = update.callback_query;
      const cbChatId = String(cb.message?.chat?.id || "").trim();
      const cbMessageId = Number(cb.message?.message_id || 0);
      const cbSenderId = String(cb.from?.id || cbChatId).trim();
      const isCbAdmin =
        ADMIN_CHAT_IDS.has(cbSenderId) || ADMIN_CHAT_IDS.has(cbChatId);
      const cbData = String(cb.data || "").trim();

      if (
        cbData.startsWith("q_ok:") ||
        cbData.startsWith("q_no:") ||
        cbData.startsWith("web_ok:") ||
        cbData.startsWith("web_no:")
      ) {
        const isApproveClick =
          cbData.startsWith("q_ok:") || cbData.startsWith("web_ok:");
        await answerCallbackQuery(
          cb.id,
          isApproveClick ? "⏳ Sedang menyetujui..." : "⏳ Sedang menolak..."
        );
      } else if (
        cbData === "bcast_send" ||
        cbData.startsWith("bcast_send:") ||
        cbData.startsWith("bcast_retry:")
      ) {
        await answerCallbackQuery(cb.id, "⏳ Sedang mengirim...");
      } else {
        await answerCallbackQuery(cb.id);
      }

      if (cbData.startsWith("ortu_absen:")) {
        const [, statusRaw, childId, ...alasanParts] = cbData.split(":");
        const jenis = normalizeLeaveJenis(statusRaw);
        const linkedUsers = await getLinkedUsersByChatId(cbChatId);
        const isGuruSender = hasGuruAccount(linkedUsers);

        if (jenis === "DINAS" && !isGuruSender) {
          await sendTelegramReply(
            cbChatId,
            "⛔ Pengajuan <b>DINAS</b> khusus untuk <b>Guru / Tendik</b>. Orang tua hanya dapat mengajukan <b>IZIN</b> atau <b>SAKIT</b>."
          );
          return new Response("OK", { status: 200 });
        }

        if (jenis !== "DINAS") {
          const windowCheck = isWithinIzinWindowWIB();
          if (!windowCheck.allowed) {
            await sendTelegramReply(
              cbChatId,
              buildIzinWindowClosedMessage(windowCheck)
            );
            return new Response("OK", { status: 200 });
          }
        }

        const alasan =
          alasanParts.join(":").trim() ||
          (jenis === "SAKIT"
            ? "Sakit"
            : jenis === "DINAS"
            ? "Dinas luar"
            : "Izin");

        const res = await recordLeaveRequest(
          jenis,
          childId,
          alasan,
          isGuruSender ? "guru" : "ortu"
        );

        await sendTelegramReply(cbChatId, res.reply);
        if (res.useQueueBoard && res.leaveInfo) {
          runInBackground(
            notifyAdminsNewLeave({
              ...res.leaveInfo,
              excludeChatId: cbChatId,
            })
          );
        }
        return new Response("OK", { status: 200 });
      }

      if (cbData.startsWith("khd:")) {
        const [, modeRaw, targetIdUser, valueRaw, valueEndRaw] = cbData.split(":");
        const mode = (
          modeRaw === "month" || modeRaw === "range" || modeRaw === "total"
            ? modeRaw
            : "day"
        ) as "day" | "month" | "range" | "total";
        const linkedUsers = await getLinkedUsersByChatId(cbChatId);
        const chosen = linkedUsers.find(
          (u) => u.id_user.toUpperCase() === targetIdUser.toUpperCase()
        );
        if (!chosen && !isCbAdmin) {
          await sendTelegramReply(
            cbChatId,
            "⛔ Akun ini tidak terhubung dengan ID tersebut."
          );
          return new Response("OK", { status: 200 });
        }

        const targetUser =
          chosen || (await findUserByIdCI(targetIdUser, "id_user, nama, kelas_jabatan, peran"));
        if (!targetUser) {
          await sendTelegramReply(cbChatId, "⚠️ Data user tidak ditemukan.");
          return new Response("OK", { status: 200 });
        }

        const resMsg = await buildPersonalKehadiranMessage({
          user: targetUser,
          mode,
          value: valueRaw === "all" ? undefined : valueRaw,
          valueEnd: valueEndRaw || undefined,
        });
        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            resMsg.text,
            resMsg.replyMarkup
          );
        } else {
          await sendTelegramReply(cbChatId, resMsg.text, resMsg.replyMarkup);
        }
        return new Response("OK", { status: 200 });
      }

      if (!isCbAdmin) {
        await sendTelegramReply(
          cbChatId,
          "⛔ Tombol ini khusus untuk operator sekolah."
        );
        return new Response("OK", { status: 200 });
      }

      if (cbData === "bcast_cancel" || cbData.startsWith("bcast_cancel:")) {
        if (cbData.startsWith("bcast_cancel:")) {
          const batchId = cbData.slice("bcast_cancel:".length).trim();
          await deleteRetryBatch(batchId);
        }
        if (cbMessageId) {
          await editTelegramMessageText(
            cbChatId,
            cbMessageId,
            "❌ Pengiriman pengumuman / tes notifikasi dibatalkan."
          );
        }
        return new Response("OK", { status: 200 });
      }

      if (cbData.startsWith("bcast_send:")) {
        const batchId = cbData.slice("bcast_send:".length).trim();
        const batch = await loadRetryBatch(batchId);

        if (!batch) {
          const expiredMsg =
            "⚠️ Data konfirmasi broadcast sudah kedaluwarsa. Silakan ulangi perintah <code>/notif</code>.";
          if (cbMessageId) {
            await editTelegramMessageText(cbChatId, cbMessageId, expiredMsg);
          } else {
            await sendTelegramReply(cbChatId, expiredMsg);
          }
          return new Response("OK", { status: 200 });
        }

        const targetIds = (batch.tg_chat_ids || [])
          .filter((v) => String(v).startsWith("ID:"))
          .map((v) => String(v).slice(3).trim().toUpperCase())
          .filter(Boolean);

        const customText =
          batch.message ||
          "Ini adalah pesan pengumuman / uji coba notifikasi presensi SMP Pembangunan.";

        if (cbMessageId) {
          await editTelegramMessageText(
            cbChatId,
            cbMessageId,
            targetIds.length > 0
              ? `⏳ Sedang mengirim tes notif ke ${targetIds.length} ID tertentu...`
              : "⏳ Sedang mengirim pengumuman ke semua pengguna Telegram & Web Push..."
          );
        }

        const result = await sendBroadcastTestNotif(
          customText,
          targetIds.length > 0 ? targetIds : undefined
        );
        await deleteRetryBatch(batchId);

        const targetInfo =
          targetIds.length > 0
            ? `<b>Target ID:</b> <code>${targetIds.join(", ")}</code>\n`
            : "";
        const zeroWarning =
          result.tgOk + result.pushOk === 0
            ? `\n⚠️ <i>Tidak ada notifikasi yang berhasil terkirim. Pastikan ID target sudah memiliki Chat ID Telegram atau Web Push aktif.</i>`
            : "";

        const laporan =
          `✅ <b>Pengumuman / Tes Notifikasi Selesai</b>\n\n` +
          targetInfo +
          `• <b>Telegram:</b> ${result.tgOk} berhasil, ${result.tgFail} gagal\n` +
          `• <b>Web Push:</b> ${result.pushOk} berhasil, ${result.pushFail} gagal\n` +
          `• <b>Push expired dibersihkan:</b> ${result.pushCleaned}` +
          zeroWarning +
          `\n\n<i>Pesan terkirim:</i>\n${escapeHtml(customText)}`;

        const retryMarkup = buildBroadcastResultMarkup(result);

        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            laporan,
            retryMarkup
          );
        } else {
          await sendTelegramReply(cbChatId, laporan, retryMarkup);
        }

        const failSection = formatBroadcastFailuresSection(
          result.tgFailedItems,
          result.pushFailedItems
        );
        if (failSection) {
          await sendTelegramLongMessage(cbChatId, failSection);
        }
        return new Response("OK", { status: 200 });
      }

      if (cbData.startsWith("bcast_retry:")) {
        const batchId = cbData.slice("bcast_retry:".length).trim();

        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            "⏳ Sedang mengirim ulang ke target yang gagal...",
            { inline_keyboard: [] }
          );
        }

        const retryRes = await retryBroadcastFailedBatch(batchId);
        if (!retryRes.found || !retryRes.result) {
          const msg =
            "⚠️ Data batch pengiriman ulang tidak ditemukan atau sudah kedaluwarsa.";
          if (cbMessageId) {
            await editTelegramMessageText(cbChatId, cbMessageId, msg);
          } else {
            await sendTelegramReply(cbChatId, msg);
          }
          return new Response("OK", { status: 200 });
        }

        const r = retryRes.result;
        const attemptNo = (retryRes.prevRetryCount || 0) + 1;
        const laporan =
          `🔁 <b>Kirim Ulang Target Gagal Selesai (Percobaan #${attemptNo})</b>\n\n` +
          `• <b>Telegram:</b> ${r.tgOk} berhasil, ${r.tgFail} gagal\n` +
          `• <b>Web Push:</b> ${r.pushOk} berhasil, ${r.pushFail} gagal\n` +
          `• <b>Push expired dibersihkan:</b> ${r.pushCleaned}`;

        const nextMarkup = buildBroadcastResultMarkup(r);
        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            laporan,
            nextMarkup
          );
        } else {
          await sendTelegramReply(cbChatId, laporan, nextMarkup);
        }

        const failSection = formatBroadcastFailuresSection(
          r.tgFailedItems,
          r.pushFailedItems
        );
        if (failSection) {
          await sendTelegramLongMessage(cbChatId, failSection);
        }
        return new Response("OK", { status: 200 });
      }

      if (cbData.startsWith("q_list:")) {
        const offset = Number(cbData.split(":")[1] || 0);
        const [queue, historyToday] = await Promise.all([
          fetchPendingQueue(),
          fetchTodayDecisionHistory(),
        ]);
        const payload = buildQueueListPayload(
          queue,
          Number.isFinite(offset) ? offset : 0,
          historyToday
        );
        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            payload.text,
            payload.replyMarkup
          );
          await saveQueueMessageId(cbChatId, cbMessageId);
        } else {
          await sendAndTrackQueueMessage(cbChatId, payload.text, payload.replyMarkup);
        }
        return new Response("OK", { status: 200 });
      }

      if (cbData.startsWith("q_review:")) {
        const leaveId = Number(cbData.split(":")[1] || 0);
        const queue = await fetchPendingQueue();
        const payload = buildSingleReviewPayload(queue, leaveId);
        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            payload.text,
            payload.replyMarkup
          );
          await saveQueueMessageId(cbChatId, cbMessageId);
        } else {
          await sendAndTrackQueueMessage(cbChatId, payload.text, payload.replyMarkup);
        }
        return new Response("OK", { status: 200 });
      }

      if (cbData.startsWith("q_no_menu:")) {
        const [, leaveIdStr, logIdStr, jenisStr] = cbData.split(":");
        const leaveId = Number(leaveIdStr || 0);
        const logRef = Number(logIdStr || 0);
        const targetStatus = normalizeLeaveJenis(jenisStr);

        const queue = await fetchPendingQueue();
        const found = queue.find((q) => q.id === leaveId);
        const nomorUrut = getQueueDisplayNumber(queue, leaveId);
        const menuPayload = buildRejectReasonMenuPayload(
          leaveId,
          logRef,
          targetStatus,
          found?.nama,
          nomorUrut
        );

        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            menuPayload.text,
            menuPayload.replyMarkup
          );
          await saveQueueMessageId(cbChatId, cbMessageId);
        } else {
          await sendAndTrackQueueMessage(
            cbChatId,
            menuPayload.text,
            menuPayload.replyMarkup
          );
        }
        return new Response("OK", { status: 200 });
      }

      if (cbData.startsWith("q_ok:") || cbData.startsWith("q_no:")) {
        const isApprove = cbData.startsWith("q_ok:");
        const [, leaveIdStr, logIdStr, jenisStr, reasonKey] = cbData.split(":");
        const leaveId = Number(leaveIdStr || 0);
        const logIdHint = Number(logIdStr || 0);
        const targetStatus = normalizeLeaveJenis(jenisStr);
        const catatanAdmin =
          !isApprove && reasonKey && REJECT_REASONS[reasonKey]
            ? REJECT_REASONS[reasonKey].text
            : undefined;

        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            isApprove
              ? `⏳ <b>Sedang memproses persetujuan...</b>`
              : `⏳ <b>Sedang memproses penolakan...</b>`,
            { inline_keyboard: [] }
          );
        }

        const result = await processLeaveDecision({
          isApprove,
          leaveId,
          logIdHint,
          targetStatus,
          actorId: cbSenderId,
          catatanAdmin,
        });

        const [queue, historyToday] = await Promise.all([
          fetchPendingQueue(),
          fetchTodayDecisionHistory(),
        ]);
        const nextPayload =
          queue.length > 0 && result.nextLeaveId
            ? buildSingleReviewPayload(queue, result.nextLeaveId)
            : buildQueueListPayload(queue, 0, historyToday);

        if (cbMessageId) {
          await deleteTelegramMessage(cbChatId, cbMessageId);
        }
        const combinedText = `${result.summary}\n\n${nextPayload.text}`;
        await sendAndTrackQueueMessage(
          cbChatId,
          combinedText,
          nextPayload.replyMarkup
        );

        runInBackground(upsertAdminQueueBoard(cbChatId));
        return new Response("OK", { status: 200 });
      }

      if (cbData.startsWith("web_ok:") || cbData.startsWith("web_no:")) {
        const isApprove = cbData.startsWith("web_ok:");
        const parts = cbData.split(":");
        const logId = parts[1];
        const targetStatus = normalizeLeaveJenis(parts[2]);

        if (cbMessageId) {
          await editTelegramMessageWithMarkup(
            cbChatId,
            cbMessageId,
            isApprove
              ? `⏳ <b>Sedang memproses persetujuan...</b>`
              : `⏳ <b>Sedang memproses penolakan...</b>`,
            { inline_keyboard: [] }
          );
        }

        const { data: logRow } = await supabase
          .from(PRESENSI_TABLE)
          .select("id, id_user, mode, approval_status, keterangan, source_leave_id")
          .eq("id", logId)
          .maybeSingle();

        if (!logRow) {
          const msg = "⚠️ Data pengajuan tidak ditemukan atau sudah dihapus.";
          if (cbMessageId) await editTelegramMessageText(cbChatId, cbMessageId, msg);
          else await sendTelegramReply(cbChatId, msg);
          return new Response("OK", { status: 200 });
        }

        const leaveId = Number(logRow.source_leave_id);
        if (!logRow.source_leave_id || !Number.isFinite(leaveId) || leaveId <= 0) {
          const msg =
            "⚠️ Pengajuan ini tidak memiliki <code>source_leave_id</code> yang valid.";
          if (cbMessageId) await editTelegramMessageText(cbChatId, cbMessageId, msg);
          else await sendTelegramReply(cbChatId, msg);
          return new Response("OK", { status: 200 });
        }

        const decision = await processLeaveDecision({
          isApprove,
          leaveId,
          logIdHint: Number(logRow.id),
          targetStatus,
          actorId: cbSenderId,
        });

        if (cbMessageId) {
          await editTelegramMessageText(cbChatId, cbMessageId, decision.summary);
        } else {
          await sendTelegramReply(cbChatId, decision.summary);
        }
        runInBackground(upsertAdminQueueBoard());
        return new Response("OK", { status: 200 });
      }

      if (cbData === "admin_queue") {
        const [queue, historyToday] = await Promise.all([
          fetchPendingQueue(),
          fetchTodayDecisionHistory(),
        ]);
        const payload = buildQueueListPayload(queue, 0, historyToday);
        await sendAndTrackQueueMessage(cbChatId, payload.text, payload.replyMarkup);
      } else if (cbData === "admin_riwayatizin") {
        await sendTelegramLongMessage(cbChatId, await buildRiwayatIzinMessage());
      } else if (cbData === "admin_rekap") {
        await sendTelegramReply(cbChatId, await buildRekapHariIniMessage(), {
          inline_keyboard: [
            [
              { text: "📅 Izin/Sakit Tgl", callback_data: "admin_rekapis" },
              { text: "👨‍🏫 Rekap Guru", callback_data: "admin_rekap_guru" },
            ],
          ],
        });
      } else if (cbData === "admin_rekapis") {
        await sendTelegramLongMessage(cbChatId, await buildRekapIzinSakitPerKelasMessage());
      } else if (cbData === "admin_rekap_guru") {
        await sendTelegramLongMessage(cbChatId, await buildRekapGuruMessage());
      } else if (cbData === "admin_catat") {
        await sendTelegramReply(
          cbChatId,
          "📝 <b>Catat & Reset Izin / Sakit / Dinas</b>\n\n" +
            "• <b>Izin:</b> <code>/izin alasan</code> atau <code>/izin ID_USER ket</code>\n" +
            "• <b>Sakit:</b> <code>/sakit alasan</code> atau <code>/sakit ID_USER ket</code>\n" +
            "• <b>Dinas:</b> <code>/dinas ket</code> atau <code>/dinas ID_USER ket</code>\n" +
            "• <b>Tolak manual:</b> <code>/tolak ID_LEAVE alasan</code>\n" +
            "• <b>Reset:</b> <code>/resetizin [ID_USER] [YYYY-MM-DD]</code>\n" +
            "• <b>Riwayat tanggal:</b> <code>/riwayatizin [YYYY-MM-DD]</code>"
        );
      } else if (cbData === "admin_stats") {
        await sendTelegramReply(cbChatId, await buildTelegramStatsMessage(), {
          inline_keyboard: [
            [
              { text: "📵 Cek Notif Kosong", callback_data: "admin_ceknotif" },
              { text: "👨‍🏫 Belum Guru", callback_data: "admin_belum_guru" },
            ],
            [
              { text: "📋 Belum Siswa", callback_data: "admin_belum" },
            ],
          ],
        });
      } else if (cbData === "admin_user") {
        await sendTelegramReply(
          cbChatId,
          "👥 <b>Kelola Tautan User</b>\n\n" +
            "• <b>Cari nama:</b> <code>/cari NAMA</code>\n" +
            "• <b>Cek slot:</b> <code>/cek ID_USER</code>\n" +
            "• <b>Tautkan:</b> <code>/link ID_USER CHAT_ID</code>\n" +
            "• <b>Lepas semua:</b> <code>/unlock ID_USER</code>\n" +
            "• <b>Lepas 1 akun:</b> <code>/unlock ID_USER CHAT_ID</code>"
        );
      } else if (cbData === "admin_izin") {
        await sendTelegramReply(
          cbChatId,
          "📩 <b>Catat Izin Hari Ini</b>\n• <b>Pribadi:</b> <code>/izin alasan</code>\n• <b>User lain:</b> <code>/izin ID_USER [keterangan]</code>"
        );
      } else if (cbData === "admin_sakit") {
        await sendTelegramReply(
          cbChatId,
          "🤒 <b>Catat Sakit Hari Ini</b>\n• <b>Pribadi:</b> <code>/sakit alasan</code>\n• <b>User lain:</b> <code>/sakit ID_USER [keterangan]</code>"
        );
      } else if (cbData === "admin_dinas") {
        await sendTelegramReply(
          cbChatId,
          "🧳 <b>Catat Dinas Luar Hari Ini</b>\n• <b>Pribadi:</b> <code>/dinas alasan</code>\n• <b>User lain:</b> <code>/dinas ID_USER [keterangan]</code>"
        );
      } else if (cbData === "admin_reset_izin") {
        await sendTelegramReply(
          cbChatId,
          "♻️ <b>Reset Izin/Sakit/Dinas</b>\n" +
            "• <b>Diri sendiri hari ini:</b> <code>/resetizin</code>\n" +
            "• <b>Diri sendiri tanggal lain:</b> <code>/resetizin YYYY-MM-DD</code>\n" +
            "• <b>User lain hari ini:</b> <code>/resetizin ID_USER</code>\n" +
            "• <b>User lain tanggal lain:</b> <code>/resetizin ID_USER YYYY-MM-DD</code>"
        );
      } else if (cbData === "admin_ceknotif") {
        await sendTelegramLongMessage(cbChatId, await buildCekNotifMessage());
      } else if (cbData === "admin_notif") {
        await sendTelegramReply(
          cbChatId,
          "📢 <b>Pengumuman (Telegram & Web Push)</b>\n" +
            "• Semua (pesan default): <code>/notif</code>\n" +
            "• Semua (pesan kustom): <code>/notif Isi pengumuman</code>\n" +
            "• ID tertentu: <code>/notif ID1,ID2 Isi pengumuman</code>"
        );
      } else if (cbData === "admin_belum_guru") {
        await sendTelegramReply(cbChatId, await buildBelumGuruMessage());
      } else if (cbData === "admin_belum") {
        await sendTelegramReply(
          cbChatId,
          "📋 <b>Cek Siswa Belum Terhubung Telegram</b>\n• Per kelas: <code>/belum 7A</code>\n• Guru: <code>/belum guru</code>"
        );
      } else if (cbData === "admin_sync_menu") {
        await sendTelegramReply(cbChatId, await syncTelegramMenus());
      } else if (cbData === "admin_cari_nama") {
        await sendTelegramReply(cbChatId, "🔎 <code>/cari NAMA</code>");
      } else if (cbData === "admin_cek_status") {
        await sendTelegramReply(cbChatId, "🔍 <code>/cek ID_USER</code>");
      } else if (cbData === "admin_unlock_all") {
        await sendTelegramReply(cbChatId, "🔓 <code>/unlock ID_USER</code>");
      } else if (cbData === "admin_unlock_one") {
        await sendTelegramReply(cbChatId, "🔌 <code>/unlock ID_USER CHAT_ID</code>");
      } else if (cbData === "admin_link") {
        await sendTelegramReply(cbChatId, "🔗 <code>/link ID_USER CHAT_ID</code>");
      } else if (cbData === "admin_cek_id") {
        await sendTelegramReply(
          cbChatId,
          `🆔 <b>Chat ID ini:</b> <code>${cbChatId}</code>\n👤 <b>User ID Anda:</b> <code>${cbSenderId}</code>`
        );
      }

      return new Response("OK", { status: 200 });
    }

    const message = update?.message || update?.channel_post;
    if (!message || !message.text) {
      return new Response("OK", { status: 200 });
    }

    const chatId = String(message.chat?.id || "").trim();
    const senderId = String(message.from?.id || chatId).trim();
    const isAdmin = ADMIN_CHAT_IDS.has(senderId) || ADMIN_CHAT_IDS.has(chatId);
    const chatTitle = message.chat?.title || "Chat Pribadi";
    const chatType = message.chat?.type || "-";
    const text = String(message.text || "").trim();

    if (text === "/antrian" || text.startsWith("/antrian@")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const [queue, historyToday] = await Promise.all([
        fetchPendingQueue(),
        fetchTodayDecisionHistory(),
      ]);
      const payload = buildQueueListPayload(queue, 0, historyToday);
      await sendAndTrackQueueMessage(chatId, payload.text, payload.replyMarkup);
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/riwayatizin")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }

      const tglArg = text.replace(/^\/riwayatizin(@\w+)?/i, "").trim();
      if (tglArg && !isValidDateString(tglArg)) {
        await sendTelegramReply(
          chatId,
          "Format tanggal harus <code>YYYY-MM-DD</code>.\nContoh: <code>/riwayatizin 2026-12-25</code>"
        );
        return new Response("OK", { status: 200 });
      }

      await sendTelegramLongMessage(
        chatId,
        await buildRiwayatIzinMessage(tglArg || undefined)
      );
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/tolak")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }

      const argsRaw = text.replace(/^\/tolak(@\w+)?/i, "").trim();
      const parts = argsRaw.split(/\s+/);
      const leaveId = Number(parts[0] || 0);
      const alasanTolak = parts.slice(1).join(" ").trim();

      if (!Number.isFinite(leaveId) || leaveId <= 0 || !alasanTolak) {
        await sendTelegramReply(
          chatId,
          "Format: <code>/tolak ID_LEAVE alasan penolakan</code>\n" +
            "Contoh: <code>/tolak 45 Mohon lampirkan surat keterangan dokter</code>"
        );
        return new Response("OK", { status: 200 });
      }

      const { data: leaveRow } = await supabase
        .from("izin_sakit")
        .select("id, jenis, status")
        .eq("id", leaveId)
        .maybeSingle();

      if (!leaveRow) {
        await sendTelegramReply(chatId, `⚠️ Data pengajuan #${leaveId} tidak ditemukan.`);
        return new Response("OK", { status: 200 });
      }

      const result = await processLeaveDecision({
        isApprove: false,
        leaveId,
        targetStatus: normalizeLeaveJenis(leaveRow.jenis),
        actorId: senderId,
        catatanAdmin: alasanTolak,
      });

      await sendTelegramReply(chatId, result.summary);
      runInBackground(upsertAdminQueueBoard());
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/resetizin")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }

      const argsRaw = text.replace(/^\/resetizin(@\w+)?/i, "").trim();
      const parts = argsRaw ? argsRaw.split(/\s+/) : [];

      let targetId = "";
      let targetDate = getTodayWIB();

      if (parts.length === 0) {
        const linkedUsers = await getLinkedUsersByChatId(chatId);
        if (linkedUsers.length === 0) {
          await sendTelegramReply(
            chatId,
            "⚠️ Akun admin ini belum terhubung ke data pegawai. Gunakan format: <code>/resetizin ID_USER [YYYY-MM-DD]</code>"
          );
          return new Response("OK", { status: 200 });
        }
        const chosen =
          linkedUsers.find((u) =>
            isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
          ) || linkedUsers[0];
        targetId = String(chosen.id_user);
      } else if (parts.length === 1) {
        if (isValidDateString(parts[0])) {
          targetDate = parts[0];
          const linkedUsers = await getLinkedUsersByChatId(chatId);
          if (linkedUsers.length === 0) {
            await sendTelegramReply(
              chatId,
              "⚠️ Akun admin ini belum terhubung ke data pegawai. Gunakan format: <code>/resetizin ID_USER YYYY-MM-DD</code>"
            );
            return new Response("OK", { status: 200 });
          }
          const chosen =
            linkedUsers.find((u) =>
              isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
            ) || linkedUsers[0];
          targetId = String(chosen.id_user);
        } else {
          targetId = parts[0];
        }
      } else {
        targetId = parts[0];
        if (!isValidDateString(parts[1])) {
          await sendTelegramReply(
            chatId,
            "Format tanggal harus <code>YYYY-MM-DD</code>.\nContoh: <code>/resetizin ID_USER 2026-12-23</code>"
          );
          return new Response("OK", { status: 200 });
        }
        targetDate = parts[1];
      }

      const resetRes = await resetApprovedLeavesForUser(targetId, targetDate);
      await sendTelegramReply(chatId, resetRes);
      return new Response("OK", { status: 200 });
    }

    if (
      text === "/admin" ||
      text === "/menu" ||
      text.startsWith("/admin@") ||
      text.startsWith("/menu@")
    ) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }

      await sendTelegramReply(
        chatId,
        "🛠️ <b>Menu Ringkas Operator — SMP Pembangunan</b>\n\nPilih kategori di bawah:",
        {
          inline_keyboard: [
            [
              { text: "🗂️ Antrian & Riwayat", callback_data: "admin_queue" },
              { text: "🗓️ Rekap Presensi", callback_data: "admin_rekap" },
            ],
            [
              { text: "📝 Catat / Reset Izin", callback_data: "admin_catat" },
              { text: "📊 Stats & Cek Notif", callback_data: "admin_stats" },
            ],
            [
              { text: "👥 Kelola User", callback_data: "admin_user" },
              { text: "📢 Pengumuman", callback_data: "admin_notif" },
            ],
            [
              { text: "🔄 Sync Menu", callback_data: "admin_sync_menu" },
              { text: "🆔 Cek Chat ID", callback_data: "admin_cek_id" },
            ],
          ],
        }
      );
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/ceknotif")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const filterArg = text.replace(/^\/ceknotif(@\w+)?/i, "").trim();
      await sendTelegramLongMessage(
        chatId,
        await buildCekNotifMessage(filterArg || undefined)
      );
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/rekapguru")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const tglArg = text.replace(/^\/rekapguru(@\w+)?/i, "").trim();
      if (tglArg && !isValidDateString(tglArg)) {
        await sendTelegramReply(
          chatId,
          "Format tanggal harus <code>YYYY-MM-DD</code>.\nContoh: <code>/rekapguru 2026-12-23</code>"
        );
        return new Response("OK", { status: 200 });
      }
      await sendTelegramLongMessage(chatId, await buildRekapGuruMessage(tglArg || undefined));
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/rekapis")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const tglArg = text.replace(/^\/rekapis(@\w+)?/i, "").trim();
      if (tglArg && !isValidDateString(tglArg)) {
        await sendTelegramReply(chatId, "Format tanggal harus <code>YYYY-MM-DD</code>.");
        return new Response("OK", { status: 200 });
      }
      await sendTelegramLongMessage(
        chatId,
        await buildRekapIzinSakitPerKelasMessage(tglArg || undefined)
      );
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/rekap")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const kelasKeyword = text.replace(/^\/rekap(@\w+)?/i, "").trim();
      if (!kelasKeyword) {
        await sendTelegramReply(chatId, await buildRekapHariIniMessage(), {
          inline_keyboard: [
            [
              { text: "📅 Izin/Sakit Tgl", callback_data: "admin_rekapis" },
              { text: "👨‍🏫 Rekap Guru", callback_data: "admin_rekap_guru" },
            ],
          ],
        });
      } else {
        await sendTelegramReply(chatId, await buildRekapKelasMessage(kelasKeyword));
      }
      return new Response("OK", { status: 200 });
    }

    if (
      text === "/kehadiran" ||
      text.startsWith("/kehadiran ") ||
      text.startsWith("/kehadiran@")
    ) {
      const rawArg = text.replace(/^\/kehadiran(@\w+)?/i, "").trim();
      const parts = rawArg ? rawArg.split(/\s+/) : [];

      let mode: "day" | "month" | "range" | "total" = "day";
      let value: string | undefined = undefined;
      let valueEnd: string | undefined = undefined;
      let targetUser: LinkedUserRow | null = null;

      if (isAdmin && parts.length > 0) {
        const firstToken = parts[0].trim();
        const firstLower = firstToken.toLowerCase();
        const isDateOrMode =
          firstLower === "total" ||
          firstLower === "all" ||
          firstLower === "semua" ||
          isValidMonthString(firstLower) ||
          isValidDateString(firstLower);

        if (!isDateOrMode) {
          const foundUser = await findUserByIdCI(
            firstToken,
            "id_user, nama, kelas_jabatan, peran"
          );

          if (!foundUser) {
            await sendTelegramReply(
              chatId,
              `⚠️ User dengan ID <code>${escapeHtml(firstToken)}</code> tidak ditemukan.\n\n` +
                `Format Admin:\n` +
                `• <code>/kehadiran ID_USER</code>\n` +
                `• <code>/kehadiran ID_USER 2026-12-24</code>\n` +
                `• <code>/kehadiran ID_USER 2026-12</code>\n` +
                `• <code>/kehadiran ID_USER 2026-07 2026-12</code>\n` +
                `• <code>/kehadiran ID_USER total</code>`
            );
            return new Response("OK", { status: 200 });
          }

          targetUser = foundUser;

          const secondArg = (parts[1] || "").trim().toLowerCase();
          const thirdArg = (parts[2] || "").trim().toLowerCase();
          if (secondArg === "total" || secondArg === "all" || secondArg === "semua") {
            mode = "total";
          } else if (isValidMonthString(secondArg) && isValidMonthString(thirdArg)) {
            mode = "range";
            value = secondArg;
            valueEnd = thirdArg;
          } else if (isValidMonthString(secondArg)) {
            mode = "month";
            value = secondArg;
          } else if (isValidDateString(secondArg)) {
            mode = "day";
            value = secondArg;
          }
        }
      }

      if (targetUser) {
        const resMsg = await buildPersonalKehadiranMessage({
          user: targetUser,
          mode,
          value,
          valueEnd,
        });
        await sendTelegramReply(chatId, resMsg.text, resMsg.replyMarkup);
        return new Response("OK", { status: 200 });
      }

      const p0 = (parts[0] || "").trim().toLowerCase();
      const p1 = (parts[1] || "").trim().toLowerCase();
      const linkedUsers = await getLinkedUsersByChatId(chatId);

      if (linkedUsers.length === 0) {
        await sendTelegramReply(
          chatId,
          isAdmin
            ? "⚠️ Telegram admin ini belum terhubung ke data pribadi.\nGunakan: <code>/kehadiran ID_USER</code>"
            : "⚠️ Telegram ini belum terhubung ke data siswa/guru mana pun.\nSilakan gunakan <b>link resmi</b> dari sekolah."
        );
        return new Response("OK", { status: 200 });
      }

      if (p0 === "total" || p0 === "all" || p0 === "semua") {
        mode = "total";
      } else if (isValidMonthString(p0) && isValidMonthString(p1)) {
        mode = "range";
        value = p0;
        valueEnd = p1;
      } else if (isValidMonthString(p0)) {
        mode = "month";
        value = p0;
      } else if (isValidDateString(p0)) {
        mode = "day";
        value = p0;
      }

      if (linkedUsers.length > 1) {
        const valToken =
          mode === "total"
            ? "all"
            : value ||
              (mode === "month" || mode === "range"
                ? getTodayWIB().slice(0, 7)
                : getTodayWIB());
        const endToken = mode === "range" && valueEnd ? `:${valueEnd}` : "";
        const keyboardRows = linkedUsers.map((u) => [
          {
            text: `${u.nama} (${u.kelas_jabatan || "-"})`,
            callback_data: `khd:${mode}:${u.id_user}:${valToken}${endToken}`,
          },
        ]);
        await sendTelegramReply(
          chatId,
          "Pilih nama untuk melihat rekap kehadiran:",
          { inline_keyboard: keyboardRows }
        );
        return new Response("OK", { status: 200 });
      }

      const resMsg = await buildPersonalKehadiranMessage({
        user: linkedUsers[0],
        mode,
        value,
        valueEnd,
      });
      await sendTelegramReply(chatId, resMsg.text, resMsg.replyMarkup);
      return new Response("OK", { status: 200 });
    }

    if (
      text.startsWith("/izin") ||
      text.startsWith("/sakit") ||
      text.startsWith("/dinas")
    ) {
      const cmdMatch = /^\/(izin|sakit|dinas)(@\w+)?/i.exec(text);
      const jenis = normalizeLeaveJenis(cmdMatch?.[1] || "izin");
      const cmdLabel = `/${jenis.toLowerCase()}`;
      const argsRaw = text.replace(/^\/(izin|sakit|dinas)(@\w+)?/i, "").trim();

      if (isAdmin) {
        if (!argsRaw) {
          await sendTelegramReply(
            chatId,
            `Format ${cmdLabel}:\n` +
              `• <b>Pribadi (tanpa ID):</b> <code>${cmdLabel} alasan</code>\n` +
              `• <b>Catat user lain:</b> <code>${cmdLabel} ID_USER [keterangan]</code>`
          );
          return new Response("OK", { status: 200 });
        }

        const parts = argsRaw.split(/\s+/);
        const firstToken = (parts[0] || "").trim();
        const restText = parts.slice(1).join(" ").trim();

        const targetUser = await findUserByIdCI(
          firstToken,
          "id_user, telegram_chat_id, telegram_chat_id_2"
        );

        const isSelfTarget =
          targetUser &&
          (String(targetUser.telegram_chat_id || "").trim() === chatId ||
            String(targetUser.telegram_chat_id_2 || "").trim() === chatId);

        if (targetUser && !isSelfTarget) {
          const res = await recordLeaveRequest(
            jenis,
            targetUser.id_user,
            restText,
            "operator",
            senderId
          );
          if (res.notifyText && res.notifyTargets.length > 0) {
            runInBackground(
              Promise.allSettled(
                res.notifyTargets
                  .filter((tId) => tId !== chatId)
                  .map(async (tId) => {
                    const msgId = await sendTelegramReply(tId, res.notifyText!);
                    if (
                      msgId &&
                      res.leaveId &&
                      KEPSEK_TELEGRAM_CHAT_ID &&
                      String(tId).trim() === KEPSEK_TELEGRAM_CHAT_ID
                    ) {
                      await supabase
                        .from("izin_sakit")
                        .update({ kepsek_message_id: msgId })
                        .eq("id", res.leaveId);
                    }
                  })
              )
            );
          }
          await sendTelegramReply(chatId, res.reply);
          return new Response("OK", { status: 200 });
        }

        const linkedUsers = await getLinkedUsersByChatId(chatId);
        if (linkedUsers.length === 0) {
          await sendTelegramReply(
            chatId,
            "⚠️ Akun admin ini belum terhubung ke data pegawai sendiri. Jika ingin mencatat user lain, awali dengan <code>ID_USER</code>."
          );
          return new Response("OK", { status: 200 });
        }

        const chosen =
          linkedUsers.find((u) =>
            isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
          ) || linkedUsers[0];
        const alasanPribadi = isSelfTarget ? restText || argsRaw : argsRaw;
        const res = await recordLeaveRequest(
          jenis,
          String(chosen.id_user),
          alasanPribadi,
          "guru"
        );
        await sendTelegramReply(chatId, res.reply);
        if (res.useQueueBoard && res.leaveInfo) {
          runInBackground(notifyAdminsNewLeave({ ...res.leaveInfo }));
        }
        return new Response("OK", { status: 200 });
      }

      const linkedUsers = await getLinkedUsersByChatId(chatId);
      if (linkedUsers.length === 0) {
        await sendTelegramReply(
          chatId,
          "⚠️ Telegram ini belum terhubung ke data siswa/guru mana pun.\nSilakan gunakan <b>link resmi</b> dari sekolah."
        );
        return new Response("OK", { status: 200 });
      }

      const isGuruSender = hasGuruAccount(linkedUsers);

      if (jenis === "DINAS" && !isGuruSender) {
        await sendTelegramReply(
          chatId,
          "⛔ Perintah <b>/dinas</b> khusus untuk <b>Guru / Tendik</b>. Orang tua hanya dapat mengajukan <b>/izin</b> atau <b>/sakit</b>."
        );
        return new Response("OK", { status: 200 });
      }

      if (jenis !== "DINAS") {
        const windowCheck = isWithinIzinWindowWIB();
        if (!windowCheck.allowed) {
          await sendTelegramReply(chatId, buildIzinWindowClosedMessage(windowCheck));
          return new Response("OK", { status: 200 });
        }
      }

      if (!argsRaw || argsRaw.length < 3) {
        await sendTelegramReply(
          chatId,
          `⚠️ Mohon sertakan alasan minimal 3 karakter:\n<code>${cmdLabel} [alasan]</code>`
        );
        return new Response("OK", { status: 200 });
      }

      const candidates = isGuruSender
        ? linkedUsers.filter((u) =>
            isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
          )
        : linkedUsers;

      const listForPicker = candidates.length > 0 ? candidates : linkedUsers;

      if (listForPicker.length > 1) {
        const alasanRingkas = argsRaw.slice(0, 40).replace(/:/g, " ");
        const keyboardRows = listForPicker.map((child) => [
          {
            text: `${child.nama} (${child.kelas_jabatan || "-"})`,
            callback_data: `ortu_absen:${jenis}:${child.id_user}:${alasanRingkas}`,
          },
        ]);

        await sendTelegramReply(
          chatId,
          `Pilih nama untuk pengajuan <b>${jenis}</b> hari ini:\n<i>Alasan: ${escapeHtml(argsRaw)}</i>`,
          { inline_keyboard: keyboardRows }
        );
        return new Response("OK", { status: 200 });
      }

      const chosen = listForPicker[0];
      const res = await recordLeaveRequest(
        jenis,
        String(chosen.id_user),
        argsRaw,
        isGuruSender ? "guru" : "ortu"
      );

      await sendTelegramReply(chatId, res.reply);
      if (res.useQueueBoard && res.leaveInfo) {
        runInBackground(
          notifyAdminsNewLeave({
            ...res.leaveInfo,
            excludeChatId: chatId,
          })
        );
      }
      return new Response("OK", { status: 200 });
    }

    if (text === "/stats" || text.startsWith("/stats@")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      await sendTelegramReply(chatId, await buildTelegramStatsMessage(), {
        inline_keyboard: [
          [
            { text: "📵 Cek Notif Kosong", callback_data: "admin_ceknotif" },
            { text: "👨‍🏫 Belum Guru", callback_data: "admin_belum_guru" },
          ],
          [
            { text: "📋 Belum Siswa", callback_data: "admin_belum" },
          ],
        ],
      });
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/belum")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const keyword = text.replace(/^\/belum(@\w+)?/i, "").trim();
      const keywordLower = keyword.toLowerCase();

      if (!keyword) {
        await sendTelegramReply(
          chatId,
          "Format: <code>/belum 7A</code> atau <code>/belum guru</code>"
        );
        return new Response("OK", { status: 200 });
      }

      if (keywordLower === "guru" || keywordLower === "tendik") {
        await sendTelegramReply(chatId, await buildBelumGuruMessage());
        return new Response("OK", { status: 200 });
      }

      const { data: users, error: qErr } = await supabase
        .from(USERS_TABLE)
        .select("id_user, nama, kelas_jabatan, peran, telegram_chat_id, telegram_chat_id_2")
        .ilike("kelas_jabatan", `%${keyword}%`)
        .order("nama", { ascending: true });

      if (qErr) {
        await sendTelegramReply(chatId, `❌ Gagal mengambil data: ${escapeHtml(qErr.message)}`);
        return new Response("OK", { status: 200 });
      }

      const siswaDiKelas = (users || []).filter(
        (u) => !isGuruOrTendik(u.peran, u.id_user, u.kelas_jabatan)
      );
      if (siswaDiKelas.length === 0) {
        await sendTelegramReply(
          chatId,
          `⚠️ Tidak ditemukan data siswa untuk kelas "<b>${escapeHtml(keyword)}</b>".`
        );
        return new Response("OK", { status: 200 });
      }

      const belumList = siswaDiKelas.filter(
        (u) =>
          !String(u.telegram_chat_id || "").trim() &&
          !String(u.telegram_chat_id_2 || "").trim()
      );

      if (belumList.length === 0) {
        await sendTelegramReply(
          chatId,
          `✅ <b>Kelas "${escapeHtml(keyword.toUpperCase())}" sudah 100% terhubung</b> (${siswaDiKelas.length}/${siswaDiKelas.length}).`
        );
        return new Response("OK", { status: 200 });
      }

      const daftarNama = belumList
        .map((u, idx) => `${idx + 1}. <b>${escapeHtml(String(u.nama || "-"))}</b>\n<pre>${escapeHtml(String(u.id_user))}</pre>`)
        .join("\n");

      await sendTelegramReply(
        chatId,
        `📋 <b>Belum Terhubung Telegram — Kelas ${escapeHtml(keyword.toUpperCase())}</b>\nJumlah: <b>${belumList.length}</b> dari ${siswaDiKelas.length}\n\n${daftarNama}`
      );
      return new Response("OK", { status: 200 });
    }

    if (
      text === "/notif" ||
      text.startsWith("/notif ") ||
      text.startsWith("/notif@")
    ) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }

      const rawArgs = text.replace(/^\/notif(@\w+)?/i, "").trim();
      const { targetIds, messageText } = parseTesNotifArgs(rawArgs);
      const targets = await countBroadcastTargets(
        targetIds.length > 0 ? targetIds : undefined
      );

      const pendingBatchId = `bcast_p_${Date.now().toString(36)}_${Math.random()
        .toString(36)
        .slice(2, 6)}`;

      await saveRetryBatch({
        batch_id: pendingBatchId,
        message: messageText,
        tg_chat_ids: targetIds.map((id) => `ID:${id}`),
        push_targets: [],
        retry_count: 0,
        created_at: new Date().toISOString(),
      });

      const missingLine =
        targetIds.length > 0 && targets.missingIds.length > 0
          ? `• <b>ID tidak ditemukan:</b> <code>${targets.missingIds.join(", ")}</code>\n`
          : "";
      const noChannelLine =
        targetIds.length > 0 && targets.noChannelUsers.length > 0
          ? `• <b>Tanpa TG & Push:</b> ${targets.noChannelUsers
              .map((u) => `${escapeHtml(String(u.nama || u.id_user))} (${escapeHtml(String(u.id_user))})`)
              .join(", ")}\n`
          : "";

      await sendTelegramReply(
        chatId,
        `⚠️ <b>Konfirmasi Pengumuman</b>\n\n` +
          `• <b>Target ID:</b> ${
            targetIds.length > 0
              ? `<code>${targetIds.join(", ")}</code> (${targets.matchedCount} cocok)`
              : "SEMUA"
          }\n` +
          missingLine +
          noChannelLine +
          `• <b>Target Telegram:</b> ${targets.tgCount} chat ID unik\n` +
          `• <b>Target Web Push:</b> ${targets.pushCount} perangkat\n\n` +
          `Pesan:\n${escapeHtml(messageText)}`,
        {
          inline_keyboard: [
            [
              { text: "✅ Kirim Sekarang", callback_data: `bcast_send:${pendingBatchId}` },
              { text: "❌ Batal", callback_data: `bcast_cancel:${pendingBatchId}` },
            ],
          ],
        }
      );
      return new Response("OK", { status: 200 });
    }

    if (text === "/migrasi" || text.startsWith("/migrasi@")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }

      if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
        await sendTelegramReply(chatId, "❌ VAPID key Web Push belum dikonfigurasi.");
        return new Response("OK", { status: 200 });
      }

      const { data: subs, error: subErr } = await supabase
        .from("push_subscriptions")
        .select("id_user, endpoint, p256dh, auth");

      if (subErr || !subs || subs.length === 0) {
        await sendTelegramReply(chatId, "❌ Tidak ada data di push_subscriptions.");
        return new Response("OK", { status: 200 });
      }

      await sendTelegramReply(
        chatId,
        `⏳ Memulai broadcast <b>/migrasi</b> ke <b>${subs.length}</b> perangkat Web Push...`
      );

      const bgMigrasi = async () => {
        let terkirim = 0;
        let gagal = 0;
        let dibersihkan = 0;

        for (let i = 0; i < subs.length; i += PUSH_BROADCAST_BATCH_SIZE) {
          const batch = subs.slice(i, i + PUSH_BROADCAST_BATCH_SIZE);
          await Promise.allSettled(
            batch.map(async (sub) => {
              const idUser = String(sub.id_user || "").trim();
              if (!idUser) {
                gagal++;
                return;
              }

              const linkPersonal = `https://presensi.smppb.sch.id/ortu/?id=${encodeURIComponent(idUser)}`;

              const bodyText =
                "Assalamu'alaikum Wr. Wb. Bapak/Ibu Orang Tua/Wali Siswa.\n" +
                "Untuk meningkatkan keamanan dan kelancaran notifikasi kehadiran siswa, portal presensi kini pindah ke alamat resmi sekolah.\n\n" +
                "Langkah yang perlu dilakukan (hanya 1 menit):\n" +
                "1. Ketuk notifikasi ini atau klik tautan resmi di bawah.\n" +
                "2. Buka menggunakan browser Google Chrome.\n" +
                "3. Tekan tombol Aktifkan Notifikasi, lalu pilih Izinkan (Allow).\n" +
                "4. (Opsional) Jika menyimpan ikon di layar utama HP, hapus ikon lama lalu tambahkan ulang dari alamat baru.";

              const { payload, options } = buildOrtuPushPayload({
                idUser,
                title: "📢 Pembaruan Portal Presensi SMP Pembangunan",
                body: bodyText,
                source: "test_broadcast",
                tagPrefix: "migrasi-domain-smppb",
                urlOverride: linkPersonal,
              });

              try {
                await webpush.sendNotification(
                  {
                    endpoint: sub.endpoint,
                    keys: { p256dh: sub.p256dh, auth: sub.auth },
                  },
                  JSON.stringify(payload),
                  options
                );
                terkirim++;
              } catch (err: any) {
                const statusCode = Number(err?.statusCode || 0);
                if (statusCode === 410 || statusCode === 404) {
                  await supabase
                    .from("push_subscriptions")
                    .delete()
                    .eq("endpoint", sub.endpoint);
                  dibersihkan++;
                } else {
                  gagal++;
                }
              }
            })
          );
        }

        await sendTelegramReply(
          chatId,
          `✅ <b>Broadcast /migrasi Selesai</b>\n\n` +
            `• <b>Terkirim:</b> ${terkirim}\n` +
            `• <b>Gagal:</b> ${gagal}\n` +
            `• <b>Expired dibersihkan:</b> ${dibersihkan}`
        );
      };

      runInBackground(bgMigrasi());
      return new Response("OK", { status: 200 });
    }

    if (text === "/syncmenu" || text.startsWith("/syncmenu@")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      await sendTelegramReply(chatId, await syncTelegramMenus());
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/cari")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const keyword = text.replace(/^\/cari(@\w+)?/i, "").trim();
      if (!keyword || keyword.length < 2) {
        await sendTelegramReply(chatId, "Format: <code>/cari NAMA</code>");
        return new Response("OK", { status: 200 });
      }

      const { data: results, error: searchErr } = await supabase
        .from(USERS_TABLE)
        .select("id_user, nama, kelas_jabatan, peran, telegram_chat_id, telegram_chat_id_2")
        .ilike("nama", `%${keyword}%`)
        .order("nama", { ascending: true })
        .limit(10);

      if (searchErr) {
        await sendTelegramReply(chatId, `❌ Gagal mencari data: ${escapeHtml(searchErr.message)}`);
        return new Response("OK", { status: 200 });
      }
      if (!results || results.length === 0) {
        await sendTelegramReply(chatId, `⚠️ Tidak ditemukan user "<b>${escapeHtml(keyword)}</b>".`);
        return new Response("OK", { status: 200 });
      }

      const daftar = results
        .map((u, idx) => {
          const s1 = String(u.telegram_chat_id || "").trim();
          const s2 = String(u.telegram_chat_id_2 || "").trim();
          const total = (s1 ? 1 : 0) + (s2 ? 1 : 0);
          const ikon = total === 2 ? "🟢" : total === 1 ? "🟡" : "🔴";
          return (
            `${idx + 1}. ${ikon} <b>${escapeHtml(String(u.nama || "-"))}</b> (${escapeHtml(String(u.kelas_jabatan || "-"))})\n` +
            `   • ID: <code>${escapeHtml(String(u.id_user))}</code>\n` +
            `   • Slot 1: ${s1 ? `<code>${escapeHtml(s1)}</code>` : "<i>Kosong</i>"} | Slot 2: ${s2 ? `<code>${escapeHtml(s2)}</code>` : "<i>Kosong</i>"}`
          );
        })
        .join("\n\n");

      await sendTelegramReply(
        chatId,
        `🔎 <b>Hasil Pencarian:</b> "${escapeHtml(keyword)}" (${results.length} data)\n\n${daftar}`
      );
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/cek")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const targetId = (text.split(/\s+/)[1] || "").trim();
      if (!targetId) {
        await sendTelegramReply(chatId, "Format: <code>/cek ID_USER</code>");
        return new Response("OK", { status: 200 });
      }

      const targetUser = await findUserByIdCI(targetId);
      if (!targetUser) {
        await sendTelegramReply(chatId, `⚠️ User <code>${escapeHtml(targetId)}</code> tidak ditemukan.`);
        return new Response("OK", { status: 200 });
      }

      const slot1 = String(targetUser.telegram_chat_id || "").trim();
      const slot2 = String(targetUser.telegram_chat_id_2 || "").trim();
      const jumlah = (slot1 ? 1 : 0) + (slot2 ? 1 : 0);
      const ringkas =
        jumlah === 2
          ? "🟢 2/2 slot penuh"
          : jumlah === 1
          ? "🟡 1/2 slot terisi"
          : "🔴 Belum terhubung";

      await sendTelegramReply(
        chatId,
        `🔍 <b>Status Tautan Telegram</b>\n\n• <b>Nama:</b> ${escapeHtml(String(targetUser.nama || "-"))}\n• <b>ID:</b> <code>${escapeHtml(String(targetUser.id_user))}</code>\n📱 <b>Slot 1:</b> ${slot1 ? `<code>${escapeHtml(slot1)}</code>` : "<i>Kosong</i>"}\n📱 <b>Slot 2:</b> ${slot2 ? `<code>${escapeHtml(slot2)}</code>` : "<i>Kosong</i>"}\n📊 <b>Status:</b> ${ringkas}`
      );
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/unlock")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const parts = text.split(/\s+/);
      const rawTargetId = (parts[1] || "").trim();
      const targetChatId = (parts[2] || "").trim();
      if (!rawTargetId) {
        await sendTelegramReply(chatId, "Format: <code>/unlock ID_USER [CHAT_ID]</code>");
        return new Response("OK", { status: 200 });
      }

      const targetUser = await findUserByIdCI(
        rawTargetId,
        "id_user, nama, kelas_jabatan, telegram_chat_id, telegram_chat_id_2"
      );

      if (!targetUser) {
        await sendTelegramReply(chatId, `⚠️ User <code>${escapeHtml(rawTargetId)}</code> tidak ditemukan.`);
        return new Response("OK", { status: 200 });
      }

      const oldSlot1 = String(targetUser.telegram_chat_id || "").trim();
      const oldSlot2 = String(targetUser.telegram_chat_id_2 || "").trim();
      let updatePayload: {
        telegram_chat_id?: string | null;
        telegram_chat_id_2?: string | null;
      } = {};
      const notifiedOldIds: string[] = [];
      let keterangan = "";

      if (!targetChatId) {
        updatePayload = { telegram_chat_id: null, telegram_chat_id_2: null };
        if (oldSlot1) notifiedOldIds.push(oldSlot1);
        if (oldSlot2) notifiedOldIds.push(oldSlot2);
        keterangan = "Semua tautan dilepas";
      } else if (oldSlot1 === targetChatId) {
        updatePayload = { telegram_chat_id: null };
        notifiedOldIds.push(oldSlot1);
        keterangan = `Chat ID <code>${escapeHtml(targetChatId)}</code> dilepas (Slot 1)`;
      } else if (oldSlot2 === targetChatId) {
        updatePayload = { telegram_chat_id_2: null };
        notifiedOldIds.push(oldSlot2);
        keterangan = `Chat ID <code>${escapeHtml(targetChatId)}</code> dilepas (Slot 2)`;
      } else {
        await sendTelegramReply(
          chatId,
          `⚠️ Chat ID <code>${escapeHtml(targetChatId)}</code> tidak ditemukan.`
        );
        return new Response("OK", { status: 200 });
      }

      await supabase
        .from(USERS_TABLE)
        .update(updatePayload)
        .eq("id_user", targetUser.id_user);

      for (const oldId of [...new Set(notifiedOldIds)].filter(
        (id) => id && id !== chatId
      )) {
        await sendTelegramReply(
          oldId,
          `🔌 <b>Tautan Notifikasi Diputus</b>\n\nTautan untuk <b>${escapeHtml(String(targetUser.nama || "-"))}</b> (<code>${escapeHtml(String(targetUser.id_user))}</code>) telah dilepas oleh operator.`
        );
      }

      await sendTelegramReply(chatId, `🔓 <b>Unlock Berhasil</b>\n• ${keterangan}`);
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/link")) {
      if (!isAdmin) {
        await sendTelegramReply(chatId, "⛔ Perintah ini khusus untuk operator sekolah.");
        return new Response("OK", { status: 200 });
      }
      const parts = text.split(/\s+/);
      const rawTargetId = (parts[1] || "").trim();
      const targetChatId = (parts[2] || "").trim();
      if (!rawTargetId || !targetChatId) {
        await sendTelegramReply(chatId, "Format: <code>/link ID_USER CHAT_ID</code>");
        return new Response("OK", { status: 200 });
      }

      const targetUser = await findUserByIdCI(
        rawTargetId,
        "id_user, nama, kelas_jabatan, telegram_chat_id, telegram_chat_id_2"
      );

      if (!targetUser) {
        await sendTelegramReply(chatId, `⚠️ User <code>${escapeHtml(rawTargetId)}</code> tidak ditemukan.`);
        return new Response("OK", { status: 200 });
      }

      const slot1 = String(targetUser.telegram_chat_id || "").trim();
      const slot2 = String(targetUser.telegram_chat_id_2 || "").trim();
      if (slot1 === targetChatId || slot2 === targetChatId) {
        await sendTelegramReply(chatId, `ℹ️ Chat ID sudah terhubung.`);
        return new Response("OK", { status: 200 });
      }

      let updatePayload: { telegram_chat_id?: string; telegram_chat_id_2?: string } = {};
      let slotLabel = "";
      if (!slot1) {
        updatePayload = { telegram_chat_id: targetChatId };
        slotLabel = "Slot 1";
      } else if (!slot2) {
        updatePayload = { telegram_chat_id_2: targetChatId };
        slotLabel = "Slot 2";
      } else {
        await sendTelegramReply(chatId, `🔒 Kedua slot penuh.`);
        return new Response("OK", { status: 200 });
      }

      await supabase
        .from(USERS_TABLE)
        .update(updatePayload)
        .eq("id_user", targetUser.id_user);

      if (targetChatId !== chatId) {
        await sendTelegramReply(
          targetChatId,
          `✅ <b>Berhasil Terhubung!</b>\n• <b>Nama:</b> ${escapeHtml(String(targetUser.nama || "-"))} (${escapeHtml(String(targetUser.kelas_jabatan || "-"))})\n• <b>ID:</b> <code>${escapeHtml(String(targetUser.id_user))}</code>`
        );
      }
      await sendTelegramReply(chatId, `✅ Berhasil didaftarkan (${slotLabel}).`);
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/id")) {
      await sendTelegramReply(
        chatId,
        `🆔 <b>Info Chat Telegram</b>\n\n• <b>Nama:</b> ${escapeHtml(String(chatTitle))}\n• <b>Tipe:</b> ${escapeHtml(String(chatType))}\n• <b>Chat ID:</b> <code>${escapeHtml(chatId)}</code>\n• <b>User ID Anda:</b> <code>${escapeHtml(senderId)}</code>`
      );
      return new Response("OK", { status: 200 });
    }

    if (text.startsWith("/start")) {
      const rawIdUser = (text.split(/\s+/)[1] || "").trim();
      if (!rawIdUser) {
        await sendTelegramReply(
          chatId,
          "👋 Halo! Ketik:\n<code>/start NIS_ATAU_ID_USER</code>"
        );
        return new Response("OK", { status: 200 });
      }

      const user = await findUserByIdCI(rawIdUser);
      if (!user) {
        await sendTelegramReply(
          chatId,
          `⚠️ Data dengan ID <code>${escapeHtml(rawIdUser)}</code> tidak ditemukan.`
        );
        return new Response("OK", { status: 200 });
      }

      const slot1 = String(user.telegram_chat_id || "").trim();
      const slot2 = String(user.telegram_chat_id_2 || "").trim();
      const alreadyLinked = slot1 === chatId || slot2 === chatId;

      if (!alreadyLinked) {
        let linked = false;

        if (!slot1) {
          const { data: u1 } = await supabase
            .from(USERS_TABLE)
            .update({ telegram_chat_id: chatId })
            .eq("id_user", user.id_user)
            .is("telegram_chat_id", null)
            .select("id_user");
          if (u1 && u1.length > 0) linked = true;
        }

        if (!linked && !slot2) {
          const { data: u2 } = await supabase
            .from(USERS_TABLE)
            .update({ telegram_chat_id_2: chatId })
            .eq("id_user", user.id_user)
            .is("telegram_chat_id_2", null)
            .select("id_user");
          if (u2 && u2.length > 0) linked = true;
        }

        if (!linked) {
          await sendTelegramReply(
            chatId,
            `🔒 Batas maksimal 2 perangkat Telegram tercapai untuk ID <code>${escapeHtml(String(user.id_user))}</code>.`
          );
          return new Response("OK", { status: 200 });
        }
      }

      await sendTelegramReply(
        chatId,
        `✅ <b>Berhasil Terhubung!</b>\n• <b>Nama:</b> ${escapeHtml(String(user.nama || "-"))} (${escapeHtml(String(user.kelas_jabatan || "-"))})\n• <b>ID:</b> <code>${escapeHtml(String(user.id_user))}</code>`
      );
    }

    return new Response("OK", { status: 200 });
  } catch (err) {
    console.error("telegram-webhook error:", err);
    return new Response("OK", { status: 200 });
  }
});
