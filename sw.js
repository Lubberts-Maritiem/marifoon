// sw.js
// Service worker voor de KNRM-alarmmelding. Doet alleen push en de klik op
// de melding; er wordt niets gecachet, de site blijft altijd live.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { titel: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(data.titel || 'Lubberts Maritiem', {
    body: data.tekst || '',
    icon: '/icon-192.png',
    badge: '/badge-96.png',
    tag: data.tag || 'lubberts',
    renotify: true,
    data: { url: data.url || '/' },
  }));
});

// Klik: een open tabblad van de site naar voren halen en de marifoon laten
// spelen, anders de site openen. De pagina start de marifoon zelf.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const doel = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const vensters = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = vensters.find((c) => new URL(c.url).origin === self.location.origin);
    if (open) {
      await open.focus();
      open.postMessage({ type: 'luister' });
      return;
    }
    await self.clients.openWindow(doel);
  })());
});
