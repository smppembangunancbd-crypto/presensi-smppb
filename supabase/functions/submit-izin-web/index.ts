import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") || "";
const ADMIN_CHAT_IDS = String(Deno.env.get("ADMIN_TELEGRAM_CHAT_IDS") || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Chat ID Kepala Sekolah untuk CC senyap pengajuan Guru/Tendik
const KEPSEK_TELEGRAM_CHAT_ID = String(
  Deno.env.get("KEPSEK_TELEGRAM_CHAT_ID") || ""
).trim();

const QUEUE_MSG_TABLE = "admin_queue_messages";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Content-Type": "application/json",
};

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

type LeaveJenis = "IZIN" | "SAKIT" | "DINAS";

function getTodayWib(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function normalizeDateIso(raw: unknown, fallbackIso: string): string {
  const s = String(raw || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
    const [dd, mm, yyyy] = s.split("/");
    return `${yyyy}-${mm}-${dd}`;
  }
  if (/^\d{2}-\d{2}-\d{4}$/.test(s)) {
    const [dd, mm, yyyy] = s.split("-");
    return `${yyyy}-${mm}-${dd}`;
  }
  return fallbackIso;
}

function normalizeLeaveJenis(raw: unknown): LeaveJenis {
  const s = String(raw || "").trim().toUpperCase();
  if (s.includes("SAKIT")) return "SAKIT";
  if (s.includes("DINAS") || s.includes("DL") || s.includes("TUGAS")) return "DINAS";
  return "IZIN";
}

function getLeaveIcon(jenis: LeaveJenis): string {
  if (jenis === "SAKIT") return "🤒";
  if (jenis === "DINAS") return "🧳";
  return "📩";
}

function escapeHtml(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isGuruOrTendik(user: {
  id_user?: unknown;
  peran?: unknown;
  kelas_jabatan?: unknown;
}): boolean {
  const p = String(user?.peran || "").trim().toUpperCase();
  const idU = String(user?.id_user || "").trim().toUpperCase();
  const kj = String(user?.kelas_jabatan || "").trim().toUpperCase();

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

async function deleteTelegramMessage(chatId: string, messageId: number) {
  if (!TELEGRAM_BOT_TOKEN || !chatId || !messageId) return;
  try {
    await fetch(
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
  } catch (_) {}
}

async function sendAdminMessage(chatId: string, text: string): Promise<number | null> {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return null;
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
        }),
      }
    );
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.ok !== true) {
      console.error("TG_ALERT_ERR:", chatId, JSON.stringify(json));
      return null;
    }
    return json?.result?.message_id ? Number(json.result.message_id) : null;
  } catch (err) {
    console.error("TG_ALERT_ERR:", chatId, err);
    return null;
  }
}

async function upsertAdminQueueBoard(forceReposition = false) {
  if (!TELEGRAM_BOT_TOKEN || ADMIN_CHAT_IDS.length === 0) return;

  const { data: leaves } = await supabase
    .from("izin_sakit")
    .select("id, id_user, jenis, alasan, tanggal_mulai, tanggal_selesai")
    .eq("status", "PENDING")
    .order("id", { ascending: true })
    .limit(20);

  const queue = leaves || [];
  let text = "";
  let replyMarkup: Record<string, unknown>;

  if (queue.length === 0) {
    text =
      `📭 <b>Antrian Persetujuan Izin/Sakit/Dinas Kosong</b>\n\n` +
      `Tidak ada pengajuan PENDING saat ini.`;
    replyMarkup = {
      inline_keyboard: [[{ text: "🔄 Refresh", callback_data: "q_list:0" }]],
    };
  } else {
    const ids = [...new Set(queue.map((l) => String(l.id_user)))];
    const { data: users } = await supabase
      .from("users")
      .select("id_user, nama, kelas_jabatan")
      .in("id_user", ids);

    const userMap = new Map((users || []).map((u) => [String(u.id_user), u]));

    const lines = queue.slice(0, 10).map((item, idx) => {
      const u = userMap.get(String(item.id_user));
      const jenis = normalizeLeaveJenis(`${item.jenis || ""} ${item.alasan || ""}`);
      const icon = getLeaveIcon(jenis);
      const nama = escapeHtml(u?.nama || String(item.id_user));
      const kelas = escapeHtml(u?.kelas_jabatan || "-");
      const alasan = escapeHtml(String(item.alasan || "-").slice(0, 32));
      const tglInfo =
        item.tanggal_mulai &&
        item.tanggal_selesai &&
        item.tanggal_mulai !== item.tanggal_selesai
          ? ` [${escapeHtml(item.tanggal_mulai)}..${escapeHtml(item.tanggal_selesai)}]`
          : "";
      return `• <b>${idx + 1}.</b> ${icon} <b>${nama}</b> (${kelas})${tglInfo} — <i>${alasan}</i>`;
    });

    const extra =
      queue.length > 10 ? `\n<i>+${queue.length - 10} pengajuan lainnya</i>` : "";

    text =
      `🗂️ <b>Antrian Persetujuan (${queue.length} menunggu)</b>\n\n` +
      lines.join("\n") +
      extra +
      `\n\n<i>Klik <b>Review</b> untuk memproses satu per satu.</i>`;

    replyMarkup = {
      inline_keyboard: [
        [
          { text: "🔍 Review", callback_data: `q_review:${queue[0].id}` },
          { text: "🔄 Refresh", callback_data: "q_list:0" },
        ],
      ],
    };
  }

  await Promise.allSettled(
    ADMIN_CHAT_IDS.map(async (adminId) => {
      const { data: qRow } = await supabase
        .from(QUEUE_MSG_TABLE)
        .select("queue_message_id")
        .eq("admin_chat_id", adminId)
        .maybeSingle();

      const existingMsgId = Number(qRow?.queue_message_id || 0);

      // Jika forceReposition (ada pengajuan baru), hapus papan lama agar papan baru muncul paling bawah
      if (forceReposition && existingMsgId > 0) {
        await deleteTelegramMessage(adminId, existingMsgId);
      } else if (existingMsgId > 0) {
        const editRes = await fetch(
          `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: adminId,
              message_id: existingMsgId,
              text,
              parse_mode: "HTML",
              reply_markup: replyMarkup,
            }),
          }
        );
        const editJson = await editRes.json().catch(() => null);
        if (editRes.ok && editJson?.ok === true) return;
      }

      const sendRes = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: adminId,
            text,
            parse_mode: "HTML",
            reply_markup: replyMarkup,
          }),
        }
      );
      const sendJson = await sendRes.json().catch(() => null);
      const newMsgId = Number(sendJson?.result?.message_id || 0);
      if (sendRes.ok && sendJson?.ok === true && newMsgId > 0) {
        await supabase.from(QUEUE_MSG_TABLE).upsert(
          {
            admin_chat_id: adminId,
            queue_message_id: newMsgId,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "admin_chat_id" }
        );
      }
    })
  );
}

// Selaras dengan notifyAdminsNewLeave di telegram-webhook + CC senyap Kepsek untuk Guru/Tendik
async function notifyAdminsNewLeave(params: {
  leaveId: number;
  nama: string;
  kelasJabatan: string;
  jenis: LeaveJenis;
  tanggalMulai: string;
  tanggalSelesai: string;
  alasan: string;
  isGuru: boolean;
}) {
  if (!TELEGRAM_BOT_TOKEN) return;

  const icon = getLeaveIcon(params.jenis);
  const tglLabel =
    params.tanggalMulai === params.tanggalSelesai
      ? params.tanggalMulai
      : `${params.tanggalMulai} s/d ${params.tanggalSelesai}`;

  const alertText =
    `${icon} <b>Pengajuan ${params.jenis} Baru [WEB]</b>\n` +
    `• <b>Nama:</b> ${escapeHtml(params.nama)} (${escapeHtml(params.kelasJabatan)})\n` +
    `• <b>Tanggal:</b> ${escapeHtml(tglLabel)}\n` +
    `• <b>Alasan:</b> ${escapeHtml(params.alasan || "-")}\n` +
    `<i>Papan /antrian telah diperbarui di bawah.</i>`;

  if (ADMIN_CHAT_IDS.length > 0) {
    await Promise.allSettled(
      ADMIN_CHAT_IDS.map((adminId) => sendAdminMessage(adminId, alertText))
    );
    await upsertAdminQueueBoard(true);
  }

  // CC senyap khusus pengajuan Guru/Tendik ke Kepala Sekolah (tanpa tombol antrian)
  if (params.isGuru && KEPSEK_TELEGRAM_CHAT_ID) {
    const kepsekText =
      `${icon} <b>Pengajuan ${params.jenis} Baru [WEB]</b>\n` +
      `• <b>Nama:</b> ${escapeHtml(params.nama)} (${escapeHtml(params.kelasJabatan)})\n` +
      `• <b>Tanggal:</b> ${escapeHtml(tglLabel)}\n` +
      `• <b>Alasan:</b> ${escapeHtml(params.alasan || "-")}\n` +
      `<i>Status: Menunggu verifikasi operator sekolah.</i>`;

    const kepsekMsgId = await sendAdminMessage(KEPSEK_TELEGRAM_CHAT_ID, kepsekText);
    if (kepsekMsgId) {
      await supabase
        .from("izin_sakit")
        .update({ kepsek_message_id: kepsekMsgId })
        .eq("id", params.leaveId);
    }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  try {
    const body = await req.json();

    // Honeypot anti-bot
    if (String(body.website || "").trim()) {
      return new Response(
        JSON.stringify({ ok: true, message: "Pengajuan terkirim." }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    const idUser = String(body.id_user || "").trim().toUpperCase();
    const jenis: LeaveJenis = normalizeLeaveJenis(
      body.jenis || body.status || "IZIN"
    );
    const keterangan = String(body.keterangan || "").trim();

    if (!idUser || keterangan.length < 3) {
      return new Response(
        JSON.stringify({
          ok: false,
          message: "ID pengguna dan alasan (minimal 3 karakter) wajib diisi.",
        }),
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const { data: userRow, error: userErr } = await supabase
      .from("users")
      .select("id_user, nama, kelas_jabatan, peran, tanggal_lahir")
      .ilike("id_user", idUser)
      .maybeSingle();

    if (userErr || !userRow) {
      return new Response(
        JSON.stringify({
          ok: false,
          message: `Pengguna "${idUser}" tidak ditemukan.`,
        }),
        { status: 404, headers: CORS_HEADERS }
      );
    }

    // Verifikasi Tanggal Lahir (dengan fallback jika data sekolah masih kosong)
    const dbDobRaw = String(userRow.tanggal_lahir || "").trim();
    const dbDob = dbDobRaw ? normalizeDateIso(dbDobRaw, "").slice(0, 10) : "";

    if (dbDob) {
      const inputDobRaw = String(body.tanggal_lahir || "").trim();
      const inputDob = inputDobRaw ? normalizeDateIso(inputDobRaw, "").slice(0, 10) : "";

      if (!inputDob) {
        return new Response(
          JSON.stringify({
            ok: false,
            code: "DOB_REQUIRED",
            message: "Tanggal lahir wajib diisi untuk verifikasi.",
          }),
          { status: 400, headers: CORS_HEADERS }
        );
      }

      if (inputDob !== dbDob) {
        return new Response(
          JSON.stringify({
            ok: false,
            code: "DOB_MISMATCH",
            message: "Tanggal lahir tidak cocok dengan data sekolah.",
          }),
          { status: 403, headers: CORS_HEADERS }
        );
      }
    }

    const isGuru = isGuruOrTendik(userRow);

    // Pembatasan peran: DINAS hanya boleh untuk Guru / Tendik
    if (jenis === "DINAS" && !isGuru) {
      return new Response(
        JSON.stringify({
          ok: false,
          code: "FORBIDDEN_LEAVE_TYPE",
          message:
            "Jenis pengajuan DINAS hanya tersedia untuk Guru / Tendik. Orang tua/siswa hanya dapat mengajukan IZIN atau SAKIT.",
        }),
        { status: 403, headers: CORS_HEADERS }
      );
    }

    const today = getTodayWib();
    const tanggalMulai = normalizeDateIso(body.tanggal_mulai, today);
    const tanggalSelesai = normalizeDateIso(
      body.tanggal_selesai,
      tanggalMulai
    );
    const canonicalId = String(userRow.id_user || idUser).trim();

    // Cegah pengajuan ganda jika sudah ada PENDING / APPROVED pada rentang yang tumpang tindih
    const { data: existingLeave, error: existErr } = await supabase
      .from("izin_sakit")
      .select("id, status, jenis")
      .ilike("id_user", canonicalId)
      .lte("tanggal_mulai", tanggalSelesai)
      .gte("tanggal_selesai", tanggalMulai)
      .in("status", ["PENDING", "APPROVED", "DISETUJUI"])
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!existErr && existingLeave) {
      const existingStatus = String(existingLeave.status || "").toUpperCase();
      return new Response(
        JSON.stringify({
          ok: false,
          leave_id: existingLeave.id,
          status: existingStatus,
          message:
            existingStatus === "PENDING"
              ? `Pengajuan ${existingLeave.jenis} pada tanggal tersebut sudah ada dan menunggu konfirmasi operator (Ref #${existingLeave.id}).`
              : `Pengajuan ${existingLeave.jenis} pada tanggal tersebut sudah diterima (Ref #${existingLeave.id}).`,
        }),
        { status: 409, headers: CORS_HEADERS }
      );
    }

    // Simpan langsung ke izin_sakit berstatus PENDING (tanpa insert ke scan_logs)
    const { data: leaveRow, error: leaveErr } = await supabase
      .from("izin_sakit")
      .insert({
        id_user: canonicalId,
        jenis,
        tanggal_mulai: tanggalMulai,
        tanggal_selesai: tanggalSelesai,
        alasan: keterangan,
        status: "PENDING",
      })
      .select("id")
      .single();

    if (leaveErr || !leaveRow) {
      return new Response(
        JSON.stringify({
          ok: false,
          message: `Gagal menyimpan pengajuan: ${leaveErr?.message || "unknown"}`,
        }),
        { status: 500, headers: CORS_HEADERS }
      );
    }

    const leaveId = Number(leaveRow.id);

    // Kirim notifikasi pengajuan baru ke admin (+ CC senyap Kepsek jika Guru/Tendik)
    await notifyAdminsNewLeave({
      leaveId,
      nama: String(userRow.nama || canonicalId),
      kelasJabatan: String(userRow.kelas_jabatan || "-"),
      jenis,
      tanggalMulai,
      tanggalSelesai,
      alasan: keterangan,
      isGuru,
    });

    return new Response(
      JSON.stringify({
        ok: true,
        leave_id: leaveId,
        jenis,
        tanggal_mulai: tanggalMulai,
        tanggal_selesai: tanggalSelesai,
        role: isGuru ? "GURU" : "SISWA",
        status: "PENDING",
        message: "Pengajuan terkirim dan masuk antrian konfirmasi operator sekolah.",
      }),
      { status: 200, headers: CORS_HEADERS }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      }),
      { status: 500, headers: CORS_HEADERS }
    );
  }
});
// tes auto deploy
