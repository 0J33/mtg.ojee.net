// Image relay for the 3d table. WebGL can only use images whose host sends
// CORS headers; many image hosts (custom card art, playmats) don't. The
// client falls back to /api/img?u=<url> for those. Public addresses only,
// images only, size-capped, short in-memory cache.
const express = require('express');
const dns = require('dns').promises;
const net = require('net');

const router = express.Router();
const MAX_BYTES = 8 * 1024 * 1024;
const CACHE_MAX = 150;
const cache = new Map(); // url -> { type, body, at }

function privateAddress(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
    }
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return privateAddress(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

async function safeUrl(raw) {
    let u;
    try { u = new URL(raw); } catch (_) { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    const addrs = await dns.lookup(u.hostname, { all: true }).catch(() => []);
    if (!addrs.length || addrs.some(a => privateAddress(a.address))) return null;
    return u;
}

router.get('/', async (req, res) => {
    const raw = String(req.query.u || '');
    if (raw.length > 1200) return res.status(400).end();
    const hit = cache.get(raw);
    if (hit) {
        cache.delete(raw); cache.set(raw, hit);
        res.set({ 'Content-Type': hit.type, 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*' });
        return res.send(hit.body);
    }
    try {
        let url = raw, resp;
        for (let hop = 0; hop < 4; hop++) {
            const u = await safeUrl(url);
            if (!u) return res.status(400).end();
            resp = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'mtg.ojee.net image relay', Accept: 'image/*' } });
            if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
                url = new URL(resp.headers.get('location'), u).toString();
                continue;
            }
            break;
        }
        if (!resp || !resp.ok) return res.status(502).end();
        const type = resp.headers.get('content-type') || '';
        if (!type.startsWith('image/') || type.includes('svg')) return res.status(415).end();
        const len = Number(resp.headers.get('content-length') || 0);
        if (len > MAX_BYTES) return res.status(413).end();
        const chunks = [];
        let total = 0;
        for await (const c of resp.body) {
            total += c.length;
            if (total > MAX_BYTES) return res.status(413).end();
            chunks.push(c);
        }
        const body = Buffer.concat(chunks);
        cache.set(raw, { type, body, at: Date.now() });
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        res.set({ 'Content-Type': type, 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*' });
        res.send(body);
    } catch (_) {
        res.status(502).end();
    }
});

module.exports = router;
