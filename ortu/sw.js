const DEFAULT_ORTU_URL = new URL("/ortu/", self.location.origin).toString();
const BROADCAST_CACHE_NAME = "smppb-broadcast-v1";
const BROADCAST_CACHE_KEY = "/__smppb_last_broadcast__";
const BROADCAST_CHANNEL_NAME = "smppb-push-channel";

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Izinkan semua push notification (Pengumuman, Izin, Sakit, Dinas, Presensi)
function shouldSavePushRecord(record) {
  return Boolean(record && record.body);
}

function normalizeOrtuTargetUrl(rawUrl, idUser) {
  const cleanId = String(idUser || "").trim();
  const base = new URL(DEFAULT_ORTU_URL);

  let parsed;
  try {
    parsed = new URL(rawUrl || DEFAULT_ORTU_URL, DEFAULT_ORTU_URL);
  } catch (_) {
    parsed = new URL(DEFAULT_ORTU_URL);
  }

  // Izinkan pindah ke domain resmi sekolah, selain itu kunci ke origin saat ini
  const allowedHosts = ["presensi.smppb.sch.id", base.host];
  if (!allowedHosts.includes(parsed.host)) {
    parsed.protocol = base.protocol;
    parsed.host = base.host;
  }

  if (!parsed.pathname.startsWith("/ortu")) {
    parsed.pathname = base.pathname;
  }

  if (cleanId && !parsed.searchParams.get("id")) {
    parsed.searchParams.set("id", cleanId);
  }

  return parsed.toString();
}

async function saveLastBroadcast(record) {
  if (!shouldSavePushRecord(record)) return;
  try {
    const cache = await caches.open(BROADCAST_CACHE_NAME);
    await cache.put(
      BROADCAST_CACHE_KEY,
      new Response(JSON.stringify(record), {
        headers: { "Content-Type": "application/json" },
      })
    );
  } catch (_) {}
}

async function broadcastToOpenClients(messageObj) {
  try {
    if ("BroadcastChannel" in self) {
      const bc = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      bc.postMessage(messageObj);
      bc.close();
    }
  } catch (_) {}

  const clientList = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });

  for (const client of clientList) {
    try {
      client.postMessage(messageObj);
    } catch (_) {}
  }
}

self.addEventListener("push", (event) => {
  let payload = {
    title: "Presensi SMP Pembangunan",
    body: "Terdapat pembaruan presensi terbaru.",
  };

  if (event.data) {
    try {
      payload = event.data.json();
    } catch (_) {
      payload.body = event.data.text();
    }
  }

  const nested =
    payload && typeof payload.data === "object" && payload.data !== null
      ? payload.data
      : {};

  const idUser =
    nested.id_user ||
    payload.id_user ||
    nested.idUser ||
    payload.idUser ||
    "";

  const source = nested.source || payload.source || "";
  const rawTargetUrl = payload.url || nested.url || DEFAULT_ORTU_URL;
  const targetUrl = normalizeOrtuTargetUrl(rawTargetUrl, idUser);
  const tag = nested.tag || payload.tag || `presensi-smppb-${Date.now()}`;
  const title = payload.title || "Presensi SMP Pembangunan";
  const body = payload.body || "Terdapat pembaruan presensi terbaru.";
  const receivedAt = new Date().toISOString();

  const record = {
    type: "PUSH_BROADCAST",
    source,
    title,
    body,
    tag,
    url: targetUrl,
    id_user: idUser || nested.id_user || "",
    received_at: receivedAt,
  };

  event.waitUntil(
    (async () => {
      // Pop-up notifikasi HP tetap muncul untuk semua push
      await self.registration.showNotification(title, {
        body,
        icon: "https://smppb.sch.id/favicon.ico",
        badge: "https://smppb.sch.id/favicon.ico",
        tag,
        renotify: true,
        silent: false,
        actions: [
          { action: "open", title: "🔗 Buka Portal Presensi" },
        ],
        data: {
          ...nested,
          source,
          url: targetUrl,
          id_user: idUser || nested.id_user || "",
          title,
          body,
          received_at: receivedAt,
        },
      });

      // Simpan SEMUA push notification ke cache agar tampil di kotak atas halaman /ortu/
      await saveLastBroadcast(record);

      // Kirim sinyal ke halaman Ortu yang sedang terbuka agar langsung refresh
      await broadcastToOpenClients(record);
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const notifData = event.notification?.data || {};
  const targetUrl = normalizeOrtuTargetUrl(
    notifData.url || DEFAULT_ORTU_URL,
    notifData.id_user
  );

  const record = {
    type: "PUSH_BROADCAST",
    source: notifData.source || "",
    title:
      notifData.title || event.notification?.title || "Presensi SMP Pembangunan",
    body: notifData.body || event.notification?.body || "",
    tag: event.notification?.tag || "presensi-smppb",
    url: targetUrl,
    id_user: notifData.id_user || "",
    received_at: notifData.received_at || new Date().toISOString(),
  };

  event.waitUntil(
    (async () => {
      // Pastikan record tersimpan di cache sebelum membuka/memfokuskan halaman
      if (record.body) {
        await saveLastBroadcast(record);
      }

      const destUrl = new URL(targetUrl);
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      const ortuClient = clientList.find((c) => {
        try {
          const u = new URL(c.url);
          return u.origin === destUrl.origin && u.pathname.startsWith("/ortu");
        } catch (_) {
          return false;
        }
      });

      if (ortuClient) {
        if ("focus" in ortuClient) {
          try {
            await ortuClient.focus();
          } catch (_) {}
        }
        if (ortuClient.url !== destUrl.toString() && "navigate" in ortuClient) {
          try {
            await ortuClient.navigate(destUrl.toString());
          } catch (_) {}
        }
        if (record.body) {
          try {
            ortuClient.postMessage(record);
          } catch (_) {}
        }
        await broadcastToOpenClients(record);
        return;
      }

      // Saat tab baru dibuka, /ortu/ otomatis membaca cache yang sudah disimpan di atas
      await self.clients.openWindow(targetUrl);
    })()
  );
});
