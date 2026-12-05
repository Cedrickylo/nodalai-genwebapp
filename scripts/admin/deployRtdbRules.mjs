// scripts/admin/deployRtdbRules.mjs
// CLI utility to deploy database.rules.json to Firebase Realtime Database using Service Account credentials.
// Reads FIREBASE_DATABASE_URL and service account env vars from .env / .env.local without printing secrets.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getServiceAccountAccessToken, getRtdbJson } from '../../api/_firebaseServer.js';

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

async function main() {
    loadEnvFile(path.join(ROOT_DIR, '.env'), false);
    loadEnvFile(path.join(ROOT_DIR, '.env.local'), true);

    const dbUrlRaw = process.env.FIREBASE_DATABASE_URL || '';
    if (!dbUrlRaw) {
        console.error('Error: FIREBASE_DATABASE_URL is not configured in .env / .env.local.');
        process.exit(1);
    }

    const rulesPath = path.join(ROOT_DIR, 'database.rules.json');
    if (!fs.existsSync(rulesPath)) {
        console.error(`Error: ${rulesPath} does not exist.`);
        process.exit(1);
    }

    const rawRules = fs.readFileSync(rulesPath, 'utf8');
    // Validate JSON syntax before uploading
    const parsed = JSON.parse(rawRules);

    const token = await getServiceAccountAccessToken();
    const dbUrl = dbUrlRaw.replace(/\/+$/, '');
    const putUrl = `${dbUrl}/.settings/rules.json?access_token=${encodeURIComponent(token)}`;

    const putRes = await fetch(putUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: rawRules
    });

    if (!putRes.ok) {
        const errText = await putRes.text().catch(() => '');
        console.error(`Error deploying RTDB rules (${putRes.status}): ${errText}`);
        process.exit(1);
    }

    const verified = await getRtdbJson('.settings/rules');
    const localSerialized = JSON.stringify(parsed);
    const remoteSerialized = JSON.stringify(verified);
    if (localSerialized !== remoteSerialized) {
        console.warn('Warning: Uploaded RTDB rules succeeded, but GET verification returned a slightly different structure.');
    }

    console.log('Successfully deployed database.rules.json to Firebase Realtime Database.');
}

main().catch((err) => {
    console.error('RTDB rules deployment failed:', err?.message || err);
    process.exit(1);
});
