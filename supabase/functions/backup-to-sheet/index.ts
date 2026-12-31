import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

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
async function lookupUserFromSupabase(idUser: string): Promise<{ nama: string; peranKelas: string }> {
  if (!idUser) return { nama: "", peranKelas: "" };

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) return { nama: "", peranKelas: "" };

  // PASTIKAN nama tabel master Anda benar (ganti "users" jika di sidebar Table Editor namanya berbeda)
  const MASTER_TABLE = "users";
  // SUDAH DISESUAIKAN dengan screenshot: kolom primary key-nya adalah id_user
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
      return {
        nama: u.nama ?? "",
        peranKelas: u.kelas_jabatan ?? u.peran ?? "",
      };
    }
  } catch (err) {
    console.error("Gagal lookup user:", String(err));
  }
  return { nama: "", peranKelas: "" };
}

serve(async (req) => {
  try {
    const payload = await req.json();
    const table = payload.table || "unknown";
    const r = payload.record || {};

    console.log("RECORD:", table, JSON.stringify(r));

    const email = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_EMAIL")!;
    const privateKey = Deno.env.get("GOOGLE_PRIVATE_KEY")!;
    const sheetId = Deno.env.get("GOOGLE_SHEET_ID")!;

    let row: (string | number)[] = [];

    if (table === "scan_logs") {
      row = [
        r.tanggal ?? "",
        r.id_user ?? r.id ?? "",
        r.nama ?? "",
        r.kelas_jabatan ?? r.peran_kelas ?? "",
        r.jam_masuk ?? r.masuk ?? "-",
        r.jam_pulang ?? r.pulang ?? "-",
        r.status_kehadiran ?? r.status ?? "HADIR",
        r.metode ?? "QR Scanner",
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
          { headers: { "Content-Type": "application/json" }, status: 200 }
        );
      }

      const idUser = String(r.id_user ?? r.id ?? "");
      let namaUser = r.nama ?? r.nama_lengkap ?? "";
      let peranKelas = r.kelas_jabatan ?? r.peran_kelas ?? r.kelas ?? "";

      // Ambil dari tabel master Supabase menggunakan id_user
      if ((!namaUser || !peranKelas) && idUser) {
        const found = await lookupUserFromSupabase(idUser);
        if (!namaUser) namaUser = found.nama;
        if (!peranKelas) peranKelas = found.peranKelas;
      }

      row = [
        r.tanggal ?? r.tgl_mulai ?? r.tanggal_mulai ?? r.tgl ?? "",
        idUser,
        namaUser,
        peranKelas,
        "-",
        "-",
        (r.jenis ?? r.tipe ?? "IZIN").toUpperCase(),
        "Izin/Sakit/Dinas",
      ];
    } else {
      return new Response(JSON.stringify({ ignored: true, table }), { status: 200 });
    }

    const token = await getGoogleAccessToken(email, privateKey);

    // Ambil semua data A:D untuk cek duplikat sekaligus fallback nama
    const checkRange = encodeURIComponent("presensi!A:D");
    const getRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${checkRange}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const existing = await getRes.json();
    const rows: string[][] = existing.values || [];

    const tanggalVal = String(row[0]);
    const idVal = String(row[1]);

    // Fallback: jika izin_sakit & NAMA atau PERAN/KELAS masih kosong, ambil dari baris sebelumnya di Sheet
    if (table === "izin_sakit" && idVal && (!row[2] || !row[3])) {
      for (let i = rows.length - 1; i > 0; i--) {
        const prevRow = rows[i];
        if (String(prevRow[1] ?? "") === idVal) {
          if (!row[2] && prevRow[2]) row[2] = prevRow[2];
          if (!row[3] && prevRow[3]) row[3] = prevRow[3];
          if (row[2] && row[3]) break;
        }
      }
      console.log("HASIL FALLBACK SHEET:", JSON.stringify({ id: idVal, nama: row[2], peranKelas: row[3] }));
    }

    // Cari nomor baris (index + 1 karena baris Google Sheet mulai dari 1)
    const rowIndex = rows.findIndex(
      (existingRow, idx) =>
        idx > 0 && String(existingRow[0]) === tanggalVal && String(existingRow[1]) === idVal
    );

    if (rowIndex !== -1) {
      // Baris sudah ada -> UPDATE baris tersebut
      const sheetRowNumber = rowIndex + 1;
      const updateRange = encodeURIComponent(`presensi!A${sheetRowNumber}:H${sheetRowNumber}`);
      const sheetsRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${updateRange}?valueInputOption=USER_ENTERED`,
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
      return new Response(
        JSON.stringify({ success: true, mode: "update", row: sheetRowNumber, result }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }
      );
    } else {
      // Baris belum ada -> APPEND baris baru
      const appendRange = encodeURIComponent("presensi!A:H");
      const sheetsRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${appendRange}:append?valueInputOption=USER_ENTERED`,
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
      return new Response(JSON.stringify({ success: true, mode: "append", result }), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      });
    }
  } catch (err) {
    console.error("ERROR:", String(err));
    return new Response(JSON.stringify({ success: false, error: String(err) }), {
      headers: { "Content-Type": "application/json" },
      status: 500,
    });
  }
});
