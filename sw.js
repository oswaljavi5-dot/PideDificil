// PideYa - service worker: recibe las notificaciones push de pedidos nuevos
// (también con la pantalla bloqueada) y abre el panel al tocarlas.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { cuerpo: e.data && e.data.text() }; }
  e.waitUntil((async () => {
    const lista = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Avisa a los paneles abiertos para que actualicen la lista de pedidos de una vez
    lista.forEach(c => c.postMessage({ tipo: 'push', datos: d }));
    await self.registration.showNotification(d.titulo || '🛵 Has recibido un pedido nuevo', {
      body: d.cuerpo || 'Tienes un pedido nuevo en PideYa',
      tag: d.tag || 'pedido', renotify: true, requireInteraction: true,
      vibrate: [300, 150, 300, 150, 600],
      icon: '/icono-192.png', badge: '/icono-192.png',
      data: { url: d.url || '/?panel=pedidos' }
    });
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/?panel=pedidos';
  e.waitUntil((async () => {
    const lista = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of lista) { c.postMessage({ tipo: 'abrir', url }); if ('focus' in c) return c.focus(); }
    return self.clients.openWindow(url);
  })());
});
