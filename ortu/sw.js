const DEFAULT_ORTU_URL = "https://presensi-smppb.vercel.app/ortu/";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function normalizeOrtuTargetUrl(rawUrl, idUser) {
  const cleanId = String(idUser || "").trim();
  let parsed;

  try {
    parsed = new URL(rawUrl || DEFAULT_ORTU_URL, DEFAULT_ORTU_URL);
  } catch (_) {
    parsed = new URL(DEFAULT_ORTU_URL);
  }

  // Jika URL belum membawa ?id=, coba ekstrak dari path atau tambahkan dari payload
  if (cleanId && !parsed.searchParams.get("id")) {
    parsed.searchParams.set("id", cleanId);
  }

  return parsed.toString();
}

self.addEventListener("push", (event) => {
  let payload = {
    title: "Presensi SMP Pembangunan",
    body: "Terdapat pembaruan presensi terbaru."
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

  const rawTargetUrl =
    payload.url || nested.url || DEFAULT_ORTU_URL;

  const targetUrl = normalizeOrtuTargetUrl(rawTargetUrl, idUser);
  const tag = nested.tag || payload.tag || "presensi-smppb";

  event.waitUntil(
    self.registration.showNotification(
      payload.title || "Presensi SMP Pembangunan",
      {
        body: payload.body || "Terdapat pembaruan presensi terbaru.",
        icon: "https://smppb.sch.id/favicon.ico",
        badge: "https://smppb.sch.id/favicon.ico",
        vibrate: [200, 100, 200],
        tag,
        renotify: true,
        data: {
          ...nested,
          url: targetUrl,
          id_user: idUser || nested.id_user || ""
        }
      }
    )
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const notifData = event.notification?.data || {};
  const targetUrl = normalizeOrtuTargetUrl(
    notifData.url || DEFAULT_ORTU_URL,
    notifData.id_user
  );

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          try {
            const clientUrl = new URL(client.url);
            const destUrl = new URL(targetUrl);

            if (
              clientUrl.origin === destUrl.origin &&
              clientUrl.pathname.startsWith("/ortu")
            ) {
              if ("navigate" in client && client.url !== destUrl.toString()) {
                return client
                  .navigate(destUrl.toString())
                  .then((c) => (c ? c.focus() : self.clients.openWindow(destUrl.toString())));
              }
              return client.focus();
            }
          } catch (_) {}
        }

        return self.clients.openWindow(targetUrl);
      })
  );
});
