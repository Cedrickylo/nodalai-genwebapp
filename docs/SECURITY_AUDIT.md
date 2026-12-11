# Third-Party SDK & Dependency Security Audit

Date: December 11, 2026  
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

| Dependency | Loaded Version | Source CDN | Purpose | Privacy & Data Isolation Assessment | Risk Level |
|---|---|---|---|---|---|
| **Tailwind CSS** | CDN Runtime | `cdn.tailwindcss.com` | Utility-first CSS styling framework | Generates CSS in the browser; transmits zero user data or telemetry. | Low |
| **Mammoth.js** | 1.6.0 | `cdnjs.cloudflare.com` | Client-side Word `.docx` parsing | Operates entirely in browser memory; no external network requests made during parsing. | Low |
| **PDF.js** | 4.10.38 | `cdnjs.cloudflare.com` | Mozilla PDF text extraction | Processes PDF files locally inside HTML5 Canvas/Worker context without outbound transmissions. | Low |
| **Crypto-JS** | 4.2.0 | `cdnjs.cloudflare.com` | Client-side AES-256 encoding/obfuscation | Encodes local quiz records and exported `.nodal` backups; runs completely offline. | Low |
| **LZ-String** | 1.5.0 | `cdnjs.cloudflare.com` | String compression for share links | Compresses URL payloads in memory; zero network access. | Low |
| **JSZip** | 3.10.1 | `cdnjs.cloudflare.com` | Archive & PPTX extraction | Reads zip structures locally in memory; zero network access. | Low |
| **Google Inter Font** | Web Font | `fonts.googleapis.com` | Typography | Fetches standard font faces; no user identifiers transmitted. | Low |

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
   - **Security**: Salted SHA-256 OTP hashes stored with 10-minute TTL, single-use enforcement, and 5-attempt lockout.

5. **Link Shorteners (TinyURL / CleanURI)**:
   - **Endpoint**: `https://tinyurl.com` and `https://cleanuri.com`.
   - **Data Transmitted**: Encoded quiz URL hash string (only when user explicitly requests a share link).
   - **Fallback**: If external shorteners are unavailable or blocked, the application returns the original full URL with zero degradation.

---

## 4. Security Hardening Controls Implemented

- **CORS Lockdown**: Wildcard `*` removed from all edge endpoints; cross-origin requests are restricted to approved domains (`https://nodal.cedrickylo.cc`).
- **Request Throttling & Server-Enforced Quotas**: Guest (1/3h, max 10 Qs, local-only), Free (5/3h, 1/3m, max 50 Qs, 50 MB cloud), and Pro (25/3h, 5/3m, max 100 Qs, 250 MB cloud), plus HMAC-pseudonymized IP rate limiting.
- **Prompt Injection Defense**: Edge filtering scans for adversarial instruction override keywords before dispatching payloads to the AI model.
- **Payload Caps**: Strict request body limits and character prompt limits prevent edge resource exhaustion.
- **HSTS & Security Headers**: Strict-Transport-Security (`preload`, 2-year max-age), CSP, X-Frame-Options, X-Content-Type-Options, and Permissions-Policy enforced across all responses.
