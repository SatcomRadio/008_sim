/* Dual-context COOP/COEP service worker for static hosting. */
if (typeof window !== 'undefined') {
  if (window.crossOriginIsolated) {
    sessionStorage.removeItem('coi-reloaded');
  } else if ('serviceWorker' in navigator) {
    const reloadOnce = () => {
      if (sessionStorage.getItem('coi-reloaded')) return;
      sessionStorage.setItem('coi-reloaded', '1');
      window.location.reload();
    };
    navigator.serviceWorker.register('./coi-serviceworker.js', { scope: './' }).then(registration => {
      if (registration.active && !navigator.serviceWorker.controller) {
        reloadOnce();
        return;
      }
      navigator.serviceWorker.addEventListener('controllerchange', reloadOnce, { once: true });
      const worker = registration.installing || registration.waiting;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'activated') reloadOnce();
      });
    }).catch(() => {});
  }
} else {
  self.addEventListener('install', () => {
    self.skipWaiting();
  });

  self.addEventListener('activate', event => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener('fetch', event => {
    const request = event.request;
    if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return;
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/api/')) return;
    event.respondWith(fetch(request).then(response => {
      if (response.status === 0) return response;
      const headers = new Headers(response.headers);
      headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
      headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }));
  });
}
