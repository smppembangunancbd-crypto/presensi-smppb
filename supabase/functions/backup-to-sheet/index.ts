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

serve(async (req) => {
  try {
    const payload = await req.json();
    const table = payload.table || "unknown";
    const r = payload.record || {};

    const email = Deno.env.get("GOOGLE_SERVICE_ACCOUNT_EMAIL")!;
    const privateKey = Deno.env.get("GOOGLE_PRIVATE_KEY")!;
    const sheetId = Deno.env.get("GOOGLE_SHEET_ID")!;

    const token = await getGoogleAccessToken(email, privateKey);

    // Format baris persis 8 kolom sesuai tabel Log Harian & tab "presensi"
    // Kolom: TANGGAL | ID | NAMA | PERAN / KELAS | MASUK | PULANG | STATUS | METODE
    let row: (string | number)[] = [];

    if (table === "scan_log") {
      row = [
        r.tanggal ?? "",
        r.id_user ?? r.id ?? "",
        r.nama ?? "",
        r.kelas_jabatan ?? r.peran_kelas ?? "",
        r.jam_masuk ?? r.masuk ?? "-",
        r.jam_pulang ?? r.pulang ?? "-",
        r.status ?? "HADIR",
        r.metode ?? "QR Scanner",
      ];
    } else if (table === "izin_sakit") {
      row = [
        r.tanggal ?? "",
        r.id_user ?? r.id ?? "",
        r.nama ?? "",
        r.kelas_jabatan ?? r.peran_kelas ?? "",
        "-",
        "-",
        (r.jenis ?? r.status ?? "IZIN").toUpperCase(),
        "Izin/Sakit",
      ];
    } else {
      return new Response(JSON.stringify({ ignored: true, table }), { status: 200 });
    }

    const range = encodeURIComponent("presensi!A:H");
    const sheetsRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}:append?valueInputOption=USER_ENTERED`,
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

    return new Response(JSON.stringify({ success: true, table, result }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  } catch (err) {
    return new Response(JSON.stringify({ success: false, error: String(err) }), {
      headers: { "Content-Type": "application/json" },
      status: 500,
    });
  }
});
tes
