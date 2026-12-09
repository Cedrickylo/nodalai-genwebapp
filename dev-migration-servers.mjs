// dev-migration-servers.mjs
// Dual-domain mock server for local testing of cross-domain migration handoff:
// - Server 1 (Old Domain Mock / nodal-gamma.vercel.app): http://localhost:3000
// - Server 2 (New Domain Mock / nodal.cedrickylo.cc):     http://localhost:3001

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT_DIR = process.cwd();
const HOST = process.env.HOST || 'localhost';

const OLD_DOMAIN_PORT = Number(process.env.OLD_PORT || 3000);
const NEW_DOMAIN_PORT = Number(process.env.NEW_PORT || 3001);

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8'
};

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

// Load env vars
loadEnvFile(path.join(ROOT_DIR, '.env'), false);
loadEnvFile(path.join(ROOT_DIR, '.env.local'), true);

function parseJsonBody(req) {
    return new Promise((resolve, reject) => {
        if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
            resolve(undefined);
            return;
        }
        const chunks = [];
        let totalBytes = 0;
        req.on('data', (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes > 4 * 1024 * 1024) {
                reject(new Error('Body too large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) {
                resolve(undefined);
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch {
                resolve(raw);
            }
        });
        req.on('error', reject);
    });
}

function enhanceResponse(res) {
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (obj) => {
        if (!res.headersSent) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        res.end(JSON.stringify(obj));
        return res;
    };
    res.send = (val) => {
        if (val === undefined || val === null) {
            res.end();
        } else if (typeof val === 'object' && !Buffer.isBuffer(val)) {
            return res.json(val);
        } else {
            res.end(val);
        }
        return res;
    };
    return res;
}

async function handleApiRequest(req, res, pathname) {
    const relRoute = pathname.replace(/^\/api\/+/, '').replace(/\/+$/, '');
    if (!relRoute || relRoute.includes('..') || path.basename(relRoute).startsWith('_')) {
        res.status(404).json({ error: 'API route not found' });
        return;
    }

    const candidateJs = path.resolve(ROOT_DIR, 'api', relRoute.endsWith('.js') ? relRoute : `${relRoute}.js`);
    const apiRoot = path.resolve(ROOT_DIR, 'api') + path.sep;
    if (!candidateJs.startsWith(apiRoot) || !fs.existsSync(candidateJs)) {
        res.status(404).json({ error: 'API route not found' });
        return;
    }

    try {
        req.body = await parseJsonBody(req);
        const modUrl = `${pathToFileURL(candidateJs).href}?v=${Date.now()}`;
        const mod = await import(modUrl);
        if (typeof mod?.default !== 'function') {
            res.status(500).json({ error: 'Invalid API handler export' });
            return;
        }
        await mod.default(req, res);
    } catch (err) {
        console.error(`[mock-server] API error in ${pathname}:`, err);
        if (!res.writableEnded) {
            res.status(500).json({ error: err?.message || 'Internal Server Error' });
        }
    }
}

function handleStaticRequest(req, res, pathname) {
    let cleanPath = decodeURIComponent(pathname);
    if (cleanPath === '/') cleanPath = '/index.html';

    const segments = cleanPath.split('/').filter(Boolean);
    if (
        segments.some((s) => s.startsWith('.')) ||
        (cleanPath.endsWith('.mjs') && (cleanPath === '/dev-server.mjs' || cleanPath === '/dev-migration-servers.mjs')) ||
        (segments[0] === 'api' && path.basename(cleanPath).startsWith('_')) ||
        (segments[0] === 'scripts' && segments[1] === 'admin')
    ) {
        res.status(403).json({ error: 'Forbidden' });
        return;
    }

    let filePath = path.resolve(ROOT_DIR, `.${cleanPath}`);
    if (!filePath.startsWith(path.resolve(ROOT_DIR))) {
        res.status(403).json({ error: 'Forbidden' });
        return;
    }

    if (!fs.existsSync(filePath) && !path.extname(filePath) && fs.existsSync(`${filePath}.html`)) {
        filePath = `${filePath}.html`;
    } else if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
    }

    if (!fs.existsSync(filePath)) {
        const notFoundPage = path.join(ROOT_DIR, '404.html');
        if (fs.existsSync(notFoundPage)) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            fs.createReadStream(notFoundPage).pipe(res);
            return;
        }
        res.status(404).json({ error: 'Not Found' });
        return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
    fs.createReadStream(filePath).pipe(res);
}

function createDomainServer(port, domainLabel) {
    const server = http.createServer(async (req, res) => {
        enhanceResponse(res);
        const reqUrl = new URL(req.url || '/', `http://${HOST}:${port}`);
        req.query = Object.fromEntries(reqUrl.searchParams.entries());

        if (reqUrl.pathname.startsWith('/api/')) {
            await handleApiRequest(req, res, reqUrl.pathname);
            return;
        }
        handleStaticRequest(req, res, reqUrl.pathname);
    });

    server.listen(port, HOST, () => {
        console.log(`[mock-server] ${domainLabel} running at http://${HOST}:${port}`);
    });
    return server;
}

console.log('------------------------------------------------------------');
console.log('🚀 Dual Cross-Domain Migration Test Servers');
console.log('------------------------------------------------------------');
console.log(`Old Domain (nodal-gamma.vercel.app): http://${HOST}:${OLD_DOMAIN_PORT}`);
console.log(`New Domain (nodal.cedrickylo.cc):     http://${HOST}:${NEW_DOMAIN_PORT}`);
console.log('------------------------------------------------------------');

createDomainServer(OLD_DOMAIN_PORT, 'OLD Domain (nodal-gamma.vercel.app)');
createDomainServer(NEW_DOMAIN_PORT, 'NEW Domain (nodal.cedrickylo.cc)');
