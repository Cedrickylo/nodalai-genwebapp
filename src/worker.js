export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Proxy Firebase Auth
    if (url.pathname.startsWith("/__/auth/")) {
      const targetUrl = `https://nodal-ai.firebaseapp.com${url.pathname}${url.search}`;
      return fetch(new Request(targetUrl, request));
    }

    // Internal rewrite for migrate-session
    if (url.pathname === "/api/migrate-session") {
      url.pathname = "/api/firebase-config";
      url.searchParams.set("route", "migrate-session");
      request = new Request(url.toString(), request);
    }

    // Placeholder for your /api/* routes
    if (url.pathname.startsWith("/api/")) {
      return new Response(
        JSON.stringify({ error: "API route not wired yet", path: url.pathname }),
        { status: 501, headers: { "Content-Type": "application/json" } }
      );
    }

    // Serve static files
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    // Cron job: 0 3 * * * (cleanup-expired-shares)
  },
};