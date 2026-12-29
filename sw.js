const CACHE_NAME = "smppb-scanner-v4";

const PRECACHE_ASSETS = [
  "./",
  "./index.html",
  "https://cdn.tailwindcss.com",
  "https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css",
  "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js",
  "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2",
  "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const url of PRECACHE_ASSETS) {
        try {
          const isSameOrigin = url.startsWith("./") || url.startsWith("/");
          const res = isSameOrigin
            ? await fetch(url)
            : await fetch(new Request(url, { mode: "no-cors" }));
          if (res && (res.ok || res.type === "opaque")) {
            await cache.put(url, res);
          }
        } catch (err) {
          // Lewati jika satu aset gagal saat instalasi agar SW tetap terpasang
        }
      }
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

async function refreshInBackground(req, cacheKey) {
  try {
    let networkRes = null;
    try {
      networkRes = await fetch(req);
    } catch (corsErr) {
      if (req.url && !req.url.startsWith(self.location.origin)) {
        networkRes = await fetch(new Request(req.url, { mode: "no-cors" }));
      }
    }
    if (networkRes && (networkRes.ok || networkRes.type === "opaque")) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(cacheKey, networkRes.clone());
    }
    return networkRes;
  } catch (e) {
    return null;
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  // Jangan intersep halaman /admin/, /ortu/, atau protocol http
  if (
    url.pathname.includes("/ortu/") ||
    url.pathname.includes("/admin") ||
    url.protocol !== self.location.protocol
  ) {
    return;
  }

  // Jangan mengintersep request API Supabase atau Google Apps Script
  if (
    url.hostname.includes("supabase.co") ||
    url.hostname.includes("script.google.com") ||
    url.hostname.includes("script.googleusercontent.com")
  ) {
    return;
  }

  // Navigasi halaman: utamakan cache agar buka offline & jaringan lemot langsung muncul
  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cachedPage =
          (await cache.match("./index.html")) ||
          (await cache.match("./")) ||
          (await cache.match(req));

        if (cachedPage) {
          event.waitUntil(refreshInBackground(req, "./index.html"));
          return cachedPage;
        }

        const networkRes = await refreshInBackground(req, "./index.html");
        return networkRes || new Response("Halaman belum tersedia di cache offline.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        });
      })()
    );
    return;
  }

  // Aset statis & CDN: cache-first + perbarui cache di latar belakang
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cachedRes = (await cache.match(req)) || (await cache.match(req.url));
      if (cachedRes) {
        event.waitUntil(refreshInBackground(req, req.url));
        return cachedRes;
      }

      const networkRes = await refreshInBackground(req, req.url);
      return networkRes || new Response("", { status: 504 });
    })()
  );
});
