// PideDificil - service worker: muestra los avisos de pedidos nuevos y abre el panel al tocarlos.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const lista = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of lista) { c.postMessage({ tipo: 'abrir-pedidos' }); if ('focus' in c) return c.focus(); }
    return self.clients.openWindow('/');
  })());
});
