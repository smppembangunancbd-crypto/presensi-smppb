self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let data = {
    title: "Presensi SMP Pembangunan",
    body: "Terdapat pembaruan presensi terbaru."
  };

  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data.body = event.data.text();
    }
  }

  const targetUrl =
    data.url || (data.data && data.data.url) || "/ortu/";

  event.waitUntil(
    self.registration.showNotification(data.title || "Presensi SMP Pembangunan", {
      body: data.body || "Terdapat pembaruan presensi terbaru.",
      icon: "https://smppb.sch.id/favicon.ico",
      badge: "https://smppb.sch.id/favicon.ico",
      vibrate: [200, 100, 200],
      data: { url: targetUrl }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl =
    (event.notification.data && event.notification.data.url) ||
    "https://presensi-smppb.vercel.app/ortu/";

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (list) => {
      for (const client of list) {
        if (client.url.includes("/ortu/") && "focus" in client) {
          await client.navigate(targetUrl);
          return client.focus();
        }
      }
      return clients.openWindow(targetUrl);
    })
  );
});
