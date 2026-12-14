/* 53Clock Service Worker
   每次发布新版本时把 VERSION 改掉，避免用户刷到旧版缓存。
   策略：network-first（刷新总能拿到最新版，离线时回落缓存）。 */
const VERSION = "53clock-v12";
/* 相对 SW 自身位置推导目录，兼容 GitHub Pages 项目站点（/仓库名/ 子路径） */
const BASE = new URL("./", self.location.href).href;
const CORE = [BASE, BASE + "index.html"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || new URL(r.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(r).then(res => {
      if (res && res.ok) {
        const copy = res.clone();
        caches.open(VERSION).then(c => c.put(r, copy));
      }
      return res;
    }).catch(() => caches.match(r).then(hit => hit || (r.mode === "navigate" ? caches.match(BASE + "index.html") : Response.error())))
  );
});
