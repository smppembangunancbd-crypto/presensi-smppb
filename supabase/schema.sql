-- ============================================================================
-- SCHEMA DATABASE SISTEM PRESENSI DIGITAL SMP PEMBANGUNAN
-- (Sesuai struktur asli Supabase per 29 Desember 2026)
-- ============================================================================

-- 1. Data Master Pengguna (Siswa, Guru, Tendik, Kepsek)
CREATE TABLE IF NOT EXISTS public.users (
  id_user text PRIMARY KEY NOT NULL,
  peran text,
  nama text NOT NULL,
  kelas_jabatan text,
  no_wa text,
  status_aktif text DEFAULT 'Aktif'::text,
  face_descriptor jsonb,
  telegram_chat_id text,
  telegram_chat_id_2 text
);

-- View: users_public (untuk akses publik tanpa data sensitif)
CREATE OR REPLACE VIEW public.users_public AS
SELECT
  id_user,
  nama,
  kelas_jabatan,
  face_descriptor
FROM public.users;

-- 2. Riwayat Scan Masuk / Pulang
CREATE TABLE IF NOT EXISTS public.scan_logs (
  id bigint PRIMARY KEY NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  id_user text NOT NULL,
  mode text DEFAULT 'IN'::text,
  metode text DEFAULT 'QR Scanner'::text,
  tg_push_status text DEFAULT 'PENDING'::text,
  gsheet_status text DEFAULT 'PENDING'::text,
  alasan text,
  status_kehadiran text,
  keterangan text
);

-- 3. Pengajuan Izin / Sakit / Dinas
CREATE TABLE IF NOT EXISTS public.izin_sakit (
  id bigserial PRIMARY KEY NOT NULL,
  id_user text NOT NULL,
  jenis text NOT NULL,
  tanggal_mulai date NOT NULL,
  tanggal_selesai date NOT NULL,
  alasan text NOT NULL DEFAULT ''::text,
  bukti_url text,
  status text NOT NULL DEFAULT 'PENDING'::text,
  catatan_admin text,
  approved_by text,
  approved_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  kepsek_message_id bigint
);

-- 4. Cache Jadwal Harian
CREATE TABLE IF NOT EXISTS public.jadwal_harian (
  id uuid PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  tanggal date NOT NULL,
  target_key text NOT NULL,
  jam_masuk text NOT NULL DEFAULT '07:00'::text,
  toleransi integer NOT NULL DEFAULT 15,
  jam_pulang text NOT NULL DEFAULT '13:30'::text,
  status_hari text NOT NULL DEFAULT 'Aktif'::text,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  is_pulang_awal boolean DEFAULT false,
  alasan_pulang_awal text DEFAULT ''::text,
  UNIQUE(tanggal, target_key)
);

-- 5. Langganan Web Push (VAPID)
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id bigserial PRIMARY KEY NOT NULL,
  id_user text NOT NULL,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  user_agent text,
  created_at timestamp with time zone DEFAULT now()
);

-- 6. Cache Rekap Bulanan
CREATE TABLE IF NOT EXISTS public.rekap_bulanan (
  id bigint PRIMARY KEY NOT NULL,
  id_user text NOT NULL,
  bulan text NOT NULL,
  hadir integer NOT NULL DEFAULT 0,
  sakit integer NOT NULL DEFAULT 0,
  izin integer NOT NULL DEFAULT 0,
  dinas integer NOT NULL DEFAULT 0,
  alpa integer NOT NULL DEFAULT 0,
  hari_efektif integer NOT NULL DEFAULT 0,
  persentase numeric NOT NULL DEFAULT 0,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  rincian_harian jsonb DEFAULT '{}'::jsonb,
  terlambat integer DEFAULT 0,
  UNIQUE(id_user, bulan)
);

-- 7. Pelacak Pesan Papan /antrian Operator di Telegram
CREATE TABLE IF NOT EXISTS public.admin_queue_messages (
  admin_chat_id text PRIMARY KEY NOT NULL,
  queue_message_id bigint NOT NULL,
  review_message_id bigint,
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

-- 8. Antrian Retry Broadcast Gagal
CREATE TABLE IF NOT EXISTS public.broadcast_retry_batches (
  id bigserial PRIMARY KEY NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now()
);

-- ============================================================================
-- 4 TABEL BARU: MENU JAM OPERASIONAL (PENGGANTI GOOGLE SHEETS)
-- ============================================================================

-- 9. Jadwal Rutin Mingguan (Senin-Minggu per Peran / Guru)
CREATE TABLE IF NOT EXISTS public.jadwal_mingguan (
  id bigserial PRIMARY KEY NOT NULL,
  target_key text NOT NULL,
  hari integer NOT NULL CHECK (hari BETWEEN 1 AND 7),
  status_hari text NOT NULL DEFAULT 'Aktif'::text,
  jam_masuk text NOT NULL DEFAULT '07:00'::text,
  toleransi integer NOT NULL DEFAULT 0,
  jam_pulang text NOT NULL DEFAULT '14:00'::text,
  updated_at timestamp with time zone DEFAULT now(),
  UNIQUE(target_key, hari)
);

-- 10. Tanggal Merah / Hari Libur Nasional
CREATE TABLE IF NOT EXISTS public.hari_libur (
  id bigserial PRIMARY KEY NOT NULL,
  tanggal date NOT NULL UNIQUE,
  keterangan text NOT NULL,
  created_at timestamp with time zone DEFAULT now()
);

-- 11. Hari Tidak Efektif (Rentang Tanggal & Target)
CREATE TABLE IF NOT EXISTS public.hari_tidak_efektif (
  id bigserial PRIMARY KEY NOT NULL,
  tanggal_mulai date NOT NULL,
  tanggal_selesai date NOT NULL,
  target text[] NOT NULL DEFAULT ARRAY['SEMUA'::text],
  keterangan text NOT NULL,
  created_at timestamp with time zone DEFAULT now()
);

-- 12. Jadwal Pulang Lebih Awal
CREATE TABLE IF NOT EXISTS public.jadwal_pulang_awal (
  id bigserial PRIMARY KEY NOT NULL,
  tanggal date NOT NULL,
  target_key text NOT NULL DEFAULT 'SISWA'::text,
  jam_pulang text NOT NULL,
  alasan text NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  UNIQUE(tanggal, target_key)
);
