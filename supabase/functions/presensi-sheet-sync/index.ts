import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

// Antrean / Lock di memori agar request bersamaan untuk (tanggal + id_user) tidak balapan append
const processingLocks = new Map<string, Promise<any>>();

async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = processingLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  processingLocks.set(key, prev.then(() => next));

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (processingLocks.get(key) === next) {
      processingLocks.delete(key);
    }
  }
}

// Helper mengubah PEM private key ke CryptoKey WebCrypto
async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const cleanPem = pem
    .replace(/\\n/g, "\n")
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s+/g, "");
  const binaryDer = Uint8Array.from(atob(cleanPem), (c) => c.charCodeAt(0));
  return await crypto.subtle.importKey(
    "pkcs8",
    binaryDer.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

// Helper Base64URL
function base64Url(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  bytes.forEach((b) => (binary += String.fromCharCode(b)));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Ambil Access Token dari Google OAuth2 via Service Account JWT
async function getGoogleAccessToken(email: string, privateKeyPem: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: email,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: "https://oauth2.googleapis.com/token",
      exp: now + 3600,
      iat: now,
    })
  );

  const key = await importPrivateKey(privateKeyPem);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${header}.${claim}`)
  );

  const jwt = `${header}.${claim}.${base64Url(new Uint8Array(signature))}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(`Gagal ambil token Google: ${JSON.stringify(data)}`);
  return data.access_token;
}

// Helper ambil NAMA & PERAN/KELAS dari tabel master Supabase
async function lookupUserFromSupabase(idUser: string): Promise<{ nama: string; peran: string; kelas: string }> {
  if (!idUser) return { nama: "", peran: "", kelas: "" };

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) return { nama: "", peran: "", kelas: "" };

  const MASTER_TABLE = "users";
  const ID_COLUMN = "id_user";

  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/${MASTER_TABLE}?${ID_COLUMN}=eq.${encodeURIComponent(idUser)}&select=id_user,nama,kelas_jabatan,peran&limit=1`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );
    const data = await res.json();
    console.log("LOOKUP USER RESULT:", idUser, JSON.stringify(data));
    if (Array.isArray(data) && data.length > 0) {
      const u = data[0];
      const kelas = u.kelas_jabatan ?? "-";
      const peran = u.peran ?? (/guru|staf|tendik|kepala/i.test(String(kelas)) ? "Guru" : "Siswa");
      return {
        nama: u.nama ?? "",
        peran,
        kelas,
      };
    }
  } catch (err) {
    console.error("Gagal lookup user:", String(err));
  }
  return { nama: "", peran: "", kelas: "" };
}

// Helper potong detik: "02:16:43" -> "02:16"
function formatJamTanpaDetik(val: any): string {
  const s = String(val ?? "").trim();
  if (!s || s === "-") return "-";
  const match = s.match(/^(\d{1,2}:\d{2})/);
  return match ? match[1] : s;
}

// Helper hapus tanggal/jam di kolom metode
function cleanMetode(val: any): string {
  const s = String(val ?? "").trim();
  if (!s) return "";
  return s.replace(/\s*[•·-]\s*\d{4}-\d{2}-\d{2}.*$/i, "").trim();
}

// Helper normalisasi tanggal: "2027-01-01", "01/01/2027", "1/1/2027" -> "2027-01-01"
function normTanggal(val: any): string {
  const s = String(val ?? "").trim();
  if (!s) return "";
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  return s;
}

// Helper update kolom gsheet_status di Supabase setelah sukses masuk Google Sheet
async function updateGsheetStatus(
  table: string,
  record: any,
  status: string = "SYNCED"
): Promise<void> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) return;

  let filter = "";
  if (record.id !== undefined && record.id !== null) {
    filter = `id=eq.${encodeURIComponent(String(record.id))}`;
  } else if (record.id_user && record.tanggal) {
    filter = `id_user=eq.${encodeURIComponent(String(record.id_user))}&tanggal=eq.${encodeURIComponent(String(record.tanggal))}`;
  } else {
    return;
  }

  let bodyPayload: Record<string, string> = {};
  if (table === "scan_logs") {
    const isOut = String(record.mode || "").toUpperCase() === "OUT";
    bodyPayload = isOut
      ? { gsheet_status_pulang: status }
      : { gsheet_status_masuk: status };
  } else {
    bodyPayload = { gsheet_status: status };
  }

  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/${table}?${filter}`, {
      method: "PATCH",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(bodyPayload),
    });
    if (!res.ok) console.error("Gagal update gsheet_status:", await res.text());
  } catch (err) {
    console.error("Error updateGsheetStatus:", String(err));
  }
}

serve(async (req) => {
  // Handle CORS preflight dari browser
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const email = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_EMAIL")!;
    const privateKey = Deno.env.get("GOOGLE_PRIVATE_KEY")!;
    const sheetId = Deno.env.get("GOOGLE_SHEET_ID")!;

    // =========================================================================
    // 1. METODE GET -> DETEKSI & BACA ARSIP SHEET "presensi*" (FUNGSI 1)
    // =========================================================================
    if (req.method === "GET") {
      const url = new URL(req.url);
      const action = url.searchParams.get("action") || "list";
      const sheetName = url.searchParams.get("sheet") || "";

      const token = await getGoogleAccessToken(email, privateKey);

      if (action === "list") {
        const metaRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets.properties.title`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const meta = await metaRes.json();
        if (!metaRes.ok) throw new Error(JSON.stringify(meta));

        const sheets: string[] = (meta.sheets || [])
          .map((s: any) => String(s.properties?.title || ""))
          .filter((title: string) => title.toLowerCase().startsWith("presensi"))
          .sort((a: string, b: string) => {
            if (a.toLowerCase() === "presensi") return -1;
            if (b.toLowerCase() === "presensi") return 1;
            return b.localeCompare(a);
          });

        return new Response(JSON.stringify({ success: true, sheets }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 200,
        });
      }

      if (!sheetName.toLowerCase().startsWith("presensi")) {
        return new Response(
          JSON.stringify({ success: false, error: "Nama sheet harus diawali 'presensi'" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
        );
      }

      const range = encodeURIComponent(`${sheetName}!A:I`);
      const valuesRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const valuesJson = await valuesRes.json();
      if (!valuesRes.ok) throw new Error(JSON.stringify(valuesJson));

      const rows: string[][] = valuesJson.values || [];
      const data = [];
      for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        if (!row[0] && !row[1]) continue;

        data.push({
          tanggal: row[0] ?? "",
          id_user: String(row[1] ?? ""),
          nama: row[2] ?? "",
          peran: String(row[3] ?? "-").trim(),
          kelas_jabatan: String(row[4] ?? "-").trim(),
          jam_masuk: formatJamTanpaDetik(row[5]),
          jam_pulang: formatJamTanpaDetik(row[6]),
          status: row[7] ?? "",
          metode: cleanMetode(row[8]),
        });
      }

      return new Response(JSON.stringify({ success: true, sheet: sheetName, data }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    // =========================================================================
    // 2. METODE POST -> WEBHOOK SYNC KE TAB "presensi" (FUNGSI 2)
    // =========================================================================
    if (req.method === "POST") {
      const payload = await req.json();
      const eventType = String(payload.type || "").toUpperCase();
      const table = payload.table || "unknown";
      const r = payload.record || {};

      // Abaikan DELETE agar riwayat di Google Sheet tetap aman
      if (eventType === "DELETE") {
        console.log("DIABAIKAN: Event DELETE pada tabel", table);
        return new Response(
          JSON.stringify({ ignored: true, reason: "delete_event_preserved_in_sheet", table }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
        );
      }

      // Cegah looping & double-trigger webhook:
      if (eventType === "UPDATE") {
        const oldRec = payload.old_record || {};
        if (table === "scan_logs") {
          const isOut = String(r.mode || "").toUpperCase() === "OUT";
          const col = isOut ? "gsheet_status_pulang" : "gsheet_status_masuk";
          if (
            String(r[col] ?? "").toUpperCase() === "SYNCED" &&
            String(oldRec[col] ?? "").toUpperCase() !== "SYNCED"
          ) {
            return new Response(
              JSON.stringify({ ignored: true, reason: `${col}_already_synced` }),
              { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
            );
          }
        }
        // Untuk scan_logs, abaikan UPDATE yang hanya mengubah tg_push_status / updated_at
        if (table === "scan_logs" && Object.keys(oldRec).length > 0) {
          const sameCore =
            String(r.jam_masuk ?? "") === String(oldRec.jam_masuk ?? "") &&
            String(r.jam_pulang ?? "") === String(oldRec.jam_pulang ?? "") &&
            String(r.status_kehadiran ?? "") === String(oldRec.status_kehadiran ?? "") &&
            String(r.metode ?? "") === String(oldRec.metode ?? "");
          if (sameCore) {
            return new Response(
              JSON.stringify({ ignored: true, reason: "no_core_change_in_scan_logs" }),
              { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
            );
          }
        }
      }

      console.log("RECORD:", eventType, table, JSON.stringify(r));

      let row: (string | number)[] = [];

      if (table === "scan_logs") {
        const idUser = String(r.id_user ?? r.id ?? "").trim();
        let namaUser = r.nama ?? "";
        let kelasVal = r.kelas_jabatan ?? r.peran_kelas ?? r.kelas ?? "";
        let peranVal = r.peran ?? "";

        if ((!namaUser || !peranVal || !kelasVal) && idUser) {
          const found = await lookupUserFromSupabase(idUser);
          if (!namaUser) namaUser = found.nama;
          if (!peranVal) peranVal = found.peran;
          if (!kelasVal) kelasVal = found.kelas;
        }
        if (!peranVal) {
          peranVal = /guru|staf|tendik|kepala/i.test(String(kelasVal)) ? "Guru" : "Siswa";
        }

        row = [
          normTanggal(r.tanggal ?? ""),
          idUser,
          namaUser,
          peranVal || "-",
          kelasVal || "-",
          formatJamTanpaDetik(r.jam_masuk ?? r.masuk),
          formatJamTanpaDetik(r.jam_pulang ?? r.pulang),
          r.status_kehadiran ?? r.status ?? "HADIR",
          cleanMetode(r.metode ?? "QR Scanner"),
        ];
      } else if (table === "izin_sakit") {
        const statusApproval = String(
          r.status_persetujuan ??
            r.status_approval ??
            r.status_verifikasi ??
            r.verifikasi ??
            r.is_approved ??
            r.status ??
            ""
        )
          .trim()
          .toUpperCase();

        const isApproved = [
          "DISETUJUI",
          "APPROVED",
          "ACC",
          "SETUJU",
          "TERIMA",
          "DITERIMA",
          "VERIFIED",
          "DIVERIFIKASI",
          "TRUE",
          "1",
        ].includes(statusApproval);

        if (!isApproved) {
          console.log("DIABAIKAN: izin_sakit belum disetujui. Status:", statusApproval);
          return new Response(
            JSON.stringify({ ignored: true, reason: "belum_disetujui", status: statusApproval }),
            { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
          );
        }

        const idUser = String(r.id_user ?? r.id ?? "").trim();
        let namaUser = r.nama ?? r.nama_lengkap ?? "";
        let peranVal = r.peran ?? "";
        let kelasVal = r.kelas_jabatan ?? r.peran_kelas ?? r.kelas ?? "";

        if ((!namaUser || !peranVal || !kelasVal) && idUser) {
          const found = await lookupUserFromSupabase(idUser);
          if (!namaUser) namaUser = found.nama;
          if (!peranVal) peranVal = found.peran;
          if (!kelasVal) kelasVal = found.kelas;
        }
        if (!peranVal) {
          peranVal = /guru|staf|tendik|kepala/i.test(String(kelasVal)) ? "Guru" : "Siswa";
        }

        row = [
          normTanggal(r.tanggal ?? r.tgl_mulai ?? r.tanggal_mulai ?? r.tgl ?? ""),
          idUser,
          namaUser,
          peranVal || "-",
          kelasVal || "-",
          "-",
          "-",
          (r.jenis ?? r.tipe ?? "IZIN").toUpperCase(),
          "Izin/Sakit/Dinas",
        ];
      } else {
        return new Response(JSON.stringify({ ignored: true, table }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 200,
        });
      }

      const tanggalNorm = normTanggal(row[0]);
      const idNorm = String(row[1] ?? "").trim();
      const lockKey = `${table}:${tanggalNorm}:${idNorm}`;

      // Gunakan lock agar webhook yang datang bersamaan diproses satu per satu
      const syncResponse = await withKeyLock(lockKey, async () => {
        const token = await getGoogleAccessToken(email, privateKey);

        // Ambil semua data A:E untuk cek duplikat sekaligus fallback nama/peran/kelas
        const checkRange = encodeURIComponent("presensi!A:E");
        const getRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${checkRange}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const existing = await getRes.json();
        const rows: string[][] = existing.values || [];

        // Fallback khusus izin_sakit jika nama/peran/kelas masih kosong
        if (table === "izin_sakit" && idNorm && (!row[2] || !row[3] || !row[4])) {
          for (let i = rows.length - 1; i > 0; i--) {
            const prevRow = rows[i];
            if (String(prevRow[1] ?? "").trim() === idNorm) {
              if (!row[2] && prevRow[2]) row[2] = prevRow[2];
              if (!row[3] && prevRow[3]) row[3] = prevRow[3];
              if (!row[4] && prevRow[4]) row[4] = prevRow[4];
              if (row[2] && row[3] && row[4]) break;
            }
          }
        }

        // Cari baris yang sudah ada berdasarkan TANGGAL + ID
        const rowIndex = rows.findIndex(
          (existingRow, idx) =>
            idx > 0 &&
            normTanggal(existingRow[0]) === tanggalNorm &&
            String(existingRow[1] ?? "").trim() === idNorm
        );

        if (rowIndex !== -1) {
          // UPDATE baris yang sudah ada
          const sheetRowNumber = rowIndex + 1;
          const updateRange = encodeURIComponent(`presensi!A${sheetRowNumber}:I${sheetRowNumber}`);
          const sheetsRes = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${updateRange}?valueInputOption=RAW`,
            {
              method: "PUT",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ values: [row] }),
            }
          );
          const result = await sheetsRes.json();
          if (!sheetsRes.ok) throw new Error(JSON.stringify(result));

          await updateGsheetStatus(table, r, "SYNCED");
          return { success: true, mode: "update", row: sheetRowNumber, result };
        } else {
          // APPEND baris baru
          const appendRange = encodeURIComponent("presensi!A:I");
          const sheetsRes = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${appendRange}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ values: [row] }),
            }
          );
          const result = await sheetsRes.json();
          if (!sheetsRes.ok) throw new Error(JSON.stringify(result));

          await updateGsheetStatus(table, r, "SYNCED");
          return { success: true, mode: "append", result };
        }
      });

      return new Response(JSON.stringify(syncResponse), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 405,
    });
  } catch (err) {
    console.error("ERROR:", String(err));
    return new Response(JSON.stringify({ success: false, error: String(err) }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});
