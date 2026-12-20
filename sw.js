// Incremented to v137 to drop cached Puter SDK and adapter assets
const CACHE_NAME = 'nodal-ai-cache-v229';
const OFFLINE_QUIZ_CACHE = 'nodal-offline-quizzes-v1';

// Pre-cache core local files to ensure stable installation and reliable offline mode
const LOCAL_ASSETS_TO_CACHE = [
    '/',
    '/privacy',
    '/terms',
    '/404',
    '/manifest.json',
    '/manifest.json?v=2',
    '/robots.txt',
    '/styles.css',
    '/scripts/main.js',
    '/scripts/helpers.js',
    '/scripts/helpers/formatters.js',
    '/scripts/helpers/deepLinks.js',
    '/scripts/helpers/deviceAndSw.js',
    '/scripts/helpers/modals.js',
    '/scripts/helpers/stickyHeader.js',
    '/scripts/helpers/quotas.js',
    '/scripts/helpers/cloudSync.js',
    '/scripts/helpers/router.js',
    '/scripts/helpers/quizCustomize.js',
    '/scripts/helpers/accountUi.js',
    '/scripts/helpers/shareModal.js',
    '/scripts/helpers/appBootstrap.js',
    '/scripts/helpers/compliance.js',
    '/scripts/helpers/turnstile.js',
    '/scripts/helpers/bridges.js',
    '/scripts/helpers/uiMotion.js',
    '/scripts/helpers/themeManager.js',
    '/scripts/state.js',
    '/scripts/firebaseConfig.js',
    '/scripts/adapters/firebaseAdapter.js',
    '/scripts/authProvider.js',
    '/scripts/authOtp.js',
    '/scripts/domainMigration.js',
    '/scripts/bottomSheet.js',
    '/scripts/deleteNotification.js',
    '/scripts/quizAudio.js',
    '/scripts/spring.js',
    '/scripts/liveMultiplayer.js',
    '/scripts/liveQr.js',
    '/scripts/cloudStorage.js',
    '/scripts/storageBreakdown.js',
    '/scripts/networkStatus.js',
    '/scripts/auditLogger.js',
    '/scripts/tutorial.js',
    '/scripts/aiService.js',
    '/scripts/quiz.js',
    '/scripts/quiz/quizCrypto.js',
    '/scripts/quiz/fileHandling.js',
    '/scripts/quiz/quizExecution.js',
    '/scripts/quiz/quizGeneration.js',
    '/scripts/quiz/quizHistory.js',
    '/scripts/quiz/quizHistorySearch.js',
    '/scripts/quiz/quizResults.js',
    '/scripts/quiz/quizUtils.js',
    '/scripts/quiz/quizStatistics.js',
    '/scripts/quiz/quizOffline.js',
    '/scripts/quiz/quizMigration.js',
    '/icons/icon.svg?v=2',
    '/icons/icon-192.png?v=2',
    '/icons/icon-512.png?v=2',
    '/icons/icon-maskable-192.png?v=2',
    '/icons/icon-maskable-512.png?v=2',
    '/icons/icon-180.png?v=2',
    '/icons/icon.svg',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/icon-maskable-192.png',
    '/icons/icon-maskable-512.png',
    '/icons/icon-180.png',
    '/icons/og-preview.jpg'
];

// List of allowed external CDNs to be automatically cached dynamically at runtime
const ALLOWED_CDN_ORIGINS = [
    'cdn.tailwindcss.com',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'cdnjs.cloudflare.com',
    'www.gstatic.com'
];

// External Firebase SDK ES modules pre-cached best-effort so cold offline refreshes can hydrate auth state
const FIREBASE_CDN_ASSETS_TO_CACHE = [
    'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js',
    'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js',
    'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore-lite.js'
];

// 1. Install Event: Pre-cache local application framework files (wait cleanly for explicit SKIP_WAITING)
self.addEventListener('install', (event) => {
    console.log('[Service Worker v99] Installing & Pre-caching Core Assets');
    event.waitUntil(
        caches.open(CACHE_NAME).then(async (cache) => {
            for (const asset of [...LOCAL_ASSETS_TO_CACHE, ...FIREBASE_CDN_ASSETS_TO_CACHE]) {
                try {
                    const res = await fetch(asset, { cache: 'reload' });
                    if (res && res.ok && !res.redirected) {
                        await cache.put(asset, res);
                    }
                } catch (err) {
                    console.warn(`[Service Worker v99] Failed to pre-cache ${asset}:`, err);
                }
            }
        })
    );
});

// 2. Activate Event: Flush deprecated caches from previous versions and claim clients
self.addEventListener('activate', (event) => {
    console.log('[Service Worker v61] Activating & Evicting Deprecated Caches');
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames.map((cache) => {
                    if (cache !== CACHE_NAME && cache !== OFFLINE_QUIZ_CACHE) {
                        console.log('[Service Worker v61] Evicting Deprecated Cache:', cache);
                        return caches.delete(cache);
                    }
                })
            );
        }).then(() => self.clients.claim()).then(async () => {
            // Notify existing open tabs about the update
            try {
                const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
                for (const client of clients) {
                    client.postMessage({ type: 'SW_ACTIVATED', version: CACHE_NAME });
                }
            } catch (err) {
                console.warn('[Service Worker v61] Notification warning during activate:', err);
            }
        })
    );
});

self.addEventListener('message', (event) => {
    if (!event.data) return;

    if (event.data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    } else if (event.data.type === 'CACHE_OFFLINE_QUIZ') {
        const { quizKey, quizData, takesData, expiresAt } = event.data;
        if (quizKey && quizData) {
            caches.open(OFFLINE_QUIZ_CACHE).then((cache) => {
                const quizPayload = {
                    ...quizData,
                    cachedAt: Date.now(),
                    expiresAt
                };
                cache.put(
                    new Request(`/api/offline-quiz/${encodeURIComponent(quizKey)}`),
                    new Response(JSON.stringify(quizPayload), {
                        headers: { 'Content-Type': 'application/json' }
                    })
                );
                if (takesData) {
                    cache.put(
                        new Request(`/api/offline-takes/${encodeURIComponent(quizKey)}`),
                        new Response(JSON.stringify(takesData), {
                            headers: { 'Content-Type': 'application/json' }
                        })
                    );
                }
            }).catch(err => console.error('[SW] Failed to cache offline quiz:', err));
        }
    } else if (event.data.type === 'REMOVE_OFFLINE_QUIZ') {
        const { quizKey } = event.data;
        if (quizKey) {
            caches.open(OFFLINE_QUIZ_CACHE).then((cache) => {
                cache.delete(new Request(`/api/offline-quiz/${encodeURIComponent(quizKey)}`));
                cache.delete(new Request(`/api/offline-takes/${encodeURIComponent(quizKey)}`));
            }).catch(err => console.error('[SW] Failed to delete offline quiz:', err));
        }
    } else if (event.data.type === 'PRUNE_EXPIRED_QUIZZES') {
        const { expiredKeys } = event.data;
        if (Array.isArray(expiredKeys)) {
            caches.open(OFFLINE_QUIZ_CACHE).then((cache) => {
                expiredKeys.forEach(k => {
                    cache.delete(new Request(`/api/offline-quiz/${encodeURIComponent(k)}`));
                    cache.delete(new Request(`/api/offline-takes/${encodeURIComponent(k)}`));
                });
            }).catch(err => console.error('[SW] Failed to prune offline quizzes:', err));
        }
    }
});

// ==================================================================
// RESILIENT NETWORK & CACHING HELPERS (v22)
// ==================================================================

/**
 * Executes a network fetch with an AbortController timeout guard.
 * Prevents hanging infinitely when internet modems/routers or firewalls drop packets.
 * @param {Request|string} request 
 * @param {number} timeoutMs 
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(request, timeoutMs = 2500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(request, { signal: controller.signal });
        clearTimeout(timer);
        return response;
    } catch (err) {
        clearTimeout(timer);
        throw err;
    }
}

/**
 * Ensures a Response returned for a navigation request never carries the `redirected` flag
 * (browsers reject redirected responses for mode: 'navigate' requests whose redirect mode is 'manual').
 * @param {Response} response
 * @returns {Response}
 */
function ensureNonRedirectedNavResponse(response) {
    if (!response || !response.redirected) return response;
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers)
    });
}

/**
 * Handles local assets (HTML, CSS, JS, icons).
 * Strategy: Cache-First / Stale-While-Revalidate with Fast Timeout.
 * - If cached on device: returns offline copy immediately (< 5ms).
 * - Background revalidates with a 2.5s timeout. If modem is blocked or offline, silently aborts.
 * - If not yet cached: attempts network with 4s timeout guard, falling back to /.
 * @param {Request} request 
 * @param {FetchEvent} event 
 * @returns {Promise<Response>}
 */
async function handleLocalRequest(request, event) {
    // 1. Navigation requests: Network-First with direct fetch so that
    // browsers always receive the freshest HTML and updated security/CSP headers when online.
    if (request.mode === 'navigate') {
        try {
            // Using request.url string avoids TypeError in browsers that reject init options on mode: 'navigate'.
            // Using redirect: 'manual' lets the browser natively follow server redirects (e.g. Cloudflare
            // html_handling 307 /privacy.html -> /privacy) instead of failing with ERR_FAILED on a redirected Response.
            const networkResponse = await fetch(request.url, {
                cache: 'no-cache',
                redirect: 'manual',
                headers: { 'Accept': 'text/html' }
            });
            if (
                networkResponse &&
                (networkResponse.type === 'opaqueredirect' ||
                    (networkResponse.status >= 300 && networkResponse.status < 400))
            ) {
                return networkResponse;
            }
            if (networkResponse && networkResponse.status === 200) {
                const safeResponse = ensureNonRedirectedNavResponse(networkResponse);
                const responseToCache = safeResponse.clone();
                const cache = await caches.open(CACHE_NAME);
                cache.put(request, responseToCache).catch(() => {});
                return safeResponse;
            }
            if (networkResponse && networkResponse.status >= 400 && networkResponse.status < 500) {
                return ensureNonRedirectedNavResponse(networkResponse);
            }
        } catch (netErr) {
            // Offline, packet drop, or timeout: fall back to cached copy
        }

        const navUrl = new URL(request.url);
        const cleanHtmlPath = navUrl.pathname.endsWith('.html')
            ? (navUrl.pathname === '/index.html' ? '/' : navUrl.pathname.slice(0, -5))
            : null;
        const cachedNav =
            (await caches.match(request)) ||
            (cleanHtmlPath ? await caches.match(cleanHtmlPath) : null) ||
            (await caches.match('/')) ||
            (await caches.match('/index.html'));
        if (cachedNav) {
            return ensureNonRedirectedNavResponse(cachedNav);
        }

        return new Response('Offline resource unavailable.', {
            status: 503,
            statusText: 'Service Unavailable'
        });
    }

    // 2. Application scripts, styles, and manifest: Network-First with fast 2000ms timeout -> Cache fallback
    // Ensures installed PWAs pick up manifest/code updates and prevents ES module mismatch errors.
    // Static icons (/icons/*) fall through to Cache-First / Stale-While-Revalidate below.
    const reqUrl = new URL(request.url);
    if (
        reqUrl.pathname.startsWith('/scripts/') ||
        reqUrl.pathname === '/styles.css' ||
        reqUrl.pathname === '/manifest.json'
    ) {
        try {
            const networkResponse = await fetchWithTimeout(new Request(request.url, { cache: 'no-cache' }), 2000);
            if (networkResponse && networkResponse.status === 200) {
                const responseToCache = networkResponse.clone();
                const cache = await caches.open(CACHE_NAME);
                cache.put(request, responseToCache).catch(() => {});
                return networkResponse;
            }
            if (networkResponse && networkResponse.status >= 400 && networkResponse.status < 500) {
                return networkResponse;
            }
        } catch (netErr) {
            // Offline or slow network: fall back to cached copy
        }
        const cachedCode = await caches.match(request);
        if (cachedCode) {
            return cachedCode;
        }
        return new Response('Offline resource unavailable.', {
            status: 503,
            statusText: 'Service Unavailable'
        });
    }

    // 3. Other static sub-resources (images, icons, manifest): Cache-First / Stale-While-Revalidate
    const cachedResponse = await caches.match(request);
    if (cachedResponse) {
        if (event && event.waitUntil) {
            event.waitUntil((async () => {
                try {
                    const networkResponse = await fetchWithTimeout(request, 2500);
                    if (networkResponse && networkResponse.status === 200) {
                        const cache = await caches.open(CACHE_NAME);
                        await cache.put(request, networkResponse);
                    }
                } catch (e) {
                    // Silently ignore background revalidation failures
                }
            })());
        }
        return cachedResponse;
    }

    // 3. Not yet cached: fetch over network with timeout guard
    try {
        const networkResponse = await fetchWithTimeout(request, 4000);
        if (networkResponse && networkResponse.status === 200) {
            const responseToCache = networkResponse.clone();
            const cache = await caches.open(CACHE_NAME);
            cache.put(request, responseToCache).catch(() => {});
        }
        return networkResponse;
    } catch (netErr) {
        return new Response('Offline resource unavailable.', {
            status: 503,
            statusText: 'Service Unavailable'
        });
    }
}

/**
 * Handles allowed CDN assets (Tailwind, Fonts, Cloudflare CDN libraries).
 * Strategy: Cache-First with Timeout Fallback.
 * @param {Request} request 
 * @returns {Promise<Response>}
 */
async function handleCDNRequest(request) {
    const cachedResponse = await caches.match(request);
    if (cachedResponse) {
        return cachedResponse;
    }

    try {
        const networkResponse = await fetchWithTimeout(request, 4000);
        if (networkResponse && (networkResponse.status === 200 || networkResponse.type === 'opaque')) {
            const responseToCache = networkResponse.clone();
            const cache = await caches.open(CACHE_NAME);
            cache.put(request, responseToCache).catch(() => {});
        }
        return networkResponse;
    } catch (err) {
        if (cachedResponse) return cachedResponse;
        // Attempt native browser fetch pass-through before falling back to 503
        try {
            return await fetch(request);
        } catch (passErr) {
            return new Response('CDN resource unavailable offline.', {
                status: 503,
                statusText: 'Service Unavailable'
            });
        }
    }
}

// 3. Fetch Event: Instant Cache-First with 2.5s Background Revalidation for Local Assets
self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') {
        return;
    }

    const requestUrl = new URL(event.request.url);

    // Offline Quiz API requests (must run before generic /api/ network bypass)
    if (requestUrl.pathname.startsWith('/api/offline-quiz/') || requestUrl.pathname.startsWith('/api/offline-takes/')) {
        event.respondWith(
            caches.open(OFFLINE_QUIZ_CACHE).then((cache) => cache.match(event.request))
        );
        return;
    }

    // Bypass all live Cloudflare Worker API endpoints (/api/firebase-config, /api/generate-quiz, etc.)
    // and standalone Admin Console assets so /admin always loads fresh from the server
    if (
        requestUrl.pathname.startsWith('/api/') ||
        requestUrl.pathname === '/admin' ||
        requestUrl.pathname === '/admin.html' ||
        requestUrl.pathname === '/scripts/adminPage.js'
    ) {
        return;
    }

    const isLocal = requestUrl.origin === self.location.origin;

    // Never intercept or cache connectivity probes (e.g. www.gstatic.com/generate_204).
    // Caching or synthesizing a 503 response breaks no-cors reachability checks when offline.
    if (requestUrl.pathname === '/generate_204' || requestUrl.pathname.endsWith('/generate_204')) {
        return;
    }

    const isAllowedCDN = ALLOWED_CDN_ORIGINS.some((origin) => {
        if (requestUrl.hostname !== origin) return false;
        if (origin === 'www.gstatic.com') {
            return requestUrl.pathname.startsWith('/firebasejs/');
        }
        return true;
    });

    // Local files: Stale-While-Revalidate with Fast Timeout (instant load, never hang if blocked by modem)
    if (isLocal) {
        event.respondWith(handleLocalRequest(event.request, event));
        return;
    }

    // Allowed CDN assets: Cache-First with timeout protection
    if (isAllowedCDN) {
        event.respondWith(handleCDNRequest(event.request));
        return;
    }
});