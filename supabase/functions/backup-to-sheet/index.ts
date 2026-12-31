// Format baris persis sesuai tabel Log Harian & tab "presensi"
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
