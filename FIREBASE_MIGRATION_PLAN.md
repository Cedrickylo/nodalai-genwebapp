# Nodal AI — Phased Puter → Firebase Migration & Feature Roadmap

**Target Stack:** Firebase Auth + Cloud Firestore + Firebase Realtime Database (Spark Free Tier — zero inactivity pausing/suspension) paired with existing Vercel Serverless Functions (`api/`) and Cloudflare-portable wrappers.  
**Strategy:** Run a safe **dual-mode transitional period** where legacy Puter users retain full access to their Puter data while new users onboard directly onto Firebase. Gate Firebase-dependent features (such as **Live Multiplayer** and later **Subscriptions**) behind a conditional Firebase-account check that guides Puter users through one-click migration before Puter is deprecated.

---

## Stage Progress Tracker

Work through one stage per session and check off each box as it is verified:

| Stage | Scope | Status | Prerequisites |
|---|---|---|---|
| **Stage 0** | Firebase Project Setup, CSP Coexistence & Provider Abstraction Layer | `[x] Completed (Vercel Env Vars + Rules Ready)` | Firebase project created |
| **Stage 1** | Firebase Auth + Firestore for New Users & Dual-Mode Puter Access | `[x] Completed (Verified Locally — Ready for Live Firebase Testing)` | Stage 0 |
| **Stage 2** | One-Click Puter → Firebase Migration Wizard & Transition Banners | `[x] Completed (Verified Locally Dec 5, 2026)` | Stage 1 |
| **Stage 3** | Live Multiplayer Quiz Sessions (Firebase RTDB) & Puter Conditional Gate | `[x] Completed (Verified Locally Dec 5, 2026)` | Stage 1 & Stage 2 |
| **Stage 4** | Standalone Admin Console (`/admin`) & Protected Admin APIs | `[x] Completed (Verified Locally Dec 5, 2026)` | Stage 1 |
| **Stage 5** | Paid Subscriptions, Webhooks & Server-Enforced Feature Gating | `[ ] Not Started` | Stage 1 & Stage 4 |
| **Stage 6** | Puter Deprecation & Complete Legacy Code Removal | `[ ] Not Started` | Stage 2 & cutoff date |
| **Stage 7** | *(Optional Future)* Migrate Hosting/APIs from Vercel to Cloudflare Pages + Workers | `[ ] Optional` | Stage 0+ |

---

## Current Codebase Audit (Migration Surface)

A search across the workspace shows how Puter and persistence are currently wired:

- **`scripts/helpers.js`** *(160 Puter references)*: Auth state (`updateAuthUI`, `loginToPuter`, `handleLogout`, `handleDeleteProfile`), account UI (`populateAccountData`, `saveDisplayName`, `calculatePuterStorageUsage`, `resolvePuterUserEmail`), cloud sync (`syncHistoryWithCloud`, `deleteQuizPermanently`, `saveQuizTake`, `loadGenerationCooldownState`, `recordGenerationEvent`, `cleanupExpiredSharedQuizzes`), and compliance consent sync.
- **`scripts/networkStatus.js`** *(30 Puter references)*: `isPuterSignedIn()`, `isPuterReachable()`, `applyReachabilityState()`, and reachability probes.
- **`scripts/state.js`** *(3 Puter references)*: Holds `constants` (`DB_NAME: 'AIQuizGeneratorDB_v4'`, `CLOUD_SYNC_KEY: 'puter_quiz_sync_v4'`, `QUIZ_ATTEMPTS_DB_KEY: 'nodal_quiz_takes_v1'`, `OFFLINE_DOWNLOADS_DB_KEY: 'nodal_offline_downloads_v1'`, `OFFLINE_EXPIRATION_MS: 7 * 24 * 60 * 60 * 1000`, `GENERATION_LOG_CLOUD_KEY: 'AIQuizGenerationLog_v1'`), cooldown windows (`MAX_GENERATIONS_PER_WINDOW: 10` per 3h, `SHORT_TERM_MAX_GENERATIONS: 2` per 3m), `elements`, and `state`.
- **`index.html`** *(33 Puter references)*: Loads `https://js.puter.com/v2/`, Account UI blocks, Puter branding/links, and What's New (`#whats-new`).
- **`scripts/main.js`** *(14 refs)*, **`scripts/quiz.js`** *(8 refs)*, **`scripts/tutorial.js`** *(8 refs)*, **`scripts/aiService.js`** *(2 refs)*.
- **`api/generate-quiz.js`**, **`api/_security.js`**, **`api/shorten.js`**: Existing Vercel serverless functions (`api/generate-quiz.js` currently rate-limits by client IP in memory).
- **`vercel.json`**: Enforces strict `Content-Security-Policy` headers and function timeouts (`60s` for `api/generate-quiz.js`, `15s` for `api/shorten.js`).
- **`sw.js`**: Manages offline PWA assets (`CACHE_NAME`, currently `'nodal-ai-cache-v70'`) and local downloaded quizzes (`OFFLINE_QUIZ_CACHE = 'nodal-offline-quizzes-v1'`).

> **Core Invariant Throughout Every Stage:** Local IndexedDB (`AIQuizGeneratorDB_v4`), `localStorage`, `nodal-offline-quizzes-v1`, and encrypted `.nodal` export/import must remain functional offline and never suffer cross-account data leaks when switching between Guest, Legacy Puter, and Firebase accounts.

---

## Stage 0 — Firebase Project Setup, CSP Coexistence & Abstraction Layer

**Goal:** Prepare the Firebase backend, allow Firebase + Puter to coexist safely under CSP, and introduce provider abstractions so no UI or quiz feature calls `puter.*` directly afterward.

### Deliverables
1. **Firebase Console Provisioning (Spark Free Plan)**
   - Create Firebase project (e.g., `nodal-ai`).
   - Enable **Authentication**: Email/Password and Google providers (+ Anonymous Auth for Stage 3 guest multiplayer participants).
   - Enable **Cloud Firestore** (start in locked-down production mode; commit `firestore.rules` & `firestore.indexes.json` in repo).
   - Enable **Firebase Realtime Database** (for Stage 3 live multiplayer; commit `database.rules.json` in repo).
   - Add authorized domains (`localhost`, `127.0.0.1`, `nodal-gamma.vercel.app`, custom domains) in Firebase Auth settings.
2. **Update `vercel.json` CSP (Coexistence Mode)**
   - Keep existing Puter domains intact during the transition while adding Firebase domains:
     - `script-src`: `https://www.gstatic.com`, `https://apis.google.com`
     - `connect-src`: `https://*.googleapis.com`, `https://identitytoolkit.googleapis.com`, `https://securetoken.googleapis.com`, `https://firestore.googleapis.com`, `https://*.firebaseio.com`, `wss://*.firebaseio.com`, `https://*.cloudfunctions.net`
     - `frame-src` / `child-src`: `https://*.firebaseapp.com`, `https://accounts.google.com`
     - `img-src`: `https://lh3.googleusercontent.com` *(Google profile avatars)*
3. **Create Frontend Provider Abstractions**
   - `scripts/firebaseConfig.js` & `api/firebase-config.js`: Serves public Firebase Web App config cleanly from Vercel Environment Variables (`FIREBASE_WEB_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_URL`, `FIREBASE_STORAGE_BUCKET`, `FIREBASE_MESSAGING_SENDER_ID`, `FIREBASE_APP_ID`), with gitignored `scripts/firebaseConfig.local.js` fallback for local dev and zero project keys committed to Git. Lazy initializers import Firebase modular Web SDK v11.6.0 ES modules from `https://www.gstatic.com/firebasejs/...` (no bundler needed). Also protects `scripts/firebaseConfig.local.js` and `*firebase-adminsdk*.json` / `service-account*.json` in `.gitignore`.
   - `scripts/authProvider.js`: Unified auth API returning normalized user objects `{ uid, email, displayName, provider: 'firebase' | 'puter' | 'guest', emailVerified, role, plan }`.
   - `scripts/cloudStorage.js`: Unified storage interface (`loadUserLibrary`, `saveQuiz`, `deleteQuiz`, `saveTakes`, `loadCooldownLog`, `saveCooldownLog`, `loadConsent`, `saveConsent`, `getStorageUsage`, `deleteRemoteAccountData`).
   - `scripts/adapters/puterAdapter.js`: Wraps existing `puter.auth`, `puter.fs`, `puter.kv` calls moved out of `helpers.js`.
   - `scripts/adapters/firebaseAdapter.js`: Stub/initial implementation of the same interface backed by Firebase Auth + Firestore.
   - Add `state.authProvider` (`'firebase' | 'puter' | 'guest'`) and `TRANSITION_CONFIG` in `scripts/state.js`.
4. **Update `scripts/networkStatus.js`**
   - Replace `isPuterSignedIn()` reachability assumptions with active-provider awareness:
     - If `state.authProvider === 'puter'`: probe Puter reachability (existing behavior).
     - If `state.authProvider === 'firebase'`: probe Firebase Auth/Firestore reachability alongside `/api/generate-quiz`.
     - If `'guest'`: signed-out users remain online if `/api/generate-quiz` or Firebase Auth endpoint is reachable.
5. **Create Server-Side Wrapper `api/_firebaseServer.js`**
   - Isolate ALL server-side Firebase Admin operations behind a single file (`verifyIdToken(req)`, `getUserDoc(uid)`, `setUserDoc(uid, data)`, `setCustomClaims(uid, claims)`, `listUsers(pageToken)`, `disableOrDeleteUser(uid)`).
   - Keeping every Vercel API route dependent only on `api/_firebaseServer.js` allows painless replacement with Web Crypto JWT verification + REST APIs if migrating to Cloudflare Workers in Stage 7.

### Stage 0 Verification
- [x] App boots cleanly on `localhost` (`127.0.0.1:4181`) with zero JS/CSP console errors *(deploy to Vercel preview to verify live HTTP CSP headers)*.
- [ ] Existing Puter login, cloud sync, cooldown panel, and guest offline mode behave 100% identically to before *(guest views verified locally; verify live Puter login after deployment)*.
- [x] `node --check` passes on all new and edited JS files (plus JSON & `authProvider` / `_firebaseServer` ESM checks).

---

## Stage 1 — Firebase Auth & Firestore for New Users (Dual-Mode Period)

**Goal:** Onboard all new users onto Firebase Auth + Cloud Firestore while keeping existing Puter users running seamlessly via `puterAdapter`.

### Firestore Data Model
```text
users/{uid}
  - email: string
  - displayName: string
  - authProvider: "firebase"
  - role: "user" | "admin"                 // Server-written ONLY (blocked in rules)
  - status: "active" | "disabled"          // Server-written ONLY
  - subscription: {                        // Server-written ONLY
      plan: "free" | "pro",
      status: "none" | "active" | "past_due" | "canceled",
      provider: string | null,
      customerId: string | null,
      currentPeriodEnd: timestamp | null
    }
  - migration: {
      from: "puter" | null,
      completedAt: timestamp | null,
      importedQuizCount: number
    }
  - createdAt: timestamp
  - lastActiveAt: timestamp

users/{uid}/quizzes/{quizId}               // Synced quizzes (questions, config, metadata, shareId)
users/{uid}/takes/{quizId}                 // Retake history & statistics
users/{uid}/meta/cooldown                  // Generation log timestamps (cross-device cooldown sync)
users/{uid}/meta/consent                   // Age & guardian consent record

sharedQuizzes/{shareId}                    // Public read by exact shareId, expiresAt TTL timestamp
```

### Key Firestore Security Rules (`firestore.rules`)
- Default deny all (`match /{document=**} { allow read, write: if false; }`).
- Users may read/write their own subcollections (`quizzes`, `takes`, `meta`).
- On `users/{uid}`: owner can read their own profile and update safe fields (`displayName`, `lastActiveAt`) **only if** `request.resource.data.role == resource.data.role`, `request.resource.data.status == resource.data.status`, and `request.resource.data.subscription == resource.data.subscription`.
- Admins (`request.auth.token.role == 'admin'`) have read access on `users/{uid}` for dashboard queries; privileged mutations still go through Vercel `api/admin/*`.

### Deliverables
1. **Account UI Upgrade (`index.html` & `scripts/helpers.js`)**
   - Signed-out `#account-view` presents **Firebase Sign In / Create Account** (Email + Password, "Continue with Google", "Forgot Password" reset flow) as the **primary** option.
   - Add a collapsible/secondary **"Using a Legacy Puter Account? Sign in here"** card below it (controlled by `TRANSITION_CONFIG.allowLegacyPuterLogin`).
   - Account deletion (`handleDeleteProfile`) wipes Firestore user subcollections + Auth user (for Firebase) or delegates to `puterAdapter` (for Puter).
   - Enable Firestore persistent local cache (`persistentLocalCache()` / `persistentMultipleTabManager()`) while syncing into `AIQuizGeneratorDB_v4` / `nodal-offline-quizzes-v1` so existing offline features work without changes.
2. **Account-Scoped Local Storage Isolation**
   - Namespace or clear active cached cloud state cleanly on provider switch/logout so a Puter user signing out and creating a Firebase account never mixes local sync metadata unexpectedly.
3. **What's New & Service Worker Update**
   - Add Stage 1 release notes and bump `CACHE_NAME` in `sw.js` (caching CDN Firebase SDK URLs carefully via Network-First/Stale-While-Revalidate or letting browser HTTP cache handle versioned `gstatic.com` URLs).

### Stage 1 Verification
- [x] Local verification passed: `node --check` on all edited scripts, `firebaseAdapter` unit checks (`encodeFirestoreDocId`, `sanitizeForFirestore`, `formatFirebaseAuthError`, `estimateStorageUsage`), and Desktop (`1280x800`) + Mobile (`375x812`) Dual-Mode Auth UI (`Sign In` / `Create Account` tabs, Google button, Forgot Password, Legacy Puter section, `#downloads` Sign In modal open/close, zero horizontal overflow, zero JS/CSP errors).
- [ ] Live Firebase test on Vercel: New user signs up with Email/Password and Google Sign-In; profile + quizzes + takes + consent sync across two browsers.
- [ ] Firestore Security Rules unit check / manual test confirms a user **cannot** set `role: "admin"` or `subscription.plan: "pro"` from DevTools console.
- [ ] Legacy Puter user signs in via Legacy section, loads existing `puter.fs` quizzes, completes a quiz, and syncs takes back to Puter with zero regressions.
- [ ] Offline downloads (`nodal-offline-quizzes-v1`) and `.nodal` export/import verified end-to-end with live signed-in Firebase and Puter accounts.

---

## Stage 2 — One-Click Puter → Firebase Migration Wizard & Transition Timeline

**Goal:** Make switching from Puter to Firebase effortless and lossless so existing users can move their entire history before Puter deprecation.

### Transition Configuration (`scripts/state.js`)
```js
export const TRANSITION_CONFIG = {
    mode: 'dual', // 'dual' -> 'warning' -> 'deprecated'
    deprecationDate: '2027-03-01', // Adjustable target cutoff date
    allowNewPuterSignIn: true,
    allowLiveMultiplayerForPuter: false
};
```

### One-Click Migration Wizard Flow (`#account-view` Modal / Stepper)
1. **Banner Detection:** Whenever `state.authProvider === 'puter'`, display a dismissible transition notice at the top of `#account-view` and `#history-fullscreen-view` with a **"Migrate to Nodal (Firebase) Account"** CTA (showing target deprecation date once `mode === 'warning'`).
2. **Step 1 — Safety Backup (Recommended):** Prompt user with a 1-click **"Download `.nodal` Encrypted Backup"** before migrating so they always hold a local recovery file.
3. **Step 2 — Export Snapshot in Memory:** While still authenticated to Puter, read all quizzes (`puter.fs`), quiz takes (`nodal_quiz_takes_v1`), generation cooldown log (`AIQuizGenerationLog_v1`), display name, and consent record into memory.
4. **Step 3 — Authenticate Target Firebase Account:** User signs into an existing Firebase account or creates a new one inside the wizard modal (without closing/losing the in-memory snapshot).
5. **Step 4 — Idempotent Upload & Verification:**
   - Write snapshot items into Firestore in chunks (`writeBatch`, max 400 ops/batch), preserving original quiz IDs, timestamps, and take stats (`merge: true` so retries never duplicate data).
   - Verify uploaded document count in Firestore matches extracted Puter snapshot count.
   - Write `users/{uid}.migration = { from: 'puter', completedAt: serverTimestamp(), importedQuizCount }`.
6. **Step 5 — Clean Cutover:** Sign out of Puter session cleanly, switch active provider to `'firebase'`, refresh `populateAccountData()`, and display migration summary ("Migrated X quizzes and Y quiz attempts").

### Stage 2 Verification (Implemented — Verified Locally Dec 5, 2026)
- [ ] Migrate a live Puter test account containing multiple quizzes, mixed question stats, take history, active shared links, and consent record into a fresh Firebase account (wizard, snapshot extraction, batch upload, read-back verification, and cutover implemented in `scripts/puterToFirebaseWizard.js` & `scripts/adapters/firebaseAdapter.js`; live Puter → Firebase run awaits interactive login test).
- [x] Idempotent take merge (`mergeTakeArraysIdempotent`), snapshot deduplication (`mergeSnapshotsForMigration`), chunked batching (`<= 400` ops), and transition banners (`getTransitionBannerInfo`) verified via Node ESM unit tests (`STAGE2_UNIT_TESTS_PASSED`).
- [x] Mobile (`375x812`, `390x844`) and Desktop (`1280x800`) wizard DOM, guest banner hiding, and module load verified on `http://localhost:3000` with zero console errors (`nodal-ai-cache-v80`).

---

## Stage 3 — Live Multiplayer Quiz Sessions (Firebase RTDB) & Puter Conditional Gate

**Goal:** Launch Kahoot/Quizizz/Wayground-style real-time quiz rooms backed by Firebase Realtime Database, and enforce the conditional guard requiring legacy Puter users to migrate to a Firebase account to use multiplayer.

### 1. Conditional Feature Gate (Required Architecture)

Create a centralized gate helper (e.g., `requireFirebaseAccountForFeature(featureKey, onReady)` in `scripts/authProvider.js`) that runs before opening any Live Multiplayer flow (hosting a room or authenticated features, and reused later in Stage 5 for Subscriptions):

```js
export function checkFeatureAccess(featureKey) {
    const provider = getActiveAuthProvider(); // 'firebase' | 'puter' | 'guest'

    // Features backed strictly by Firebase services (Realtime DB, Custom Claims, Billing)
    if (featureKey === 'live_multiplayer_host' || featureKey === 'subscriptions') {
        if (provider === 'firebase') {
            return { allowed: true, reason: 'ok' };
        }
        if (provider === 'puter') {
            return {
                allowed: false,
                reason: 'migration_required',
                title: 'Upgrade Your Account for Live Multiplayer',
                message: 'Live Multiplayer runs on Nodal AI\'s new Firebase platform. Legacy Puter accounts cannot host live sessions directly. Migrate your quizzes and stats in one click—nothing will be lost.',
                primaryAction: 'open_migration_wizard'
            };
        }
        return {
            allowed: false,
            reason: 'auth_required',
            title: 'Sign In Required',
            message: 'Sign in with a Nodal (Firebase) account to use this feature.',
            primaryAction: 'open_firebase_signin'
        };
    }

    // Joining a live room as a participant via 6-digit code
    if (featureKey === 'live_multiplayer_join') {
        if (provider === 'firebase') {
            return { allowed: true, reason: 'ok' };
        }
        if (provider === 'puter') {
            return {
                allowed: false,
                reason: 'migration_required',
                title: 'Transition Account Required for Live Multiplayer',
                message: 'Live Multiplayer is powered by our new Firebase backend. Transition your Puter account to Firebase to join and save multiplayer scores under your profile.',
                primaryAction: 'open_migration_wizard'
            };
        }
        // Guest participants: sign in via Firebase Anonymous Auth automatically
        return { allowed: true, reason: 'anonymous_guest' };
    }

    return { allowed: true, reason: 'ok' };
}
```

> **Behavior Summary for Multiplayer Entry Points:**
> - **"Host Live Quiz" button** (on Quiz History / Results / Review):
>   - `provider === 'firebase'` → Opens Host Lobby setup (`liveSessions/{roomCode}`).
>   - `provider === 'puter'` → Blocked by `checkFeatureAccess('live_multiplayer_host')`; opens modal explaining Puter deprecation & Firebase multiplayer dependency with a direct **"Migrate to Firebase Now"** button that launches the Stage 2 Migration Wizard and returns them to Host Lobby on completion.
>   - `provider === 'guest'` → Prompts Firebase Sign-In / Sign-Up.
> - **"Join Live Quiz" button** (on Homescreen / Nav):
>   - `provider === 'firebase'` → Joins immediately with Firebase UID.
>   - `provider === 'puter'` → Blocked by `checkFeatureAccess('live_multiplayer_join')` with the transition prompt (or clear explanation that multiplayer requires transitioning from Puter to a Firebase account).
>   - `provider === 'guest'` → Uses Firebase `signInAnonymously()` so classroom guests can join with a room code + nickname without creating an account.

### 2. Firebase Realtime Database (`rtdb`) Architecture
```text
liveSessions/{roomCode}                 // 6-character uppercase code (e.g., "7K9P2M")
  - hostUid: string
  - quizTitle: string
  - status: "lobby" | "question" | "reveal" | "leaderboard" | "finished"
  - currentQuestionIndex: number
  - questionStartedAt: serverTimestamp
  - questionDurationSec: number
  - totalQuestions: number
  - questionsPublic/{qIdx}: { prompt, type, options[] }   // NO answer key here!
  - players/{uid}: {
      nickname: string,
      score: number,
      streak: number,
      connected: boolean,               // Managed with rtdb .onDisconnect()
      joinedAt: number
    }
  - answers/{qIdx}/{uid}: {
      choice: string | string[],
      submittedAt: number,
      isCorrect: boolean | null,        // Scored at reveal or via API
      pointsAwarded: number
    }

liveSessionKeys/{roomCode}              // Read ONLY by hostUid (or server API)
  - answers/{qIdx}: { correctAnswer, explanation }
```

### 3. RTDB Security Rules & Lifecycle
- `database.rules.json`:
  - Players can only read `liveSessions/{roomCode}` and write ONLY their own `players/{auth.uid}` and `answers/{qIdx}/{auth.uid}` (only once per question, only while `status === 'question'`).
  - Only `hostUid` (`data.child('hostUid').val() === auth.uid`) can advance `status`, mutate `currentQuestionIndex`, or read `liveSessionKeys/{roomCode}`.
- On session end (`status === 'finished'`): archive final summary/leaderboard into host's Firestore `users/{hostUid}/liveReports/{sessionId}` and clean up temporary RTDB nodes.

### Stage 3 Verification (Implemented — Verified Locally Dec 5, 2026)
- [x] Pure session builder (`buildLiveSessionPayloads`) strips all answers & explanations from `questionsPublic`; `evaluateLiveAnswer` (MC, T/F, Identification, Enumeration), `calculateLivePoints`, `buildSortedLeaderboard`, and `generateRoomCode` verified via Node ESM unit tests.
- [x] Conditional gate (`checkFeatureAccess('live_multiplayer_host' | 'live_multiplayer_join')`) verified for `'firebase'` (`allowed`), `'puter'` (`migration_required` launching Stage 2 wizard), and `'guest'` (`auth_required` vs `anonymous_guest`).
- [x] Admin Live Quiz Control endpoints (`GET /api/admin/live-sessions`, `POST /api/admin/live-actions`) + `/admin` **Live Quizzes** tab (`lock_room`, `unlock_room`, `pause_room`, `resume_room`, `advance_phase`, `broadcast_notice`, `kick_player`, `end_session`, `delete_room` with immutable `adminAuditLogs`) verified via Node ESM security & unit tests.
- [x] Homescreen **"Join Live Quiz"**, `?join=CODE` deep-link prefill, `#whats-new` v86 note, zero `"Firebase"`/`"Firestore"`/`"RTDB"` visible text, and `/admin` 3-tab UI verified in browser on desktop and mobile.
- [ ] Live multi-browser RTDB test with a signed-in host + 2 simultaneous players once `database.rules.json` is published in Firebase Console.

---

## Stage 4 — Standalone Admin Console (`/admin`) & Protected Admin APIs

**Goal:** Give administrators a dedicated, isolated interface (`/admin` via `admin.html` & `scripts/adminPage.js`) separate from the main Nodal AI app (`index.html`), blocking admin accounts from standard user features and enforcing server-side admin tokens + audit logging.

### Deliverables
1. **Standalone Admin Account Setup & Role Isolation**
   - `scripts/admin/setAdminClaim.mjs` supports both promoting an account created in **Firebase Console → Authentication → Users → Add user** (`--email ... --role admin`) and creating a fresh standalone Email/Password admin account directly (`--create --email ... --password ...`), setting Custom Claims `{ role: 'admin', accountType: 'admin_only' }`.
   - Admin accounts run on an isolated `admin.html` (`'nodal-admin'` Firebase app, session-only persistence), are blocked from signing into `index.html` / migration wizard, and are blocked in `firestore.rules` from writing `quizzes`, `takes`, `meta`, `liveReports`, or `sharedQuizzes`.
2. **Protected Vercel API Endpoints (using `api/_firebaseServer.js` + `api/_security.js`)**
   - `api/admin/users.js` (`GET`): Verify `Authorization: Bearer <firebaseIdToken>` and `decodedToken.role === 'admin'`. Returns paginated Firestore `users` merged with Firebase Auth status (`disabled`, `emailVerified`, `lastSignInTime`), supporting search by email/UID and filters (`plan`, `migration.from`, `status`).
   - `api/admin/user-actions.js` (`POST`): CSRF + Admin Bearer verification. Supports:
     - `disable_user` / `enable_user` (updates Firebase Auth `disabled` flag + Firestore `status`)
     - `revoke_sessions` (`revokeRefreshTokens(uid)`)
     - `set_plan` (manually grant/revoke `'pro'` or `'free'` subscription + update Custom Claim `{ plan }`)
     - `reset_cooldown` (clears `users/{uid}/meta/cooldown`)
     - `delete_user` (removes Firestore user tree + Auth user)
   - `api/admin/metrics.js` (`GET`): Totals for Firebase users, active subscriptions, completed Puter → Firebase migrations, and active multiplayer rooms.
3. **Audit Logging**
   - Write an immutable `adminAuditLogs/{logId}` Firestore document (`actorUid`, `action`, `targetUid`, `timestamp`, `details`) for every privileged admin mutation.

### Stage 4 Verification (Implemented — Verified Locally Dec 5, 2026)
- [x] Non-admin / unauthenticated requests to `GET /api/admin/users`, `GET /api/admin/metrics`, `GET /api/admin/audit-logs`, and `POST /api/admin/user-actions` return `401` / `403 Forbidden` (verified via Node ESM API security tests + live `http://localhost:3000/api/admin/users` probe).
- [x] Bootstrap CLI `scripts/admin/setAdminClaim.mjs` supports `--create` and Firebase Console promotion; `/scripts/admin/` is blocked over HTTP in `dev-server.mjs`.
- [x] Admin user merge/filter, `disable_user`/`enable_user`/`revoke_sessions`/`set_plan`/`set_role`/`reset_cooldown`/`delete_user`, self-action protection, and immutable `adminAuditLogs` recording verified via Node ESM unit tests.
- [x] Standalone `/admin` (`admin.html` + `scripts/adminPage.js`), `#admin` → `/admin` redirect, complete removal of `#admin-view` and Admin nav buttons from `index.html`, admin-account rejection in main app & `firestore.rules`, zero `"Firebase"`/`"Firestore"` visible copy, and mobile/desktop responsiveness verified on `http://localhost:3000` (`nodal-ai-cache-v85`).
- [ ] End-to-end live test against deployed Firebase Auth + Firestore using a dedicated admin account added via Firebase Console / `setAdminClaim.mjs`.

---

## Stage 5 — Paid Subscriptions & Feature Gating

**Goal:** Enable paid plans with server-verified webhooks, customer portal self-service, and backend-enforced quotas.

### Deliverables
1. **Billing Provider Integration (Stripe / Lemon Squeezy / Paddle / PayMongo)**
   - `api/billing/create-checkout.js` (`POST`): Requires Firebase ID token (`checkFeatureAccess('subscriptions')` blocks Puter/guest users and prompts migration/login first). Creates checkout session attaching `client_reference_id = uid` / metadata `{ uid }`.
   - `api/billing/webhook.js` (`POST`): Reads raw request body (`export const config = { api: { bodyParser: false } }`), verifies webhook cryptographic signature, handles checkout completed, invoice paid/failed, and subscription updated/canceled events, and writes `users/{uid}.subscription` + Custom Claim `{ plan: 'free' | 'pro' }` via `api/_firebaseServer.js`.
   - `api/billing/portal.js` (`POST`): Generates billing management portal URL for active subscribers.
2. **Server-Enforced Quotas in `api/generate-quiz.js`**
   - Accept optional/verified `Authorization: Bearer <firebaseIdToken>`:
     - **Free / Guest / Legacy Puter:** Standard quota (e.g., existing 2 per 3m / 10 per 3h or IP cap).
     - **Pro Subscriber:** Higher or priority quota + access to gated features (e.g., larger multiplayer player caps, expanded document limits, Pro models) verified from `users/{uid}.subscription` / token claim server-side—never trusting client-submitted tier flags.
3. **Paywall & Account Subscription UI (`#account-view`)**
   - Show current plan badge, renewal date, **"Upgrade to Pro"** button (passing through `requireFirebaseAccountForFeature('subscriptions')`), and **"Manage Billing"** button.

### Stage 5 Verification
- [ ] Webhook signature verification rejects tampered payloads with HTTP `400/401`.
- [ ] Test checkout webhook flips `users/{uid}.subscription.plan` to `'pro'` and unlocks Pro quota in `api/generate-quiz.js`.
- [ ] Puter user clicking Upgrade sees the transition prompt instead of checkout.
- [ ] Client DevTools attempt to spoof Pro flag in Firestore/request body fails security rules and backend check.

---

## Stage 6 — Puter Deprecation & Full Removal

**Goal:** Cleanly sunset Puter after the announced transition window while leaving recovery paths for late visitors.

### Pre-Deprecation Checklist (`TRANSITION_CONFIG.mode === 'warning'`)
- [ ] Announce deprecation date inside `#whats-new` and banner for remaining Puter sessions for at least 30 days.
- [ ] Confirm Stage 2 Migration Wizard and `.nodal` export/import are battle-tested.

### Deprecation Execution (`TRANSITION_CONFIG.mode === 'deprecated'`)
1. Block new Puter logins; display clear **"Legacy Puter Support Ended"** card in `#account` explaining how to create a Firebase account and import any `.nodal` backup file.
2. Remove `<script src="https://js.puter.com/v2/">` from `index.html`.
3. Delete `scripts/adapters/puterAdapter.js` and legacy Puter branches from `scripts/authProvider.js`, `scripts/cloudStorage.js`, `scripts/helpers.js`, `scripts/main.js`, `scripts/networkStatus.js`, `scripts/quiz.js`, `scripts/tutorial.js`, and `scripts/aiService.js`.
4. Clean all `*.puter.com`, `*.puter.site`, `*.puter.work`, `*.puter.cafe`, and `puter-net.b-cdn.net` origins from `vercel.json` CSP.
5. Bump `CACHE_NAME` in `sw.js` and add final deprecation notice in `#whats-new`.

### Stage 6 Verification
- [ ] `Select-String -Path index.html,vercel.json,scripts\*.js -Pattern "puter"` returns zero active integrations (only historical changelog/`.nodal` notes if kept).
- [ ] Clean load in browser makes zero requests to `puter.com`.

---

## Stage 7 *(Optional Future)* — Migrating Hosting & APIs to Cloudflare Pages + Workers

**Why Firebase still works seamlessly if you leave Vercel:**
1. **Frontend (`index.html`, `styles.css`, `scripts/*`, `sw.js`):** Deploy straight to **Cloudflare Pages** with zero code changes (move `vercel.json` headers into `_headers` in project root). Firebase Web SDK talks directly from client browsers.
2. **Backend (`api/*` → Cloudflare Workers / Pages Functions `functions/api/*`):**
   - Because all server Firebase calls were isolated in `api/_firebaseServer.js` during Stage 0, replace `firebase-admin` (which uses Node/gRPC APIs incompatible with Workers) inside that **single file** with:
     - **ID Token Verification:** Standard Web Crypto / `jose` (or `firebase-auth-cloudflare-workers`) verifying Google's public JWKS certificates against `projectId`.
     - **Firestore & RTDB Writes:** Signed Google Service Account JWT (`crypto.subtle` RS256) exchanged for an OAuth2 access token, calling the official **Firestore REST API** and **Firebase RTDB REST API** via `fetch()`.
     - **Auth Admin Actions:** Identity Toolkit REST API (`accounts:lookup`, `accounts:update`, `accounts:delete`) via `fetch()`.
3. All users, passwords, custom claims, Firestore quizzes, RTDB multiplayer rooms, and billing records remain in Firebase untouched with zero downtime.
