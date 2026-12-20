import generateQuizHandler from "../api/generate-quiz.js";
import firebaseConfigHandler from "../api/firebase-config.js";
import cloudSyncHandler from "../api/cloud-sync.js";
import dataDeletionHandler from "../api/data-deletion-request.js";
import otpHandler from "../api/otp.js";

import accountRequestDeletionHandler from "../api/account/request-deletion.js";
import accountDeletionActionHandler from "../api/account/deletion-action.js";
import complianceVerifyAgeHandler from "../api/compliance/verify-age.js";
import complianceResendGuardianEmailHandler from "../api/compliance/resend-guardian-email.js";
import complianceGuardianActionHandler from "../api/compliance/guardian-action.js";
import complianceUpgradeGuestHandler from "../api/compliance/upgrade-guest.js";
import { processExpiredAccountDeletions } from "../api/_accountDeletion.js";

import adminAuditLogsHandler from "../api/admin/audit-logs.js";
import adminCancelDeletionHandler from "../api/admin/cancel-deletion.js";
import adminDeletionRequestsHandler from "../api/admin/deletion-requests.js";
import adminExecuteDeletionHandler from "../api/admin/execute-deletion.js";
import adminLiveActionsHandler from "../api/admin/live-actions.js";
import adminLiveSessionsHandler from "../api/admin/live-sessions.js";
import adminLogoutHandler from "../api/admin/logout.js";
import adminMetricsHandler from "../api/admin/metrics.js";
import adminPendingDeletionsHandler from "../api/admin/pending-deletions.js";
import adminSessionHandler from "../api/admin/session.js";
import adminUserActionsHandler from "../api/admin/user-actions.js";
import adminUserDetailHandler from "../api/admin/user-detail.js";
import adminUsersHandler from "../api/admin/users.js";

const ROUTES = {
  "/api/generate-quiz": generateQuizHandler,
  "/api/firebase-config": firebaseConfigHandler,
  "/api/cloud-sync": cloudSyncHandler,
  "/api/data-deletion-request": dataDeletionHandler,
  "/api/account/request-deletion": accountRequestDeletionHandler,
  "/api/account/deletion-action": accountDeletionActionHandler,
  "/api/compliance/verify-age": complianceVerifyAgeHandler,
  "/api/compliance/resend-guardian-email": complianceResendGuardianEmailHandler,
  "/api/compliance/guardian-action": complianceGuardianActionHandler,
  "/api/compliance/upgrade-guest": complianceUpgradeGuestHandler,
  "/api/otp": otpHandler,
  "/api/auth-otp": otpHandler,
  "/api/admin/audit-logs": adminAuditLogsHandler,
  "/api/admin/cancel-deletion": adminCancelDeletionHandler,
  "/api/admin/deletion-requests": adminDeletionRequestsHandler,
  "/api/admin/execute-deletion": adminExecuteDeletionHandler,
  "/api/admin/live-actions": adminLiveActionsHandler,
  "/api/admin/live-sessions": adminLiveSessionsHandler,
  "/api/admin/logout": adminLogoutHandler,
  "/api/admin/metrics": adminMetricsHandler,
  "/api/admin/pending-deletions": adminPendingDeletionsHandler,
  "/api/admin/session": adminSessionHandler,
  "/api/admin/user-actions": adminUserActionsHandler,
  "/api/admin/user-detail": adminUserDetailHandler,
  "/api/admin/users": adminUsersHandler,
};

const DEFAULT_ALLOWED_ORIGINS = [
  "https://nodal.cedrickylo.cc",
  "https://nodal-ai.firebaseapp.com",
];

const API_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
};

function jsonErrorResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...API_SECURITY_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

const EXPLICIT_STRING_ENV_KEYS = [
  "ADMIN_OTP_SECRET",
  "FIREBASE_SERVICE_ACCOUNT_JSON",
  "RESEND_API_KEY",
  "OTP_FROM_EMAIL",
  "OTP_SECRET",
  "IP_HASH_SECRET",
  "TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  "ENFORCE_APP_CHECK",
  "CRON_SECRET",
  "APP_ORIGIN",
  "ADMIN_EMAIL",
  "SUPPORT_EMAIL",
  "ADMIN_NOTIFICATION_EMAIL",
];

function syncEnvToProcess(env, requestOrigin = null) {
  if (typeof globalThis !== "undefined") {
    globalThis.__CF_ENV__ = env || {};
    globalThis.__QUIZ_R2_BUCKET = env?.QUIZ_R2_BUCKET || null;
  }

  if (typeof process === "undefined" || !process.env) return;

  for (const [key, value] of Object.entries(env || {})) {
    if (typeof value === "string") {
      process.env[key] = value;
    }
  }

  // Explicitly expose OTP / email secrets when provided as non-enumerable or secret bindings
  for (const key of EXPLICIT_STRING_ENV_KEYS) {
    if (env && env[key] !== undefined && env[key] !== null) {
      process.env[key] = String(env[key]);
    }
  }

  // Expose R2 bucket binding on process.env where supported
  if (env?.QUIZ_R2_BUCKET) {
    try {
      process.env.QUIZ_R2_BUCKET = env.QUIZ_R2_BUCKET;
    } catch {
      // Fallback relies on globalThis.__QUIZ_R2_BUCKET and handler context
    }
  }

  // Ensure Cloudflare custom domain is permitted by api/_security.js CORS/CSRF checks
  const configured = String(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const origin of DEFAULT_ALLOWED_ORIGINS) {
    if (!configured.includes(origin)) {
      configured.push(origin);
    }
  }
  if (requestOrigin && requestOrigin.endsWith(".workers.dev") && !configured.includes(requestOrigin)) {
    configured.push(requestOrigin);
  }

  process.env.ALLOWED_ORIGINS = configured.join(",");
}

async function runApiHandler(mod, request, env = null) {
  const handler = mod?.default || mod;
  const url = new URL(request.url);
  const r2Bucket = env?.QUIZ_R2_BUCKET || globalThis.__QUIZ_R2_BUCKET || null;

  const query = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (Object.prototype.hasOwnProperty.call(query, key)) {
      query[key] = Array.isArray(query[key]) ? [...query[key], value] : [query[key], value];
    } else {
      query[key] = value;
    }
  }

  const headers = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  // Forward Cloudflare's real client IP so api/_security.js getClientIp() works accurately
  const cfIp = request.headers.get("cf-connecting-ip");
  if (cfIp) {
    headers["x-real-ip"] = cfIp;
    delete headers["x-vercel-forwarded-for"];
  }

  let body = undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const MAX_BODY_BYTES = 1048576; // 1 MB
    const contentLength = Number(headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return jsonErrorResponse(413, { error: "Payload Too Large" });
    }

    let rawText = "";
    if (request.body) {
      const reader = request.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          return jsonErrorResponse(413, { error: "Payload Too Large" });
        }
        chunks.push(value);
      }
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder().decode(combined);
    }

    const contentType = headers["content-type"] || "";
    if (rawText) {
      if (contentType.includes("application/json")) {
        if (rawText.trim().length > 0) {
          try {
            body = JSON.parse(rawText);
          } catch {
            return jsonErrorResponse(400, { error: "Invalid JSON payload." });
          }
        }
      } else if (contentType.includes("application/x-www-form-urlencoded")) {
        body = Object.fromEntries(new URLSearchParams(rawText));
      } else {
        body = rawText;
      }
    }
  }

  const req = {
    method: request.method,
    url: `${url.pathname}${url.search}`,
    headers,
    query,
    body,
    signal: request.signal,
    env: env || {},
    r2Bucket,
  };

  return new Promise(async (resolve, reject) => {
    let statusCode = 200;
    const responseHeaders = new Headers(API_SECURITY_HEADERS);
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(new Response(payload ?? null, { status: statusCode, headers: responseHeaders }));
    };

    const res = {
      status(code) {
        statusCode = code;
        return res;
      },
      setHeader(name, value) {
        if (Array.isArray(value)) {
          responseHeaders.delete(name);
          value.forEach((v) => responseHeaders.append(name, String(v)));
        } else {
          responseHeaders.set(name, String(value));
        }
        return res;
      },
      header(name, value) {
        return res.setHeader(name, value);
      },
      getHeader(name) {
        return responseHeaders.get(name);
      },
      removeHeader(name) {
        responseHeaders.delete(name);
      },
      json(data) {
        if (!responseHeaders.has("Content-Type")) {
          responseHeaders.set("Content-Type", "application/json; charset=utf-8");
        }
        finish(JSON.stringify(data));
        return res;
      },
      send(data) {
        if (data === undefined || data === null) {
          finish(null);
        } else if (typeof data === "object" && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
          return res.json(data);
        } else {
          finish(data);
        }
        return res;
      },
      redirect(statusOrUrl, maybeUrl) {
        if (typeof statusOrUrl === "number") {
          statusCode = statusOrUrl;
          responseHeaders.set("Location", maybeUrl);
        } else {
          statusCode = 307;
          responseHeaders.set("Location", statusOrUrl);
        }
        finish(null);
        return res;
      },
      end(data) {
        finish(data);
        return res;
      },
    };

    try {
      await handler(req, res, { env: env || {}, r2Bucket });
      if (!settled) {
        finish(null);
      }
    } catch (err) {
      reject(err);
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isLocalHost =
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "::1" ||
      url.hostname.endsWith(".localhost");
    if (url.protocol === "http:" && !isLocalHost) {
      const httpsUrl = new URL(request.url);
      httpsUrl.protocol = "https:";
      return new Response(null, {
        status: 301,
        headers: {
          Location: httpsUrl.toString(),
          "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    syncEnvToProcess(env, url.origin);

    // 1. Proxy Firebase Auth (replaces /__/auth/:path* rewrite)
    if (url.pathname.startsWith("/__/auth/")) {
      const targetUrl = `https://nodal-ai.firebaseapp.com${url.pathname}${url.search}`;
      const proxyHeaders = new Headers(request.headers);
      proxyHeaders.delete("host");
      const upstream = await fetch(targetUrl, {
        method: request.method,
        headers: proxyHeaders,
        body: request.method !== "GET" && request.method !== "HEAD" ? request.body : undefined,
        redirect: "manual",
      });
      const outHeaders = new Headers(upstream.headers);
      outHeaders.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
      outHeaders.set("X-Content-Type-Options", "nosniff");
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: outHeaders,
      });
    }

    // 2. Internal rewrite: /api/migrate-session -> /api/firebase-config?route=migrate-session
    if (url.pathname === "/api/migrate-session") {
      url.pathname = "/api/firebase-config";
      url.searchParams.set("route", "migrate-session");
      request = new Request(url.toString(), request);
    }

    // 3. Dispatch /api/* routes
    if (url.pathname.startsWith("/api/")) {
      const cleanPath = url.pathname.replace(/\/+$/, "");
      const handler = ROUTES[cleanPath];
      if (!handler) {
        return jsonErrorResponse(404, { error: "Not found" });
      }

      try {
        return await runApiHandler(handler, request, env);
      } catch (err) {
        console.error(`API error on ${cleanPath}:`, err);
        return jsonErrorResponse(500, { error: "Internal Server Error" });
      }
    }

    // 4. Serve static assets
    return env.ASSETS.fetch(request);
  },

  // 5. Cron jobs:
  //    - "0 3 * * *": daily expired-shares / R2 / live room cleanup
  //    - "0 */6 * * *": 6-hour sweep for expired 30-day pending account deletions
  async scheduled(event, env, ctx) {
    syncEnvToProcess(env);
    const cronExpr = event?.cron || "";
    const runDailyCleanup = !cronExpr || cronExpr === "0 3 * * *";
    const runDeletionSweep = !cronExpr || cronExpr === "0 */6 * * *";

    const tasks = [];

    if (runDailyCleanup) {
      tasks.push(
        (async () => {
          const headers = new Headers();
          const cronSecret =
            env?.CRON_SECRET ||
            (typeof process !== "undefined" && process.env ? process.env.CRON_SECRET : "");
          if (cronSecret) {
            headers.set("Authorization", `Bearer ${cronSecret}`);
          }
          const cronRequest = new Request(
            "https://nodal.cedrickylo.cc/api/cloud-sync?cron=cleanup-expired-shares",
            { method: "GET", headers }
          );
          const response = await runApiHandler(cloudSyncHandler, cronRequest, env);
          if (!response.ok) {
            const errBody = await response.text().catch(() => "");
            console.error(`Scheduled cleanup failed (${response.status}): ${errBody}`);
          }
        })()
      );
    }

    if (runDeletionSweep) {
      tasks.push(
        processExpiredAccountDeletions(env, {
          r2Bucket: env?.QUIZ_R2_BUCKET || null,
        }).catch((err) => {
          console.error("Scheduled 30-day account deletion sweep failed:", err);
        })
      );
    }

    const work = Promise.all(tasks);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(work);
    }
    await work;
  },
};
