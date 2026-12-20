# Nodal AI — AI-Powered Quiz Generator & Interactive Study Companion

<div align="center">
  <img src="icons/icon.svg" width="112" height="112" alt="Nodal AI Logo" />
  <br /><br />
  <a href="#10-nodal-cloud-sync-firebase--r2--account-dashboard"><img src="https://img.shields.io/badge/Platform-Web%20%7C%20PWA-blue.svg" alt="Platform" /></a>
  <a href="https://deepmind.google/technologies/gemini/"><img src="https://img.shields.io/badge/AI%20Engine-Gemini%20%2F%20Gemma%204-4285F4.svg" alt="AI Engine" /></a>
  <a href="https://workers.cloudflare.com/"><img src="https://img.shields.io/badge/Edge%20%26%20Storage-Cloudflare%20Workers%20%2B%20R2-F38020.svg" alt="Cloudflare Workers + R2" /></a>
  <a href="https://firebase.google.com/"><img src="https://img.shields.io/badge/Auth%20%26%20Sync-Firebase%20%28Auth%20%7C%20Firestore%20%7C%20RTDB%29-FFCA28.svg" alt="Firebase" /></a>
  <a href="#8-1-week-offline-retention--downloads"><img src="https://img.shields.io/badge/Offline%20Mode-1--Week%20Retention-success.svg" alt="Offline Mode" /></a>
  <a href="#terms-of-use"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License" /></a>
  <br /><br />
  <p><b>Turn notes, PDFs, DOCX, and slides into tailored practice quizzes, live multiplayer classroom sessions, and mastery tracking — in seconds.</b></p>
  <p>
    <a href="https://nodal.cedrickylo.cc/"><b>Explore Live App</b></a> •
    <a href="https://github.com/cedrickylo/nodalai-genwebapp/issues"><b>Report Bug</b></a> •
    <a href="https://github.com/cedrickylo/nodalai-genwebapp/issues"><b>Request Feature</b></a> •
    <a href="privacy.html"><b>Privacy Policy</b></a> •
    <a href="terms.html"><b>Terms of Use</b></a>
  </p>
</div>

---

## Table of Contents
- [Purpose of the Website](#purpose-of-the-website)
- [Screenshots & Visual Gallery](#screenshots--visual-gallery)
- [Key Features](#key-features)
  - [1. Universal Multi-Format Document Ingestion](#1-universal-multi-format-document-ingestion)
  - [2. Raw Quiz JSON Pasting & Unified Import Modal](#2-raw-quiz-json-pasting--unified-import-modal)
  - [3. Multi-Model Google Gemini & Gemma 4 AI Engine](#3-multi-model-google-gemini--gemma-4-ai-engine)
  - [4. Flexible Question Formats](#4-flexible-question-formats)
  - [5. Live Quiz Execution, Shortcuts & Native Web Audio](#5-live-quiz-execution-shortcuts--native-web-audio)
  - [6. Live Multiplayer Quizzes Hub](#6-live-multiplayer-quizzes-hub)
  - [7. Remedial Quiz Generator](#7-remedial-quiz-generator)
  - [8. 1-Week Offline Retention & Downloads](#8-1-week-offline-retention--downloads)
  - [9. Quiz Statistics, Search, Quiz Editor & Incremental Loading](#9-quiz-statistics-search-quiz-editor--incremental-loading)
  - [10. Nodal Cloud Sync (Firebase + R2) & Account Dashboard](#10-nodal-cloud-sync-firebase--r2--account-dashboard)
  - [11. Portable Backups (`.nodal` v2), Local Encryption & Legacy Puter Migration](#11-portable-backups-nodal-v2-local-encryption--legacy-puter-migration)
  - [12. Standalone Admin Console (`/admin`)](#12-standalone-admin-console-admin)
  - [13. Privacy, COPPA Compliance & Cookie Controls](#13-privacy-coppa-compliance--cookie-controls)
  - [14. Two-Axis Appearance System (Display Modes & Workspace Themes)](#14-two-axis-appearance-system-display-modes--workspace-themes)
  - [15. Accessibility, Shared UI Motion & Orientation Guard](#15-accessibility-shared-ui-motion--orientation-guard)
- [Project Structure](#project-structure)
- [System Architecture & Data Handling](#system-architecture--data-handling)
- [Privacy Policy](#privacy-policy)
- [User Data Deletion](#user-data-deletion)
- [Frequently Asked Questions (FAQ)](#frequently-asked-questions-faq)
- [Contributing Guide](#contributing-guide)
- [Code of Conduct](#code-of-conduct)
- [Legal Disclaimer](#legal-disclaimer)
- [Terms of Use](#terms-of-use)

---

## Purpose of the Website

### The Problem
Studying from dense lecture presentations, 60-page PDF textbooks, and technical documents is inherently passive. Active recall and self-testing are proven to be among the most effective study techniques, yet creating practice questions manually takes hours away from actual learning. Existing automated tools frequently suffer from:
- Requiring paid subscriptions or accounts before allowing a single question to be generated.
- Retaining users' private study documents on external servers.
- Failing completely offline or on unstable classroom networks.
- Returning malformed, repetitive, or truncated AI responses without recovery mechanisms.

### The Nodal AI Solution
**Nodal AI** is a privacy-first, client-driven interactive study companion, solo quiz engine, and live multiplayer classroom platform. Students, educators, and lifelong learners can drop in their study documents and immediately generate structured practice assessments.

- **Zero Friction**: Works immediately in guest mode with full document parsing, local quiz storage, testing, review, and offline caching — no mandatory sign-up required.
- **Client-Side Document Parsing**: Source documents are parsed directly in the browser and never permanently stored on remote servers.
- **Resilient Multi-Model AI Engine**: Server-authoritative routing across Google Gemini and Gemma 4 models with cooldown failover and automatic JSON self-correction.
- **Live Multiplayer & Solo Mastery**: Study solo with remedial missed-question quizzes and retake analytics, or host real-time multiplayer rooms with QR invites and live leaderboards.
- **True Offline Practice**: Installed PWA shell plus cached offline quizzes let you practice, score, and review with zero internet connection.

---

## Screenshots & Visual Gallery

All screenshots below are full-page captures of the current Nodal AI interface in the default **Modern Dark** preset (`#0f1115` / `#161920`), featuring the updated logo and navigation layout. You can switch Display Mode (**System**, **Light**, **Dark**) and Workspace Theme (**Modern**, **Matcha Desk**, **Sienna Paper**, **Iris Studio**) anytime in **Account → Appearance**.

### Homepage & Document Ingestion
*Refreshed sidebar navigation with the new Nodal AI logo, quick **Select Documents**, **Import Quiz**, **Join Live Quiz**, and saved **Quiz History** cards.*

![Homepage Full-Page Preview](docs/screenshots/homepage_preview.png)

---

### Nodal Account Sign-In Portal
*Unified authentication portal with Email & Password, **Continue as guest**, **Google**, **GitHub**, and **Microsoft** OAuth, plus the **Migrate from Legacy Puter Account** wizard for returning users.*

![Sign-In Portal Full-Page Preview](docs/screenshots/signin_portal.png)

---

### Live Multiplayer Quizzes Hub (`#live-quizzes`)
*Dedicated hub for hosting real-time multiplayer quiz rooms, joining by 6-character code, tracking hosted/joined KPIs, average accuracy, `#1` wins, and reviewing past sessions.*

![Live Quizzes Hub Full-Page Preview](docs/screenshots/live_quizzes_hub.png)

---

### Interactive Quiz Engine (`#quiz`)
*Focused quiz card with question/type badges, live correct/wrong counters, `1`–`4` keyboard shortcuts, native Web Audio SFX toggle, save & sync, and verification disclaimer.*

![Interactive Quiz Interface Full-Page Preview](docs/screenshots/quiz_interface.png)

---

### Quiz Results & Remedial Actions (`#results`)
*Instant accuracy breakdown with progress bar, stat tiles, **Review Quiz**, **Create Remedial Quiz** for missed items, and 1-click **Host Live Quiz**.*

![Quiz Results Full-Page Preview](docs/screenshots/quiz_results.png)

---

### Full-Page Quiz Review & Answer Explanations (`#review`)
*Complete question-by-question answer key covering Multiple Choice, True/False, and Identification items with color-coded grading and explanations.*

![Quiz Review Full-Page Preview](docs/screenshots/quiz_review.png)

---

### Quiz Statistics & Retake History (`#statistics`)
*Longitudinal retake metrics (Total Retakes, Average Score, Best Score, Latest Session) paired with per-take review shortcuts.*

![Quiz Statistics Full-Page Preview](docs/screenshots/quiz_statistics.png)

---

### Standalone Admin Console (`/admin`)
*Isolated administrator authentication gate backed by verified admin claims, CSRF checks, live room moderation, user quota controls, and redacted audit logging.*

![Admin Console Full-Page Preview](docs/screenshots/admin_console.png)

```mermaid
flowchart LR
    A["PDF / DOCX / PPTX / Notes / CSV / HTML"] --> B["Client-Side Browser Extraction"]
    B --> C["Cloudflare Workers Edge Proxy"]
    C --> D["Gemini / Gemma 4 Multi-Model Router"]
    D --> E["Self-Correction & Validation"]
    E --> F["Solo Interactive Quiz & Native Web Audio"]
    E --> G["Live Multiplayer Rooms (RTDB + QR)"]
    F --> H["Results, Remedial Quizzes & Statistics"]
    F --> I["1-Week Offline Storage (Cache API)"]
    G --> H
    H --> J["Firebase Sync + Cloudflare R2 Archives"]
```

---

## Key Features

### 1. Universal Multi-Format Document Ingestion
- **Supported Extensions**: `.pdf`, `.docx`, `.doc`, `.pptx`, `.ppt`, `.txt`, `.md`, `.rtf`, `.odt`, `.csv`, and `.html` (validated in `scripts/quiz/fileHandling.js`).
- **In-Browser Extraction**: Uses `pdf.js` (with `isEvalSupported: false`) for PDFs, `mammoth.js` for Word documents, and `JSZip` to parse PowerPoint slide XML trees — raw files are never uploaded to external file storage.
- **Upload & Archive Hardening**: Client-side limits cap uploads at **10 files**, **25 MB** per file, **50 MB** combined (and **5 MB** for JSON/text imports), with magic-byte header validation, OOXML ZIP-bomb guards (max 600 entries, 60 MB uncompressed, 120:1 ratio), and XML `<!ENTITY` (XXE) checks.
- **Drag & Drop Overlay**: Drop files anywhere on the Home screen with visual guidance (`#home-drag-overlay`).
- **Multi-File Combining & Caching**: Combine multiple lecture slides or notes into one unified quiz set, with session caching for instant re-parsing.

### 2. Raw Quiz JSON Pasting & Unified Import Modal
- **External AI Compatibility**: Generate quizzes in ChatGPT, Claude, Gemini Web, or DeepSeek and paste raw JSON or markdown-fenced ```` ```json ```` blocks straight into Nodal AI.
- **Unified Import Dialog (`#import-choice-modal`)**: Pick between importing a saved `.json` / `.nodal` file from disk or pasting raw quiz JSON text directly.

### 3. Multi-Model Google Gemini & Gemma 4 AI Engine
- **Cloudflare Workers Edge Proxy (`/api/generate-quiz`)**: Keeps API keys and server secrets strictly isolated away from client code.
- **Server-Authoritative Multi-Model Router (`api/_modelRouter.js`)**: Dynamically routes across Gemini workhorse/smart models (`gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-3.5-flash-lite`, `gemini-3.6-flash`, `gemini-3.8-flash`, `gemini-4-hydrogen`, etc.) with Gemma 4 overflow (`gemma-4-31b-it`, `gemma-4-26b-a4b-it`) and per-model cooldown tracking.
- **Intelligent Self-Correction Loop**: Detects malformed or partial JSON, heals responses, and aligns question counts to your configured target.
- **Copy Prompt & Paste JSON Fallback**: Provides an instant offline/outage fallback so generation workflows never dead-end.

### 4. Flexible Question Formats
- **Multiple Choice**: Randomized 4-option choices with keyboard shortcuts (`1`–`4`).
- **True / False**: Binary recall items automatically normalized from boolean or text answers.
- **Identification**: Free-form input with case-insensitive and whitespace normalization.
- **Enumeration**: Multi-item sequence and list recall questions.
- **Mixed Mode**: Balances multiple formats together with clear type breakdown badges.

### 5. Live Quiz Execution, Shortcuts & Native Web Audio
- **Native Web Audio Synthesizer (`scripts/quizAudio.js`)**: Zero-dependency Web Audio API chimes for correct/wrong feedback — completely offline-capable, zero latency, and mute-toggleable (replaces legacy Tone.js CDN).
- **Full Keyboard Navigation**: Supports keyboard shortcuts across both solo and live quiz sessions (including `1`–`4` option selection and mobile keyboard viewport handling).
- **Timer & Grading Controls**: Choose Per-Question Countdown, Total Quiz Duration, or Untimed modes, plus Summary-Only, Second Chance, and Allow Change rules.
- **Save, Sync & Resume**: Pause mid-quiz, save locally or to cloud, and resume seamlessly where you left off.
- **AI Accuracy Notice**: Subtle verification reminders directly beneath quiz and review views.

### 6. Live Multiplayer Quizzes Hub
- **Dedicated `#live-quizzes` View**: Summary KPIs (Hosted, Joined, Avg Accuracy, `#1` Wins), 1-click **Host a Live Quiz**, and upfront room-availability checking when joining by 6-character code or `?join=CODE` invite link.
- **Inline QR Invites (`scripts/liveQr.js`)**: Generates crisp vector SVG QR codes right in the lobby for fast classroom joining.
- **Rich Host & Pacing Controls**: Host-as-Player mode, Synchronized Wait vs. Self-Paced Race progression, Per-Player Random Question Order, Lobby Settings editing, Lock Room, Pause / Resume / `+10s`, Retry Same Room rematch, and CSV report export.
- **Always-Accessible Standings & Reactions**: Live leaderboard modal, mobile React popover, screen-level floating emoji reactions, and audio cues.
- **Consolidated Multi-Take Live Stats & 7-Day Expiry**: Repeated takes from *Host Again* / *Retry Same Room* roll into a single card with a take selector (`All Takes` / `Take N`), strict per-user privacy filtering, dedicated `#live-taken` and `#live-hosted` full-list views, and automatic room closure after 7 days of inactivity.

### 7. Remedial Quiz Generator
- Missed questions are automatically grouped after each finished attempt.
- Click **Create Remedial Quiz** on the Results screen to launch a focused practice session containing only the questions you missed.

### 8. 1-Week Offline Retention & Downloads
- **Offline Quiz Cache (`nodal-offline-quizzes-v1`)**: Save quizzes directly to device storage for offline practice during commutes or exams.
- **1-Week Retention & Renewal**: Tracks cache expiry with a 1-click **Renew** option and real-time storage usage view.

### 9. Quiz Statistics, Search, Quiz Editor & Incremental Loading
- **Per-Quiz Retake Tracking**: Compares Total Retakes, Average Score, Best Score, and Latest Session timestamps.
- **Full Historical Test Review & Quiz Editor**: Reopen any past take with complete answer keys, graded highlights, and explanations, or edit saved quizzes in place.
- **Global Search & Filtering (`#history-search-view`)**: Press `/` from anywhere in the app to search across **Quiz History**, **Recently Taken Live Quizzes**, and **Hosted Live Quizzes** with filters (difficulty, type, offline availability, date range, accuracy/participants, question count), local recent search history, FLIP-animated list updates, and `Esc` to return directly to your previous view.
- **Optimistic Delete with Undo**: Deleting quizzes or hosted reports animates smoothly with an undo toast before final removal.
- **Non-Blocking Startup & Skeleton Loaders**: Content-matched shimmer skeletons across Account, History, Live Quizzes, and Load More controls; desktop Home displays the 3 most recent quizzes while full lists load 10 cards at a time on demand.

### 10. Nodal Cloud Sync (Firebase + R2) & Account Dashboard
- **Multi-Provider Authentication**: Sign in or link/unlink **Email & Password**, **Google**, **GitHub**, and **Microsoft** accounts (plus Anonymous Auth for temporary Live guests).
- **Unique Usernames & Custom Display Names**: Live availability checks on `@username` paired with customizable display names, Add Password, Email Verification, and 2-Step Change Email.
- **Cloud Sync + Automated R2 Archiving**: Syncs across devices via Cloud Firestore & Realtime Database with adaptive long-polling fallback, incremental batching, and automatic Cloudflare R2 archiving for quizzes and audit logs older than 30 days.
- **Resend Email OTP Step-Up Verification (`api/otp.js`, `api/_otp.js`)**: HMAC-SHA256 6-digit OTP hashes stored in Firestore `otpChallenges` (10-minute TTL, atomic single-use / attempt-counter enforcement via `currentDocument.updateTime` preconditions, 5-attempt lockout, and 12-hour Admin OTP sessions) protect sensitive account and admin operations.
- **Server-Enforced Quotas, Cooldowns & Abuse Protection (`api/_quotas.js`, `api/_security.js`)**:
  - **Guest**: `1` generation / `3 hours`, max `10` questions, local-only storage (HMAC-pseudonymized IP rate limit).
  - **Free**: `5` generations / `3 hours` (max `1` / `3 minutes`), max `50` questions, `50 MB` cloud storage.
  - **Pro**: `25` generations / `3 hours` (max `5` / `3 minutes`), max `100` questions, `250 MB` cloud storage.
  - **Admin Overrides & Edge Defenses**: Per-account custom quota overrides configurable in `/admin`, in-flight lock & cancel-abuse guards, distributed rate limiting (Cloudflare KV `RATE_LIMIT_KV` or Firestore `serverRateLimits`), honeypot traps, and optional Cloudflare Turnstile / Firebase App Check verification hooks.
- **Storage Breakdown & Self-Service Deletion**: View per-collection cloud storage usage (`scripts/storageBreakdown.js`) and permanently erase your account via **Delete Nodal Profile** or GDPR/CCPA `REQ-DEL-...` deletion requests.

### 11. Portable Backups (`.nodal` v2), Local Encryption & Legacy Puter Migration
- **Domain-to-Domain `.nodal` Backup v2 (`nodal-migration-v2`)**: Export and import your quiz library, retake histories, Live Taken & Live Hosted reports, offline download metadata, and portable quiz defaults in a single `.nodal` file (up to 50 MB on import, with automatic prototype-pollution and sensitive-key stripping). Export files use client-side AES-256 encoding/obfuscation via CryptoJS — not user-keyed zero-knowledge encryption; keep exported files private.
- **Upgraded Local Storage Encryption (`scripts/quiz/quizCrypto.js`)**: New local quiz storage writes use a per-device CSPRNG 256-bit key (`NODAL_ENC_v2:`) alongside authenticated Web Crypto AES-256-GCM helpers (`NODAL_GCM_v1:` with PBKDF2-SHA256), while preserving backwards-compatible decryption for legacy v1 records.
- **Legacy Puter Migration Wizard**: Guided migration flow for returning Nodal AI Puter users to safely transfer existing quizzes and history into a Nodal Account.

### 12. Standalone Admin Console (`/admin`)
- Completely isolated from standard user sessions (`admin.html`, `scripts/adminPage.js`, `api/admin/*`) with dedicated Email OTP step-up verification and synchronized Appearance theme support.
- Provides live KPI metrics, Live Multiplayer room monitoring and moderation, user account management (plans, quota overrides, suspension, session revocation), pending deletion request execution/cancellation, and archived audit logs.

### 13. Privacy, COPPA Compliance & Cookie Controls
- **Sitewide Age Verification & Minor Protection (`api/compliance/*`)**: Enforced across the site via consolidated compliance endpoints (`verify-age.js`, `guardian-action.js`, `resend-guardian-email.js`, `upgrade-guest.js`). Users under 13 are blocked from accounts and guest logs; users aged 13–17 require parent/guardian email approval for full accounts or attestation for temporary guest sessions (auto-expiring after 30 days).
- **Cookie & Storage Preferences**: Granular local cache and authentication persistence controls.
- **Dedicated Legal & AI Discovery Docs**: Standalone [privacy.html](privacy.html), [terms.html](terms.html), [llms.txt](llms.txt), [robots.txt](robots.txt), and [sitemap.xml](sitemap.xml).

### 14. Two-Axis Appearance System (Display Modes & Workspace Themes)
- **Independent Display Mode & Workspace Theme (`scripts/helpers/themeManager.js`)**:
  - **Display Mode (`nodal_color_mode`)**: Choose **System** (tracks OS `prefers-color-scheme` live), **Light**, or **Dark**.
  - **Workspace Theme Presets (`nodal_theme_preset`)**: Pick from **Modern** (default), **Matcha Desk**, **Sienna Paper**, and **Iris Studio** — each crafted with dual light/dark palettes and synchronized `theme-color` / `color-scheme` meta tags.
- **Pre-Paint & Cross-Tab Sync**: Inline pre-paint scripts apply your saved mode and preset instantaneously with zero flash across `index.html`, `admin.html`, `privacy.html`, `terms.html`, and `404.html`, synced across open tabs with smooth View Transitions (`document.startViewTransition`) when motion is enabled.

### 15. Accessibility, Shared UI Motion & Orientation Guard
- **Shared UI Micro-Interactions (`scripts/helpers/uiMotion.js`)**: Sliding tab indicators, interruptible animated number counters, WAAPI directional slides, FLIP animated list sorting/filtering, smooth collapsible cards, SVG copy-to-checkmark icon morphing, and animated delete/undo restoration feedback.
- **Reduce Motion & Reduce Transparency/Blur**: Account-level toggles honoring `prefers-reduced-motion` and `prefers-reduced-transparency` (auto-enabling reduced blur on low-memory/low-core or Save-Data devices before first paint to prevent flash).
- **60fps Compositor Transitions & Typography**: Hardware-accelerated transforms (`translate3d`, `opacity`), keyboard skip links, ARIA radio-group & dialog labeling, and `DM Sans` / `Plus Jakarta Sans` fonts.
- **Device Orientation Lock Check**: Respects OS portrait/orientation locks without forcing PWA auto-rotation overrides.

---

## Project Structure

Complete repository structure (**137 tracked files**, excluding all entries matched by [`.gitignore`](.gitignore) such as `.env.local`, `.dev.vars`, `node_modules/`, and `scripts/firebaseConfig.local.js`):

```text
nodalai-genwebapp/
├── .well-known/
│   └── web-app-origin-association      # Web app origin association metadata
├── api/
│   ├── account/
│   │   ├── deletion-action.js          # Confirm/cancel user account deletion actions
│   │   └── request-deletion.js         # Create GDPR/CCPA/RA 10173 deletion requests
│   ├── admin/
│   │   ├── _adminGuard.js              # Server-side admin auth, RBAC & CSRF guard
│   │   ├── audit-logs.js               # Admin audit log retrieval
│   │   ├── cancel-deletion.js          # Cancel scheduled account deletion
│   │   ├── deletion-requests.js        # List formal deletion requests
│   │   ├── execute-deletion.js         # Execute cascading account/data purge
│   │   ├── live-actions.js             # Moderate/pause/lock/close Live Quiz rooms
│   │   ├── live-sessions.js            # Monitor active & archived Live Quiz rooms
│   │   ├── logout.js                   # Isolated admin session logout
│   │   ├── metrics.js                  # Platform KPI & usage metrics endpoint
│   │   ├── pending-deletions.js        # List pending 30-day scheduled deletions
│   │   ├── session.js                  # Verify/create isolated admin session
│   │   ├── user-actions.js             # Plan, quota override, suspend & role actions
│   │   ├── user-detail.js              # Inspect single user account record
│   │   └── users.js                    # Paginated admin user directory
│   ├── compliance/
│   │   ├── guardian-action.js          # Handle parent/guardian approval actions
│   │   ├── resend-guardian-email.js    # Re-send guardian verification email
│   │   ├── upgrade-guest.js            # Upgrade verified guest session to full account
│   │   └── verify-age.js               # COPPA / minor age verification handler
│   ├── _accountDeletion.js             # Shared cascading deletion & 30-day sweep logic
│   ├── _audit.js                       # Redacted structured audit logger
│   ├── _compliance.js                  # Age-gate & guardian compliance helpers
│   ├── _expiredShares.js               # Expired share links & R2/room cleanup
│   ├── _firebaseServer.js              # Firebase Admin/REST verification & Firestore ops
│   ├── _liveStats.js                   # Server-side Live Quiz statistics helpers
│   ├── _migrateSession.js              # Legacy Puter migration session handling
│   ├── _modelRouter.js                 # Multi-model Gemini & Gemma 4 routing + cooldowns
│   ├── _otp.js                         # HMAC-SHA256 6-digit OTP & Admin OTP sessions
│   ├── _quotas.js                      # Server-authoritative tier quotas & cooldowns
│   ├── _r2Storage.js                   # Cloudflare R2 archive read/write/delete helpers
│   ├── _resend.js                      # Resend transactional email client
│   ├── _security.js                    # CORS, CSRF, distributed rate limit & IP HMAC
│   ├── cloud-sync.js                   # Cloud sync API & daily scheduled cleanup route
│   ├── data-deletion-request.js        # Public/in-app deletion request handler
│   ├── firebase-config.js              # Runtime Firebase config & migration routing
│   ├── generate-quiz.js                # Edge AI quiz generation endpoint
│   └── otp.js                          # Email OTP verification endpoint (/api/otp & /api/auth-otp)
├── docs/
│   ├── screenshots/
│   │   ├── admin_console.png           # Standalone /admin console screenshot
│   │   ├── homepage_preview.png        # Homepage & Quiz History screenshot
│   │   ├── live_quizzes_hub.png        # Live Quizzes Hub screenshot
│   │   ├── quiz_interface.png          # Interactive Quiz Engine screenshot
│   │   ├── quiz_results.png            # Quiz Results & Remedial Actions screenshot
│   │   ├── quiz_review.png             # Full-page Quiz Review screenshot
│   │   ├── quiz_statistics.png         # Quiz Statistics & Retake History screenshot
│   │   └── signin_portal.png           # Nodal Account Sign-In Portal screenshot
│   └── SECURITY_AUDIT.md               # Third-party SDK & subprocessor security audit
├── icons/
│   ├── icon-180.png                    # Apple Touch icon (180x180)
│   ├── icon-192.png                    # PWA icon (192x192)
│   ├── icon-512.png                    # PWA icon (512x512)
│   ├── icon-maskable-192.png           # Maskable PWA icon (192x192)
│   ├── icon-maskable-512.png           # Maskable PWA icon (512x512)
│   ├── icon.svg                        # Primary vector logo (new Nodal AI "N" icon)
│   └── og-preview.jpg                  # Open Graph / Twitter social preview card
├── scripts/
│   ├── adapters/
│   │   └── firebaseAdapter.js          # Firebase Auth, Firestore & RTDB client adapter
│   ├── admin/
│   │   ├── deployRtdbRules.mjs         # CLI helper to deploy RTDB security rules
│   │   └── setAdminClaim.mjs           # CLI helper to grant admin custom claims
│   ├── helpers/
│   │   ├── accountUi.js                # Account dashboard, OAuth linking & settings UI
│   │   ├── appBootstrap.js             # App startup, splash & non-blocking boot flow
│   │   ├── bridges.js                  # Cross-module UI/state helper bridges
│   │   ├── cloudSync.js                # Incremental sync, batching & polling fallback
│   │   ├── compliance.js               # Age verification, guardian & cookie modals
│   │   ├── deepLinks.js                # ?s=, ?share= & ?join= deep-link capture
│   │   ├── deviceAndSw.js              # SW updates, orientation & reduced-motion checks
│   │   ├── formatters.js               # Date, text & badge formatting utilities
│   │   ├── modals.js                   # GPU modal animations, alerts & keyboard offset
│   │   ├── quizCustomize.js            # Quiz customization panel & rules controls
│   │   ├── quotas.js                   # Client-side quota display & cooldown timers
│   │   ├── router.js                   # Hash routing & view transition management
│   │   ├── shareModal.js               # Quiz share link compression & dialog UI
│   │   ├── stickyHeader.js             # Scroll-reactive sticky header transitions
│   │   ├── themeManager.js             # Two-axis Display Mode & Workspace Theme manager
│   │   └── uiMotion.js                 # Shared WAAPI, FLIP, sliding tabs & micro-interactions
│   ├── quiz/
│   │   ├── fileHandling.js             # Multi-format parsing, magic-byte/ZIP guards & import
│   │   ├── quizCrypto.js               # Per-device v2 AES-256, Web Crypto AES-GCM & migration
│   │   ├── quizExecution.js            # Live quiz loop, grading, timers & shortcuts
│   │   ├── quizGeneration.js           # AI generation flow, progress UI & self-healing
│   │   ├── quizHistory.js              # Home/History rendering, Quiz Editor & pagination
│   │   ├── quizHistorySearch.js        # Global search & filtering across solo/live history
│   │   ├── quizMigration.js            # .nodal backup v2 export/import & sanitization
│   │   ├── quizOffline.js              # 1-week offline download cache & renewal
│   │   ├── quizResults.js              # Score summary & remedial quiz generation
│   │   ├── quizStatistics.js           # Per-quiz retake analytics & review launcher
│   │   └── quizUtils.js                # Quiz normalization & option reset helpers
│   ├── adminPage.js                    # Standalone Admin Console client controller
│   ├── aiService.js                    # Client wrapper for /api/generate-quiz
│   ├── auditLogger.js                  # Client-side redacted event logging
│   ├── authOtp.js                      # Email OTP step-up verification modal logic
│   ├── authProvider.js                 # Unified Auth state & feature-access checks
│   ├── bottomSheet.js                  # Mobile bottom-sheet gesture controller
│   ├── cloudStorage.js                 # Cloud storage quota & persistence manager
│   ├── deleteNotification.js           # Optimistic delete notifications with undo
│   ├── domainMigration.js              # Legacy Puter → Nodal Account migration wizard
│   ├── firebaseConfig.js               # Runtime Firebase SDK initialization
│   ├── firebaseConfig.local.example.js # Template for local Firebase override config
│   ├── helpers.js                      # Re-export hub for scripts/helpers/*
│   ├── liveMultiplayer.js              # Full Live Multiplayer quiz engine (RTDB)
│   ├── liveQr.js                       # Zero-dependency SVG QR code generator
│   ├── liveStats.js                    # Consolidated multi-take Live statistics
│   ├── main.js                         # Application entry point & event wiring
│   ├── networkStatus.js                # Connectivity probing, timeouts & offline guard
│   ├── quiz.js                         # Re-export hub for scripts/quiz/*
│   ├── quizAudio.js                    # Native Web Audio API synthesizer (offline SFX)
│   ├── spring.js                       # Physics-based spring animation utilities
│   ├── state.js                        # Shared app state, DOM refs & constants
│   ├── storageBreakdown.js             # Cloud/local storage breakdown view controller
│   └── tutorial.js                     # First-launch & Live interactive tours
├── src/
│   └── worker.js                       # Cloudflare Worker entry, API router & cron jobs
├── _headers                            # HTTP security & CSP headers configuration
├── .assetsignore                       # Static asset exclusions for Cloudflare Workers
├── .env.example                        # Example environment variable template
├── .gitignore                          # Git ignore rules
├── .gitleaks.toml                      # Gitleaks secret-scanning allowlist config
├── 404.html                            # Custom offline-aware, theme-synced 404 page
├── admin.html                          # Standalone Nodal AI Admin Console page
├── bitbucket-pipelines.yml             # CI/CD: Gitleaks, security/CDN/SW checks & GitHub sync
├── CODE_OF_CONDUCT.md                  # Community Code of Conduct
├── database.rules.json                 # Firebase Realtime Database security rules
├── deploy.sh                           # Deployment automation script
├── dev-migration-servers.mjs           # Local helper servers for migration testing
├── dev-server.mjs                      # Zero-dependency local dev server (static + /api/*)
├── FIREBASE_MIGRATION_PLAN.md          # Firebase migration documentation
├── firestore.indexes.json              # Cloud Firestore composite index definitions
├── firestore.rules                     # Cloud Firestore security rules
├── index.html                          # Main SPA shell & views
├── LICENSE-ASSETS.md                   # Visual asset & icon licensing notice
├── llms.txt                            # Machine-readable summary for AI assistants
├── manifest.json                       # PWA Web App Manifest
├── privacy.html                        # Standalone Privacy Policy page
├── README.md                           # Project documentation (this file)
├── robots.txt                          # Crawler indexing directives
├── sitemap.xml                         # XML sitemap
├── styles.css                          # Custom styles, multi-theme tokens & GPU animations
├── sw.js                               # Service Worker (nodal-ai-cache-v226)
├── terms.html                          # Standalone Terms & Conditions page
└── wrangler.jsonc                      # Cloudflare Workers, R2 & cron configuration
```

---

## System Architecture & Data Handling

### Storage Layers
Nodal AI prioritizes client-side data sovereignty with optional isolated cloud sync:

| Storage Layer | Key / Resource | Purpose |
| :--- | :--- | :--- |
| **`localStorage`** | `AIQuizGeneratorDB_v4` | Encrypted local quiz library (`NODAL_ENC_v2:` per-device CSPRNG key with legacy v1 compatibility) |
| **`localStorage`** | `nodal_device_storage_key_v2` | Per-device CSPRNG 256-bit key used for local `NODAL_ENC_v2:` quiz storage |
| **`localStorage`** | `nodal_quiz_takes_v1` | Longitudinal score logs, timestamps, and user response records |
| **`localStorage`** | `AIQuizInProgress` | Auto-saved in-progress quiz state for seamless resume |
| **`localStorage`** | `nodal_offline_downloads_v1` | 1-week offline retention registry and renewal metadata |
| **`localStorage`** | `nodal_live_hosted_history_v1`, `nodal_live_joined_history_v1`, `nodal_live_active_rooms_v1` | Cached Live Multiplayer history and active room pointers |
| **`localStorage`** | `nodal_color_mode`, `nodal_theme_preset` | Two-axis Appearance settings (`system`/`light`/`dark` × `modern`/`matcha`/`sienna`/`iris`) |
| **`localStorage`** | `nodal_local_recent_searches_v1` | Local recent search queries (up to 30 entries; stripped from `.nodal` exports) |
| **`localStorage`** | `nodal_reduce_motion`, `nodal_reduce_transparency` | Accessibility preferences for motion and blur/transparency |
| **`sessionStorage`** | `nodal_last_review_take` | Active review take payload preserved across tab refreshes |
| **Cache API** | `nodal-ai-cache-v226` | Pre-cached PWA app shell, ES modules, styles, icons, and Firebase SDK |
| **Cache API** | `nodal-offline-quizzes-v1` | Downloaded offline quiz payloads and take histories |
| **Firebase (Firestore & RTDB)** | `users/{uid}/...`, `liveRooms/...`, `otpChallenges/...`, `serverRateLimits/...` | Isolated cloud-synced quizzes, retake logs, Live Multiplayer state, OTP challenges, and distributed rate limits |
| **Cloudflare R2** | `nodal-quiz-storage` | Cold object storage for >30-day archived quizzes, live session archives, and >30-day audit logs |

### Scheduled Cloudflare Worker Jobs & Edge Routing (`src/worker.js` & `wrangler.jsonc`)
- **`0 3 * * *` (Daily)**: Cleans up expired share links, stale R2 artifacts, and inactive Live Multiplayer rooms (>7 days).
- **`0 */6 * * *` (Every 6 hours)**: Sweeps and executes expired 30-day pending account deletions.
- **Uniform Edge Hardening**: Enforces HTTP → HTTPS `301` redirects, HSTS preload, strict CSP/CORS/CSRF headers, a `1 MB` API body cap, and routes `/api/*` (including `/api/otp` & `/api/auth-otp`) and `/__/auth/*` directly through the Worker before static asset fallback.

### Client-Side Document Processing
When you select a document (PDF, Word, PowerPoint, text, CSV, or HTML):
1. The file is read directly in browser memory and parsed strictly client-side (`pdf.js`, `mammoth.js`, and `JSZip`).
2. Raw source files are **never uploaded** to an external file server.
3. Only the sanitized, extracted text required to generate questions is sent ephemerally over TLS to `/api/generate-quiz` on Cloudflare Workers.
4. Once generation completes, the temporary text buffer is discarded.

---

## Privacy Policy

**Effective Date:** December 11, 2026

At Nodal AI, your educational materials and study habits are strictly your private business. See the full standalone [Privacy Policy](privacy.html) for complete details.

1. **Zero Tracking & Zero Advertising**: No third-party ad networks, tracking pixels, cross-site telemetry, or data brokerage analytics.
2. **No Document Retention**: Source documents are extracted locally in your browser and transmitted ephemerally for quiz generation without permanent storage or AI model training retention.
3. **Guest Mode Sovereignty**: Use Nodal AI anonymously without an account; local quizzes, scores, and offline downloads stay on your device.
4. **Cloud Sync Transparency & Right to Erasure**: Signed-in libraries are isolated in Firebase Firestore / RTDB (with >30-day archiving to Cloudflare R2) and protected by Resend Email OTP step-up verification.
5. **Portable Backups**: `.nodal` files use client-side AES-256 encoding/obfuscation (not user-keyed zero-knowledge encryption); keep exported `.nodal` files private.

---

## User Data Deletion

Nodal AI supports both **instant self-service deletion** directly in the app and **manual email requests** under GDPR Article 17, CCPA, COPPA, and the Philippine Data Privacy Act of 2012 (RA 10173).

### Method 1: Instant Self-Service Deletion (`Delete Nodal Profile` / `Request Data Deletion`)
1. Open [Nodal AI](https://nodal.cedrickylo.cc/) and navigate to **Account**.
2. Expand **Advanced Options** (available both when signed in and when signed out).
3. Choose either:
   - **Delete Nodal Profile** for direct permanent erasure, or
   - **Request Data Deletion (GDPR / CCPA)** to generate a `REQ-DEL-...` deletion receipt reference first and execute an instant cascading purge.
4. Confirm the two-step prompt by typing `CONFIRM`.

**What is permanently erased:**
- Your Nodal Account authentication profile and reserved `@username` (when signed in)
- All cloud-synced quizzes, retake histories, Cloudflare R2 archives, compliance/consent metadata, and Live Quiz statistics/reports
- All local browser data (`localStorage`, `sessionStorage`), Service Worker caches, and offline downloaded quizzes on that device

### Method 2: Manual Data Deletion Request (Via Email)
1. Email **[support@nodal.cedrickylo.cc](mailto:support@nodal.cedrickylo.cc)** with the subject **`Nodal AI Data Deletion Request`**.
2. Include the **email address** or **`@username`** associated with your account (and your `REQ-DEL-...` reference, if generated).
3. After ownership verification, your account and all associated cloud data are permanently erased within **7–30 days**, with confirmation reply.

---

## Frequently Asked Questions (FAQ)

<details>
<summary><strong>1. Is Nodal AI free to use?</strong></summary>

Yes! Nodal AI is free to use in both **Guest** mode and with a **Free Nodal Account**, with generous server-enforced generation and cloud storage quotas. An optional **Pro** tier increases generation limits (up to 100 questions per generation) and cloud storage from 50 MB to 250 MB.

</details>

<details>
<summary><strong>2. Do I need to create an account to take quizzes?</strong></summary>

No. You can generate, customize, import, take, review, and save quizzes locally as a guest. A Nodal Account (Email & Password, Google, GitHub, or Microsoft) is only needed for cross-device cloud sync, expanded generation limits, and hosting persistent Live Multiplayer history.

</details>

<details>
<summary><strong>3. What file formats and question types are supported?</strong></summary>

- **File formats**: `.pdf`, `.docx`, `.doc`, `.pptx`, `.ppt`, `.txt`, `.md`, `.rtf`, `.odt`, `.csv`, `.html`, plus pasted raw JSON / markdown code blocks and `.nodal` backups.
- **Question formats**: Multiple Choice, True / False, Identification, Enumeration, and Mixed Mode.

</details>

<details>
<summary><strong>4. How do Live Multiplayer Quizzes work?</strong></summary>

Open **Live Quizzes** from the sidebar (or click **Host Live Quiz** on any saved quiz or Results screen) to launch a real-time room with a 6-character join code and SVG QR code. Players join from any device without mandatory accounts, compete with speed/streak scoring and live leaderboards, and inactive rooms auto-expire after **7 days**.

</details>

<details>
<summary><strong>5. How does the Generation Cooldown work?</strong></summary>

Server-side quotas ensure reliable performance for everyone: **Guest** (1/3h, max 10 Qs, local-only), **Free** (5/3h, max 1/3min, up to 50 Qs, 50 MB cloud), and **Pro** (25/3h, max 5/3min, up to 100 Qs, 250 MB cloud). Failed requests caused by upstream outages do **not** consume your quota.

</details>

<details>
<summary><strong>6. Can I study completely offline?</strong></summary>

Yes! As an installable PWA, Nodal AI pre-caches its core shell (`nodal-ai-cache-v226`) and native Web Audio synthesizer. Quizzes saved to your device remain available offline for **1 week** (renewable anytime). Generating *new* quizzes with AI or joining Live rooms requires an internet connection.

</details>

<details>
<summary><strong>7. How do I transfer my quizzes to another device?</strong></summary>

Sign in with a Nodal Account for automatic cloud sync across devices, or use **Migrate Data (Import / Export)** in Account settings to download and restore a portable `.nodal` v2 backup file (including quizzes, retake histories, Live stats, and portable quiz defaults).

</details>

<details>
<summary><strong>8. How do I delete my profile and all stored data?</strong></summary>

Open **Account** → **Advanced Options** → **Delete Nodal Profile** and type `CONFIRM` at the two-step prompt. Signed-in users have their Firebase Auth, Firestore, R2 archives, and local browser data wiped; guests have all local quizzes, takes, and caches purged.

</details>

---

## Contributing Guide

We welcome contributions from educators, designers, and developers!

### Prerequisites
- [Node.js](https://nodejs.org/) (v18+ recommended)
- Modern web browser (Chrome, Edge, Firefox, or Safari)
- Optional: [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) for Cloudflare Workers & R2 local development (`npm install -g wrangler`)

### Local Setup & Development
1. **Fork and Clone**:
   ```bash
   git clone https://github.com/cedrickylo/nodalai-genwebapp.git
   cd nodalai-genwebapp
   ```

2. **Configure Environment Variables (Optional for AI / Cloud / Auth APIs)**:
   Copy `.env.example` to `.env.local` or `.dev.vars` (both gitignored) and populate the keys you need (for Cloudflare Workers production secrets, run `npx wrangler secret put <SECRET_NAME>`). For local Firebase config overrides, copy `scripts/firebaseConfig.local.example.js` to `scripts/firebaseConfig.local.js` (also gitignored).

3. **Run the Local Dev Server**:
   ```bash
   # Recommended: zero-dependency dev server mimicking static hosting + /api/* routes
   node dev-server.mjs

   # Or static-only alternatives:
   python -m http.server 8080
   npx serve .
   ```
   `dev-server.mjs` listens on `http://localhost:3000` by default (override with `PORT=4173 node dev-server.mjs`).

4. **Run Cloudflare Workers Locally (Optional)**:
   ```bash
   npx wrangler dev
   ```

### Code Guidelines & Architecture
- **Zero-Build Vanilla ES6 Modules**: Client code is modularized across `scripts/`, `scripts/helpers/`, `scripts/quiz/`, and `scripts/adapters/`. Avoid introducing heavy runtime frameworks.
- **Tailwind CSS + Multi-Theme Design Tokens**: Layout uses Tailwind utilities paired with two-axis theme variables (`data-mode` × `data-theme`) and GPU animations in `styles.css`.
- **Accessibility & Motion**: Preserve keyboard shortcuts (`/` global search, `Esc` dismiss, `1`–`4` quiz answers), skip links, ARIA labels, `reduce-motion`, and `reduce-transparency` support.
- **Service Worker Protocol**: Whenever modifying pre-cached files (`index.html`, `styles.css`, `scripts/*`, `icons/*`), increment `CACHE_NAME` in `sw.js` (e.g., `nodal-ai-cache-v227`) and ensure every entry in `LOCAL_ASSETS_TO_CACHE` exists on disk.
- **Automated CI Quality & Security Checks (`bitbucket-pipelines.yml`)**: Every branch runs Gitleaks secret scanning (`.gitleaks.toml`), `_headers` & sensitive-file / unpinned `@latest` CDN checks, `node --check` syntax validation on all `.js`/`.mjs` files, JSON validation (`manifest.json`, `database.rules.json`, `firestore.indexes.json`), and `sw.js` precache verification before mirroring `main` to GitHub.
- **Keep `/api/` & `/admin` Isolated**: Shared server helpers live in `_`-prefixed modules inside `api/`; admin routes must stay guarded by `api/admin/_adminGuard.js`.

### Submitting a Pull Request
1. Create a feature branch: `git checkout -b feature/your-feature-name`.
2. Commit changes with clear, descriptive messages.
3. Verify across desktop and mobile viewports (plus offline behavior if touching cached assets).
4. Push to your fork and open a Pull Request describing your changes and testing steps.

---

## Code of Conduct

We are committed to fostering a welcoming, inclusive, and harassment-free educational community. Please read our [Code of Conduct](CODE_OF_CONDUCT.md).

---

## Legal Disclaimer

> [!IMPORTANT]
> **Educational Use Notice:** Nodal AI is provided as an educational study and assessment aid. Quizzes and explanations synthesized by Google Gemini / Gemma AI may occasionally contain factual imprecisions, ambiguous answer keys, or context misinterpretations. Always cross-reference generated content against official textbooks, syllabus materials, and instructor guidance.

### Limitation of Liability
The creator, developers, and contributors of Nodal AI shall not be held liable for:
- Academic examination results, grades, or certifications obtained by users.
- Loss of unsynced local data caused by clearing browser caches, private browsing sessions, or device resets.
- Service interruptions, upstream AI API deprecations, or network downtime.
- Unauthorized uploading of proprietary, confidential, or copyrighted material by third parties.

---

## Terms of Use

**Last Updated:** December 11, 2026

By accessing or using **Nodal AI**, you agree to these Terms of Use and the full standalone [Terms & Conditions](terms.html).

### 1. Permitted Use
- Licensed for personal educational study, classroom formative assessments, and professional self-improvement in compliance with applicable laws.

### 2. User Content & Intellectual Property
- You retain full ownership of all documents, slides, and notes you process, and represent that you hold the rights or fair-use permissions to use them.
- The Nodal AI brand, logo, architecture, styling, and codebase are licensed under the MIT License unless otherwise noted.

### 3. Fair Use & Prohibited Activities
You agree not to:
- Abuse, flood, scrape, or programmatically exploit `/api/generate-quiz`, Live Quiz, or cloud-sync endpoints.
- Attempt prompt injections, jailbreaks, or bypassing of server-enforced quotas, OTP verification, CSP, or access controls.
- Upload malicious payloads or defamatory, obscene, harassing, or unlawful content.

### 4. Third-Party Services & Asset Licensing
Nodal AI integrates Google Gemini / Gemma 4, Firebase, Cloudflare Workers & R2, and Resend. Review the [Third-Party Security Audit](docs/SECURITY_AUDIT.md) for dependency and subprocessor details, and [LICENSE-ASSETS.md](LICENSE-ASSETS.md) for visual asset licensing.

### 5. Termination & Modifications
Accounts or Live rooms violating Acceptable Use may be suspended, moderated, or revoked. Terms may be updated periodically; continued use constitutes acceptance.

### 6. Developer & Business Contact
- **Project Maintainer**: John Cedrick Siason ([@cedrickylo](https://github.com/cedrickylo))
- **Support & Privacy Email**: [support@nodal.cedrickylo.cc](mailto:support@nodal.cedrickylo.cc)
- **Official Repository & Issue Tracker**: [GitHub Repository](https://github.com/cedrickylo/nodalai-genwebapp/issues)
