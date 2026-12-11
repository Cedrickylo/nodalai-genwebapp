// Self-destructing Service Worker for retired Netlify site.
// Clears old website shell caches and unregisters itself completely
// without touching localStorage or user quiz data.

self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        (async () => {
            // 1. Delete old website shell caches (preserve nodal-offline-quizzes-v1 just in case)
            const cacheNames = await caches.keys();
            await Promise.all(
                cacheNames
                    .filter((name) => name.startsWith('nodal-ai-cache-'))
                    .map((name) => caches.delete(name))
            );

            // 2. Unregister this Service Worker permanently
            await self.registration.unregister();

            // 3. Reload any open tabs once so they load the bare-bones migration page directly
            const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            for (const client of clients) {
                if ('navigate' in client && client.url) {
                    client.navigate(client.url).catch(() => {});
                }
            }
        })()
    );
});