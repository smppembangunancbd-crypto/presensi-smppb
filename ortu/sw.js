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

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "https://smppb.sch.id/favicon.ico",
      badge: "https://smppb.sch.id/favicon.ico",
      vibrate: [200, 100, 200],
      data: { url: data.url || "./" }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow(event.notification.data.url || "./"));
});
