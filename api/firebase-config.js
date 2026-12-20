// api/firebase-config.js
// Cloudflare Workers API handler returning public Firebase Web App config from
// Worker Environment Variables so open-source repos never hardcode project keys.

import { applyCors } from './_security.js';
import { handleMigrateSession } from './_migrateSession.js';

export default async function handler(req, res) {
    if (req.query?.route === 'migrate-session' || req.method === 'POST') {
        return handleMigrateSession(req, res);
    }

    const corsAllowed = applyCors(req, res);
    if (!corsAllowed) {
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'GET') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    const config = {
        apiKey: process.env.FIREBASE_WEB_API_KEY || '',
        authDomain: process.env.FIREBASE_AUTH_DOMAIN || '',
        projectId: process.env.FIREBASE_PROJECT_ID || '',
        databaseURL: process.env.FIREBASE_DATABASE_URL || '',
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET || '',
        messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '',
        appId: process.env.FIREBASE_APP_ID || ''
    };

    const configured = Boolean(
        config.apiKey &&
        config.authDomain &&
        config.projectId &&
        config.appId
    );

    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const turnstileSiteKey = String(process.env.TURNSTILE_SITE_KEY || '').trim();

    return res.status(200).json({
        configured,
        config,
        ...(turnstileSiteKey ? { turnstileSiteKey } : {})
    });
}
