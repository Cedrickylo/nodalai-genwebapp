// scripts/admin/setAdminClaim.mjs
// CLI-only bootstrap tool for creating standalone Nodal AI admin accounts
// or assigning admin/user Custom Claims to accounts created in Firebase Console.
// Never exposed as a public endpoint; reads credentials exclusively from .env / .env.local.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    isFirebaseServerConfigured,
    getAuthUser,
    getAuthUserByEmail,
    createAuthUser,
    setCustomUserClaims,
    patchFirestoreDoc,
    writeAdminAuditLog
} from '../../api/_firebaseServer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');

function loadEnvFile(filePath, override = false) {
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();

        if (val.startsWith('{')) {
            let parsedOk = false;
            try {
                JSON.parse(val);
                parsedOk = true;
            } catch {}
            while (!parsedOk && i + 1 < lines.length) {
                val += '\n' + lines[++i];
                try {
                    JSON.parse(val);
                    parsedOk = true;
                } catch {}
            }
        } else if (val.startsWith('"') || val.startsWith("'")) {
            const quote = val[0];
            while ((val.length < 2 || !val.endsWith(quote)) && i + 1 < lines.length) {
                val += '\n' + lines[++i];
            }
            if (val.length >= 2 && val.startsWith(quote) && val.endsWith(quote)) {
                val = val.slice(1, -1);
                if (quote === '"' && val.includes('\\"')) {
                    val = val.replace(/\\"/g, '"');
                }
            }
        }

        if (override || process.env[key] === undefined || process.env[key] === '') {
            process.env[key] = val;
        }
    }
}

function printUsage() {
    console.log(`Nodal AI — Standalone Admin Account & Custom Claim Bootstrap CLI

Usage (Option A — Promote an account you added in Firebase Console):
  node scripts/admin/setAdminClaim.mjs --email admin@yourdomain.com --role admin
  node scripts/admin/setAdminClaim.mjs --uid <uid> [--role admin|user] [--plan free|pro]

Usage (Option B — Create a fresh standalone Email/Password admin account directly):
  node scripts/admin/setAdminClaim.mjs --create --email admin@yourdomain.com --password "<Min8Chars>" [--display-name "Nodal Admin"]

Options:
  --create                 Create a brand-new standalone Email/Password Auth user first
  --email <email>          Target account email address (required with --create)
  --password <password>    Initial password (min 8 chars, required with --create)
  --display-name <name>    Optional display name (used with --create or profile patch)
  --uid <uid>              Target Firebase Auth UID (alternative to --email when promoting)
  --role <admin|user>      Role to assign (default: admin)
  --plan <free|pro>        Optional plan claim override (preserves current claim if omitted)
  -h, --help               Show this help message

Environment:
  Reads FIREBASE_PROJECT_ID and FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY)
  from .env and .env.local in the workspace root.`);
}

function parseArgs(argv) {
    const opts = {
        create: false,
        uid: '',
        email: '',
        password: '',
        displayName: '',
        role: 'admin',
        plan: '',
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else if (arg === '--create') {
            opts.create = true;
        } else if (arg === '--uid' && argv[i + 1]) {
            opts.uid = argv[++i].trim();
        } else if (arg === '--email' && argv[i + 1]) {
            opts.email = argv[++i].trim();
        } else if (arg === '--password' && argv[i + 1]) {
            opts.password = argv[++i];
        } else if (arg === '--display-name' && argv[i + 1]) {
            opts.displayName = argv[++i].trim();
        } else if (arg === '--role' && argv[i + 1]) {
            opts.role = argv[++i].trim().toLowerCase();
        } else if (arg === '--plan' && argv[i + 1]) {
            opts.plan = argv[++i].trim().toLowerCase();
        } else {
            throw new Error(`Unknown or incomplete argument: ${arg}`);
        }
    }
    return opts;
}

async function main() {
    let opts;
    try {
        opts = parseArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`Error: ${err.message}\n`);
        printUsage();
        process.exit(1);
    }

    if (opts.help) {
        printUsage();
        process.exit(0);
    }

    if (opts.create) {
        if (!opts.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(opts.email)) {
            console.error('Error: Valid --email is required when using --create.');
            process.exit(1);
        }
        if (!opts.password || opts.password.length < 8) {
            console.error('Error: --password (at least 8 characters) is required when using --create.');
            process.exit(1);
        }
    } else if (!opts.uid && !opts.email) {
        console.error('Error: Specify --uid <uid> or --email <email> (or use --create --email ... --password ...).\n');
        printUsage();
        process.exit(1);
    }

    if (!['admin', 'user'].includes(opts.role)) {
        console.error('Error: --role must be either "admin" or "user".');
        process.exit(1);
    }
    if (opts.plan && !['free', 'pro'].includes(opts.plan)) {
        console.error('Error: --plan must be either "free" or "pro".');
        process.exit(1);
    }

    loadEnvFile(path.join(ROOT_DIR, '.env'), false);
    loadEnvFile(path.join(ROOT_DIR, '.env.local'), true);

    if (!isFirebaseServerConfigured()) {
        console.error('Error: Firebase Service Account credentials are not configured in .env / .env.local.');
        console.error('Set FIREBASE_PROJECT_ID and FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY).');
        process.exit(1);
    }

    let authUser = null;
    if (opts.create) {
        const created = await createAuthUser({
            email: opts.email,
            password: opts.password,
            displayName: opts.displayName || 'Nodal Admin',
            emailVerified: true
        });
        const createdUid = created?.localId;
        if (!createdUid) {
            throw new Error('Failed to create standalone Auth user (missing localId).');
        }
        authUser = await getAuthUser(createdUid);
    } else {
        authUser = opts.uid
            ? await getAuthUser(opts.uid)
            : await getAuthUserByEmail(opts.email);
    }

    if (!authUser?.localId) {
        console.error(`Error: Account not found (${opts.uid || opts.email}).`);
        process.exit(1);
    }

    const uid = authUser.localId;
    let existingClaims = {};
    if (authUser.customAttributes) {
        try {
            existingClaims = JSON.parse(authUser.customAttributes) || {};
        } catch {
            existingClaims = {};
        }
    }

    const accountType = opts.role === 'admin' ? 'admin_only' : 'standard';
    const nextClaims = {
        ...existingClaims,
        role: opts.role,
        plan: opts.plan || existingClaims.plan || 'free',
        accountType
    };

    await setCustomUserClaims(uid, nextClaims);

    const nowIso = new Date().toISOString();
    const docPatch = {
        email: authUser.email || opts.email || null,
        displayName: opts.displayName || authUser.displayName || (opts.role === 'admin' ? 'Nodal Admin' : 'Nodal User'),
        role: opts.role,
        accountType,
        status: 'active',
        updatedAt: nowIso
    };
    if (opts.create) {
        docPatch.authProvider = 'firebase';
        docPatch.createdAt = nowIso;
    }
    if (opts.plan || opts.create) {
        docPatch.subscription = {
            plan: nextClaims.plan,
            status: nextClaims.plan === 'pro' ? 'active' : 'none',
            provider: nextClaims.plan === 'pro' ? 'admin_grant' : null,
            customerId: null,
            currentPeriodEnd: null
        };
    }

    await patchFirestoreDoc(`users/${uid}`, docPatch);
    await writeAdminAuditLog({
        actorUid: 'cli-bootstrap',
        actorEmail: null,
        action: opts.create ? 'cli_create_admin' : 'cli_set_role',
        targetUid: uid,
        details: {
            role: nextClaims.role,
            plan: nextClaims.plan,
            accountType,
            targetEmail: authUser.email || opts.email || null
        }
    });

    console.log(`${opts.create ? 'Created standalone account' : 'Updated claims'} for ${authUser.email || uid} (${uid}):`);
    console.log(`  role        = ${nextClaims.role}`);
    console.log(`  accountType = ${nextClaims.accountType}`);
    console.log(`  plan        = ${nextClaims.plan}`);
    if (nextClaims.role === 'admin') {
        console.log('Next step: Open /admin (e.g. http://localhost:3000/admin) and sign in with this Email & Password.');
        console.log('If this account was already signed in, sign out first so the new ID token claims take effect.');
    }
}

main().catch((err) => {
    console.error('Failed to configure admin account:', err?.message || err);
    process.exit(1);
});
