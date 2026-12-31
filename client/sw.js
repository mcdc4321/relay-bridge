// Relay Service Worker — handles Pixel Web Push notifications and deep-linking.
// Intentionally avoids intercepting live fetch requests so messaging APIs and
// proxied previews always talk directly to the Mac bridge with zero stale cache.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'New iPhone Message',
    body: 'Open Relay to read and reply.',
    chatGuid: '',
    tag: 'relay-message',
  };

  if (event.data) {
    try {
      payload = { ...payload, ...event.data.json() };
    } catch {
      payload.body = event.data.text();
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: payload.tag || 'relay-message',
      renotify: true,
      data: {
        chatGuid: payload.chatGuid || '',
        url: payload.chatGuid
          ? `/?chat=${encodeURIComponent(payload.chatGuid)}`
          : '/',
      },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windowClients) => {
        for (const client of windowClients) {
          if ('focus' in client) {
            client.focus();
            client.postMessage({
              type: 'open_chat',
              chatGuid: event.notification.data?.chatGuid || '',
            });
            return;
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
      })
  );
});
