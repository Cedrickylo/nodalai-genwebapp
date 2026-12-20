# Third-Party SDK & Dependency Security Audit

Date: December 20, 2026  
Project: **Nodal AI (`nodalai-genwebapp`)**  
Auditor: Automated Security & Architecture Review  

---

## 1. Executive Summary

This document presents a comprehensive security, data privacy, and integrity audit of all external third-party SDKs, libraries, and content delivery networks (CDNs) utilized within the Nodal AI web platform. 

The application is structured to maximize user privacy:
- **Zero Third-Party Advertising / Behavioral Trackers**: No Google Analytics, Facebook Pixel, Mixpanel, or advertising cookies are integrated.
- **Client-Side Document Processing**: Document parsing (PDF, DOCX, TXT) occurs entirely in-browser. Source documents are never stored permanently on remote database servers.
- **Strict HTTPS & CSP**: External communication is locked down to verified API origins via Content Security Policy and Cloudflare Workers edge proxies.

---

## 2. Third-Party CDN Dependency Inventory

| Dependency | Loaded Version | Source CDN | SRI | Purpose | Privacy & Data Isolation Assessment | Risk Level |
|---|---|---|---|---|---|---|
| **Firebase JS SDK** | 11.6.0 (pinned) | `www.gstatic.com` | ESM CDN | Auth, Firestore Lite, Realtime Database | Connects exclusively to Nodal AI's Firebase project; public Web API key only. | Low |
| **Tailwind CSS** | CDN Runtime | `cdn.tailwindcss.com` | — | Utility-first CSS styling framework | Generates CSS in the browser; transmits zero user data or telemetry. | Medium *(unpinned runtime)* |
| **Mammoth.js** | 1.6.0 (pinned) | `cdnjs.cloudflare.com` | SHA-512 | Client-side Word `.docx` parsing | Operates entirely in browser memory with ZIP-bomb guards; zero outbound requests. | Low |
| **PDF.js** | 4.10.38 (pinned) | `cdnjs.cloudflare.com` | SHA-512 | Mozilla PDF text extraction | Processes PDFs locally with `isEvalSupported: false`; zero outbound transmissions. | Low |
| **Crypto-JS** | 4.2.0 (pinned) | `cdnjs.cloudflare.com` | SHA-512 | Legacy v1/v2 local storage encoding | Runs completely offline; authenticated Web Crypto AES-256-GCM also available. | Low |
| **LZ-String** | 1.5.0 (pinned) | `cdnjs.cloudflare.com` | SHA-512 | String compression for share links | Compresses URL payloads in memory; zero network access. | Low |
| **JSZip** | 3.10.1 (pinned) | `cdnjs.cloudflare.com` | SHA-512 | Archive & PPTX extraction | Reads zip structures locally with entry-count, size, ratio, and XXE checks. | Low |
| **@oddbird/popover-polyfill** | 0.7.3 (pinned) | `unpkg.com` | SHA-384 | Conditional Popover API polyfill | Loaded only if browser lacks native `popover`; pinned with SHA-384 SRI. | Low |
| **Google Fonts (DM Sans / Plus Jakarta Sans)** | Web Font | `fonts.googleapis.com` | — | Typography | Fetches font stylesheets/files; no user identifiers transmitted. | Low |

---

## 3. Data Flow & Subprocessor Disclosures

1. **Cloudflare, Inc. (Workers & R2)**:
   - **Services**: Cloudflare Workers edge API proxy (`/api/*`), Static Assets hosting, and Cloudflare R2 object storage.
   - **Data Transmitted / Stored**: Ephemeral API requests, >30-day archived quizzes, live session archives, and >30-day archived redacted audit logs.
   - **Security**: All edge responses enforce HTTPS/TLS, HSTS preload, strict CSP, CSRF validation, and HMAC-pseudonymized IP rate limiting.

2. **Google LLC / Firebase (Auth, Firestore, Realtime Database)**:
   - **Services**: Firebase Authentication (Email/Password, Google, GitHub, Microsoft OAuth, Anonymous Auth for Live guests), Cloud Firestore, and Realtime Database.
   - **Data Transmitted / Stored**: Authenticated user identity metadata, isolated cloud-synced quiz libraries, retake logs, and Live Multiplayer room state (auto-expiring after 7 days of inactivity).
   - **Access Control**: RS256 JWT verification with server-side token revocation checks and per-user isolation.

3. **Google LLC / Gemini & Gemma AI**:
   - **Endpoint**: `https://generativelanguage.googleapis.com` (proxied via Cloudflare Workers `/api/generate-quiz`).
   - **Data Transmitted**: Ephemeral prompt text constructed from client-extracted study notes.
   - **Data Retention**: Processed ephemerally with no permanent document storage or model training retention.
   - **Secret Protection**: The `GEMINI_API_KEY` is securely stored in Cloudflare Workers secrets and is never exposed to the client.

4. **Resend, Inc. (Transactional Email OTP)**:
   - **Endpoint**: `https://api.resend.com` (invoked server-side from Cloudflare Workers).
   - **Data Transmitted**: User email address and 6-digit verification code.
   - **Security**: HMAC-SHA256 OTP hashes stored with 10-minute TTL, atomic single-use / attempt-counter enforcement (`currentDocument.updateTime` preconditions), and 5-attempt lockout.

5. **Link Shorteners (TinyURL / CleanURI)**:
   - **Endpoint**: `https://tinyurl.com` and `https://cleanuri.com`.
   - **Data Transmitted**: Encoded quiz URL hash string (only when user explicitly requests a share link).
   - **Fallback**: If external shorteners are unavailable or blocked, the application returns the original full URL with zero degradation.

---

## 4. Security Hardening Controls Implemented

- **CORS & CSRF Lockdown**: Wildcard `*` removed from all edge endpoints; Fetch Metadata (`sec-fetch-site: cross-site`) and Origin/CSRF validation enforced across all state-changing routes.
- **Distributed Rate Limiting & Server-Enforced Quotas**: Atomic distributed rate limiting (Cloudflare KV `RATE_LIMIT_KV` or Firestore `serverRateLimits` fixed-window increments) across OTP, Admin, Compliance, Deletion, and Cloud Sync endpoints; Guest (1/3h, max 10 Qs, local-only), Free (5/3h, 1/3m, max 50 Qs, 50 MB cloud), and Pro (25/3h, 5/3m, max 100 Qs, 250 MB cloud).
- **Bot Protection**: Honeypot trap (`website_url_hp`) enforced client & server-side, plus native Cloudflare Turnstile (`TURNSTILE_SECRET_KEY`) and Firebase App Check (`ENFORCE_APP_CHECK=true`) verification hooks.
- **Path Traversal & IDOR Protection**: Strict Firestore/RTDB segment validation rejecting `.`, `..`, slashes, query/fragment chars, and prototype-pollution keys; owner-scoped R2 key verification on share & archive reads; strict Firestore `hasOnly` allowlists on `users` and `sharedQuizzes`.
- **Upload & Archive Hardening**: Client-side file count (10 max), per-file (25 MB) / total (50 MB) / import (5 MB) size caps, magic-byte signature validation, OOXML ZIP-bomb (entry count, 60 MB uncompressed cap, 120:1 ratio) and XML `<!ENTITY` guards.
- **Prompt Injection Defense**: Edge filtering scans for adversarial instruction override keywords before dispatching payloads to the AI model.
- **HTTPS, HSTS & Uniform Security Headers**: Explicit Worker HTTP → HTTPS `301` redirect, HSTS (`preload`, 2-year max-age), CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Permissions-Policy`, `COOP`, and `CORP` enforced across all static, API, error, and auth proxy responses.
- **CI Security Scanning**: Bitbucket Pipelines runs `gitleaks` secret scanning and automated unpinned `@latest` CDN checks before mirroring.
