import * as THREE from 'three';
import { SERVER_URL } from '../../socket';

// Hosts without CORS headers can't feed WebGL directly; the server relays them.
export function proxied(url) {
    return `${SERVER_URL}/api/img?u=${encodeURIComponent(url)}`;
}
const isProxied = (url) => url.includes('/api/img?u=');

// Texture cache with reference counting and an LRU for idle textures.
//
// Images decode off the main thread (createImageBitmap via ImageBitmapLoader)
// and at most MAX_PARALLEL download at once, so a 100-card deck arriving at
// once doesn't stall a frame. Textures nobody references are kept around for
// a while (re-tapping the same card shouldn't refetch), then disposed.

const MAX_PARALLEL = 8;
const IDLE_KEEP = 120;

export default class TextureCache {
    constructor(engine) {
        this.engine = engine;
        this.entries = new Map(); // url -> { tex, refs, lastUsed, state, waiters }
        this.queue = [];
        this.active = 0;
        this.loader = new THREE.ImageBitmapLoader();
        this.loader.setOptions({ imageOrientation: 'flipY' });
        this.loader.setCrossOrigin('anonymous');
        this.failed = new Set();
    }

    // Returns the entry's texture (may still be loading — `onReady` fires
    // when the pixels arrive, or with null if the image can't be loaded).
    acquire(url, onReady) {
        let e = this.entries.get(url);
        const fresh = !e;
        if (fresh) {
            e = { tex: null, refs: 0, lastUsed: 0, state: 'queued', waiters: new Set() };
            this.entries.set(url, e);
            if (this.failed.has(url)) e.state = 'failed';
        }
        // Count the reference before queueing: the pump drops entries
        // nobody holds.
        e.refs++;
        e.lastUsed = performance.now();
        if (e.state === 'ready') onReady?.(e.tex);
        else if (e.state === 'failed') onReady?.(null);
        else if (onReady) e.waiters.add(onReady);
        if (fresh && e.state === 'queued') this._enqueue(url, e);
        return e.state === 'ready' ? e.tex : null;
    }

    release(url, onReady) {
        const e = this.entries.get(url);
        if (!e) return;
        if (onReady) e.waiters.delete(onReady);
        e.refs = Math.max(0, e.refs - 1);
        e.lastUsed = performance.now();
        if (e.refs === 0) this._trim();
    }

    _enqueue(url, e) {
        this.queue.push(url);
        this._pump();
    }

    _pump() {
        while (this.active < MAX_PARALLEL && this.queue.length) {
            const url = this.queue.shift();
            const e = this.entries.get(url);
            if (!e || e.state !== 'queued') continue;
            if (e.refs === 0 && e.waiters.size === 0) { this.entries.delete(url); continue; }
            e.state = 'loading';
            this.active++;
            this.loader.load(e.viaProxy ? proxied(url) : url, (bitmap) => {
                this.active--;
                const tex = new THREE.Texture(bitmap);
                tex.colorSpace = THREE.SRGBColorSpace;
                tex.flipY = false;
                tex.anisotropy = Math.min(8, this.engine.maxAnisotropy);
                tex.generateMipmaps = true;
                tex.minFilter = THREE.LinearMipmapLinearFilter;
                tex.needsUpdate = true;
                e.tex = tex;
                e.state = 'ready';
                for (const w of e.waiters) w(tex);
                e.waiters.clear();
                this.engine.invalidate();
                this._pump();
            }, undefined, () => {
                this.active--;
                // Retry once through the relay before giving up.
                if (!isProxied(url) && !e.viaProxy) {
                    e.viaProxy = true;
                    e.state = 'queued';
                    this.queue.unshift(url);
                    this._pump();
                    return;
                }
                e.state = 'failed';
                this.failed.add(url);
                for (const w of e.waiters) w(null);
                e.waiters.clear();
                this._pump();
            });
        }
    }

    _trim() {
        const idle = [];
        for (const [url, e] of this.entries) if (e.refs === 0 && e.state === 'ready') idle.push([url, e]);
        if (idle.length <= IDLE_KEEP) return;
        idle.sort((a, b) => a[1].lastUsed - b[1].lastUsed);
        for (const [url, e] of idle.slice(0, idle.length - IDLE_KEEP)) {
            e.tex.image?.close?.();
            e.tex.dispose();
            this.entries.delete(url);
        }
    }

    dispose() {
        for (const e of this.entries.values()) { e.tex?.image?.close?.(); e.tex?.dispose(); }
        this.entries.clear();
        this.queue = [];
    }
}

// ─── scryfall url tiers ────────────────────────────────────────────────
// small = 146×204, normal = 488×680. Non-scryfall urls have one tier.
export function artUrl(url, tier) {
    if (!url) return null;
    if (!/\/\/cards\.scryfall\.io\//.test(url)) return url;
    const t = tier >= 1 ? 'normal' : 'small';
    return url.replace(/\/(small|normal|large|png|art_crop|border_crop)\//, `/${t}/`)
        .replace(/\.png(\?|$)/, '.jpg$1');
}

// ─── procedural textures ───────────────────────────────────────────────

function canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
}

function finish(c, { repeat = false, aniso = 8, srgb = true } = {}) {
    const t = new THREE.CanvasTexture(c);
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = aniso;
    if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; }
    return t;
}

// Grain on the colour channels only — transparent pixels (a mat's rounded
// corners) must stay transparent.
function noise(ctx, w, h, amount) {
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
        if (!d[i + 3]) continue;
        const n = (Math.random() - 0.5) * amount;
        d[i] += n; d[i + 1] += n; d[i + 2] += n;
    }
    ctx.putImageData(img, 0, 0);
}

// Tabletop felt: dark green-black with fine fibre noise. Tiles.
export function feltTexture() {
    const c = canvas(512, 512), x = c.getContext('2d');
    x.fillStyle = '#1b2a22';
    x.fillRect(0, 0, 512, 512);
    noise(x, 512, 512, 18);
    x.globalAlpha = 0.05;
    for (let i = 0; i < 2600; i++) {
        x.strokeStyle = Math.random() < 0.5 ? '#000' : '#4a6a55';
        const px = Math.random() * 512, py = Math.random() * 512, a = Math.random() * Math.PI;
        x.beginPath(); x.moveTo(px, py); x.lineTo(px + Math.cos(a) * 6, py + Math.sin(a) * 6); x.stroke();
    }
    return finish(c, { repeat: true });
}

// Dark walnut for the table rim. Long grain along u.
export function woodTexture() {
    const c = canvas(1024, 256), x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 0, 256);
    g.addColorStop(0, '#3a2414'); g.addColorStop(0.5, '#4a2e19'); g.addColorStop(1, '#2e1c10');
    x.fillStyle = g; x.fillRect(0, 0, 1024, 256);
    for (let i = 0; i < 140; i++) {
        const y = Math.random() * 256;
        x.strokeStyle = `rgba(${Math.random() < 0.5 ? '20,10,4' : '110,72,40'},${0.08 + Math.random() * 0.15})`;
        x.lineWidth = 0.6 + Math.random() * 2.2;
        x.beginPath(); x.moveTo(0, y);
        for (let px = 0; px <= 1024; px += 64) x.lineTo(px, y + Math.sin(px / (90 + Math.random() * 40) + i) * 3);
        x.stroke();
    }
    noise(x, 1024, 256, 10);
    return finish(c, { repeat: true });
}

// Floor far below: barely visible boards fading into dark.
export function floorTexture() {
    const c = canvas(512, 512), x = c.getContext('2d');
    x.fillStyle = '#17110c'; x.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 8; i++) {
        x.fillStyle = i % 2 ? '#1b140e' : '#150f0a';
        x.fillRect(0, i * 64, 512, 62);
    }
    noise(x, 512, 512, 8);
    return finish(c, { repeat: true });
}

// Soft blob for card shadows (white = opaque, used as alpha).
export function blobTexture() {
    const c = canvas(128, 160), x = c.getContext('2d');
    x.fillStyle = '#000'; x.fillRect(0, 0, 128, 160);
    x.filter = 'blur(10px)';
    x.fillStyle = '#fff';
    roundRect(x, 24, 24, 80, 112, 10); x.fill();
    const t = finish(c, { srgb: false });
    return t;
}

// The glow under a selected / hovered card.
export function glowTexture() {
    const c = canvas(128, 160), x = c.getContext('2d');
    x.fillStyle = '#000'; x.fillRect(0, 0, 128, 160);
    x.filter = 'blur(7px)';
    x.strokeStyle = '#fff'; x.lineWidth = 9;
    roundRect(x, 20, 20, 88, 120, 9); x.stroke();
    return finish(c, { srgb: false });
}

export function roundRect(x, l, t, w, h, r) {
    x.beginPath();
    x.moveTo(l + r, t); x.lineTo(l + w - r, t); x.quadraticCurveTo(l + w, t, l + w, t + r);
    x.lineTo(l + w, t + h - r); x.quadraticCurveTo(l + w, t + h, l + w - r, t + h);
    x.lineTo(l + r, t + h); x.quadraticCurveTo(l, t + h, l, t + h - r);
    x.lineTo(l, t + r); x.quadraticCurveTo(l, t, l + r, t);
    x.closePath();
}

// ─── card backs (one per sleeve colour) ──────────────────────────────

const BACK_URL = 'https://backs.scryfall.io/normal/0/a/0aeebaf5-8c7d-4636-9e82-8c27447861f7.jpg';
let backImagePromise = null;
function loadBackImage() {
    if (!backImagePromise) {
        backImagePromise = new Promise((resolve) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => resolve(img);
            img.onerror = () => resolve(null);
            img.src = BACK_URL;
        });
    }
    return backImagePromise;
}

const backCache = new Map();
export function cardBackTexture(sleeve, onUpdate) {
    const key = sleeve || 'none';
    if (backCache.has(key)) return backCache.get(key);
    const c = canvas(320, 448), x = c.getContext('2d');
    const draw = (img) => {
        x.clearRect(0, 0, 320, 448);
        const inset = sleeve ? 9 : 0;
        if (sleeve) {
            x.fillStyle = sleeve; roundRect(x, 0, 0, 320, 448, 16); x.fill();
            const g = x.createLinearGradient(0, 0, 320, 448);
            g.addColorStop(0, 'rgba(255,255,255,0.18)'); g.addColorStop(0.5, 'rgba(255,255,255,0)'); g.addColorStop(1, 'rgba(0,0,0,0.25)');
            x.fillStyle = g; roundRect(x, 0, 0, 320, 448, 16); x.fill();
        }
        if (img) {
            x.save(); roundRect(x, inset, inset, 320 - inset * 2, 448 - inset * 2, 12); x.clip();
            x.drawImage(img, inset, inset, 320 - inset * 2, 448 - inset * 2); x.restore();
        } else {
            x.fillStyle = '#3b2a1c'; roundRect(x, inset, inset, 320 - inset * 2, 448 - inset * 2, 12); x.fill();
            x.strokeStyle = '#8a7350'; x.lineWidth = 6; x.stroke();
        }
    };
    draw(null);
    const tex = finish(c);
    tex.generateMipmaps = true;
    backCache.set(key, tex);
    loadBackImage().then(img => { if (img) { draw(img); tex.needsUpdate = true; onUpdate?.(); } });
    return tex;
}

// ─── generated card faces (no art, or art that won't load) ───────────

const COLOR_FRAME = { W: '#d8d0b8', U: '#3a6ea8', B: '#3a3330', R: '#b0483a', G: '#3f7a4a' };

export function generatedFace(card) {
    const c = canvas(320, 448), x = c.getContext('2d');
    const cols = (card.colors || []).filter(k => COLOR_FRAME[k]);
    const frame = cols.length === 1 ? COLOR_FRAME[cols[0]] : cols.length > 1 ? '#b89a50' : '#8a8a8a';
    x.fillStyle = '#111'; roundRect(x, 0, 0, 320, 448, 16); x.fill();
    x.fillStyle = frame; roundRect(x, 10, 10, 300, 428, 10); x.fill();
    x.fillStyle = 'rgba(0,0,0,0.25)'; roundRect(x, 10, 10, 300, 428, 10); x.fill();
    x.fillStyle = '#efe8d8'; roundRect(x, 18, 18, 284, 36, 6); x.fill();
    x.fillStyle = '#111'; x.font = '600 19px Georgia, serif'; x.textBaseline = 'middle';
    const name = card.name || 'Card';
    x.fillText(fit(x, name, 200), 28, 37);
    x.textAlign = 'right'; x.font = '15px Georgia, serif';
    x.fillText((card.manaCost || '').replace(/[{}]/g, ''), 292, 37);
    x.textAlign = 'left';
    // Art window: a soft gradient in the card's colour.
    const g = x.createLinearGradient(0, 60, 0, 240);
    g.addColorStop(0, frame); g.addColorStop(1, '#1a1a1a');
    x.fillStyle = g; x.fillRect(22, 60, 276, 178);
    x.fillStyle = 'rgba(255,255,255,0.75)'; x.font = '600 44px Georgia, serif'; x.textAlign = 'center';
    x.fillText((name[0] || '?').toUpperCase(), 160, 150); x.textAlign = 'left';
    x.fillStyle = '#efe8d8'; roundRect(x, 18, 244, 284, 28, 6); x.fill();
    x.fillStyle = '#111'; x.font = '14px Georgia, serif';
    x.fillText(fit(x, card.typeLine || '', 268), 26, 258);
    x.fillStyle = '#f4efe2'; roundRect(x, 22, 278, 276, 140, 4); x.fill();
    x.fillStyle = '#1a1a1a'; x.font = '13px Georgia, serif';
    wrap(x, card.oracleText || '', 30, 294, 262, 16, 7);
    if (card.power || card.toughness) {
        x.fillStyle = '#efe8d8'; roundRect(x, 236, 404, 66, 30, 6); x.fill();
        x.fillStyle = '#111'; x.font = '600 17px Georgia, serif'; x.textAlign = 'center';
        x.fillText(`${card.power}/${card.toughness}`, 269, 420);
    }
    const t = finish(c);
    t.generateMipmaps = true;
    return t;
}

function fit(x, text, max) {
    if (x.measureText(text).width <= max) return text;
    let s = text;
    while (s.length > 1 && x.measureText(s + '…').width > max) s = s.slice(0, -1);
    return s + '…';
}

function wrap(x, text, l, t, w, lh, maxLines) {
    const lines = [];
    for (const para of String(text).split('\n')) {
        let line = '';
        for (const word of para.split(' ')) {
            const test = line ? line + ' ' + word : word;
            if (x.measureText(test).width > w && line) { lines.push(line); line = word; } else line = test;
        }
        lines.push(line);
    }
    lines.slice(0, maxLines).forEach((ln, i) => x.fillText(i === maxLines - 1 && lines.length > maxLines ? ln + '…' : ln, l, t + i * lh));
}

// ─── mats ──────────────────────────────────────────────────────────────

export const MAT_PRESETS = {
    midnight: { name: 'Midnight', base: '#15171c', glow: '#2a3140', line: '#d4af6f' },
    emerald: { name: 'Emerald', base: '#0f1f17', glow: '#1d4a33', line: '#9ad0a0' },
    crimson: { name: 'Crimson', base: '#1e0e0f', glow: '#4a1a1c', line: '#e0a080' },
    azure: { name: 'Azure', base: '#0d1520', glow: '#1b3a5a', line: '#9cc4e8' },
    umber: { name: 'Umber', base: '#1d150d', glow: '#3e2a16', line: '#e0bd7c' },
    violet: { name: 'Violet', base: '#160f1d', glow: '#352048', line: '#c8a8e8' },
    slate: { name: 'Slate', base: '#17191a', glow: '#33383a', line: '#c8c8c8' },
    gold: { name: 'Gilded', base: '#1a150b', glow: '#4a3a18', line: '#f0d080' },
};

// A mat: preset colour field, zone outlines, the owner's name engraved
// along the near edge. Drawn at 10px per cm.
export function matTexture({ preset, name, zones, image, w = 90, d = 48, slot = { w: 6.8, h: 9.2 }, divider }, onUpdate) {
    const P = MAT_PRESETS[preset] || MAT_PRESETS.midnight;
    // Laid out at 10px per cm, drawn at 1.5× so small labels stay crisp.
    const W = w * 10, H = d * 10, K = 1.5;
    const toX = (px) => (px + w / 2) * 10, toY = (py) => (d / 2 - py) * 10;
    const c = canvas(W * K, H * K), x = c.getContext('2d');
    const draw = (img) => {
        x.setTransform(K, 0, 0, K, 0, 0);
        x.clearRect(0, 0, W, H);
        x.save(); roundRect(x, 0, 0, W, H, 18); x.clip();
        if (img) {
            // Base colour first: a transparent image (a logo, a cut-out)
            // still sits on a solid mat.
            x.fillStyle = P.base; x.fillRect(0, 0, W, H);
            const s = Math.max(W / img.width, H / img.height);
            x.drawImage(img, (W - img.width * s) / 2, (H - img.height * s) / 2, img.width * s, img.height * s);
            x.fillStyle = 'rgba(0,0,0,0.28)'; x.fillRect(0, 0, W, H);
        } else {
            x.fillStyle = P.base; x.fillRect(0, 0, W, H);
            const g = x.createRadialGradient(W / 2, H * 0.4, 20, W / 2, H * 0.45, W * 0.6);
            g.addColorStop(0, P.glow); g.addColorStop(1, 'rgba(0,0,0,0)');
            x.fillStyle = g; x.fillRect(0, 0, W, H);
            // Faint sigil in the middle of the battlefield.
            x.globalAlpha = 0.07; x.strokeStyle = P.line; x.lineWidth = 2;
            for (let r = 60; r <= 150; r += 45) { x.beginPath(); x.arc(W / 2, H / 2, r, 0, Math.PI * 2); x.stroke(); }
            for (let i = 0; i < 12; i++) {
                const a = (i / 12) * Math.PI * 2;
                x.beginPath(); x.moveTo(W / 2 + Math.cos(a) * 60, H / 2 + Math.sin(a) * 60);
                x.lineTo(W / 2 + Math.cos(a) * 150, H / 2 + Math.sin(a) * 150); x.stroke();
            }
            x.globalAlpha = 1;
            noise(x, W * K, H * K, 7);
        }
        x.restore();
        // Border.
        x.strokeStyle = P.line; x.globalAlpha = 0.55; x.lineWidth = 3;
        roundRect(x, 6, 6, W - 12, H - 12, 14); x.stroke();
        x.globalAlpha = 0.25; x.lineWidth = 1.5;
        roundRect(x, 14, 14, W - 28, H - 28, 10); x.stroke();
        // Faint rule between the battlefield and the pile columns.
        if (divider) {
            x.globalAlpha = 0.18; x.lineWidth = 1.5;
            for (const sx of [-divider, divider]) {
                x.beginPath(); x.moveTo(toX(sx), 26); x.lineTo(toX(sx), H - 26); x.stroke();
            }
        }
        // Zone slots: card-sized dashed outlines on a faint dark backing, so
        // they read on any mat — bright, busy or oddly coloured.
        const sw = slot.w * 10, sh = slot.h * 10;
        x.globalAlpha = img ? 0.45 : 0.22; x.fillStyle = '#000';
        for (const z of zones || []) { roundRect(x, toX(z.px) - sw / 2, toY(z.py) - sh / 2, sw, sh, 6); x.fill(); }
        x.setLineDash([8, 6]);
        for (const [col, lw, a] of [['#000', 4, img ? 0.5 : 0], [P.line, 2, img ? 0.8 : 0.35]]) {
            if (!a) continue;
            x.globalAlpha = a; x.strokeStyle = col; x.lineWidth = lw;
            for (const z of zones || []) { roundRect(x, toX(z.px) - sw / 2, toY(z.py) - sh / 2, sw, sh, 6); x.stroke(); }
        }
        x.setLineDash([]);
        x.strokeStyle = P.line;
        x.font = '600 13px Cinzel, Georgia, serif'; x.textAlign = 'center'; x.fillStyle = P.line;
        // Labels shrink to fit inside their slot (60px of a 68px outline);
        // two-word labels can't wrap, so they just get smaller.
        x.globalAlpha = 0.6;
        x.textBaseline = 'middle';
        const fitW = sw - 12;
        for (const z of zones || []) {
            const text = z.label.toUpperCase();
            let size = 12;
            x.font = `600 ${size}px Cinzel, Georgia, serif`;
            const tw = x.measureText(text).width;
            if (tw > fitW) { size = Math.max(7, Math.floor(size * fitW / tw)); x.font = `600 ${size}px Cinzel, Georgia, serif`; }
            outlined(x, text, toX(z.px), toY(z.py), !!img);
        }
        x.textBaseline = 'alphabetic';
        // Name along the near edge.
        x.globalAlpha = img ? 0.95 : 0.5; x.font = '600 22px Cinzel, Georgia, serif';
        outlined(x, (name || '').toUpperCase().split('').join(' '), W / 2, H - 22, !!img);
        x.globalAlpha = 1;
    };
    let shown = null;
    draw(null);
    const tex = finish(c);
    tex.generateMipmaps = true;
    // The first draw may have used a fallback font; redraw in Cinzel.
    document.fonts?.ready.then(() => { draw(shown); tex.needsUpdate = true; onUpdate?.(); });
    if (image) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => { try { shown = img; draw(img); tex.needsUpdate = true; onUpdate?.(); } catch (_) { shown = null; draw(null); } };
        const src = image.startsWith('/') ? `${SERVER_URL}${image}` : image;
        img.onerror = () => { if (!isProxied(img.src) && !image.startsWith('/')) img.src = proxied(image); };
        img.src = src;
    }
    return tex;
}

// Text that stays legible on a busy image: a dark halo under the fill.
function outlined(x, text, cx, cy, strong) {
    if (strong) {
        const a = x.globalAlpha;
        x.save();
        x.globalAlpha = Math.min(1, a + 0.2);
        x.strokeStyle = 'rgba(0,0,0,0.85)'; x.lineWidth = 5; x.lineJoin = 'round';
        x.strokeText(text, cx, cy);
        x.restore();
    }
    x.fillText(text, cx, cy);
}

// A short label as a sprite-ready canvas texture (counters, piles).
export function labelTexture(text, { bg = 'rgba(12,12,12,0.86)', fg = '#e8e8e8', border = '#d4af6f', font = '600 44px Georgia, serif', pad = 18 } = {}) {
    const m = canvas(8, 8).getContext('2d');
    m.font = font;
    const w = Math.ceil(m.measureText(text).width) + pad * 2;
    const h = 64;
    const c = canvas(Math.max(h, w), h), x = c.getContext('2d');
    x.fillStyle = bg; roundRect(x, 2, 2, c.width - 4, h - 4, (h - 4) / 2); x.fill();
    if (border) { x.strokeStyle = border; x.lineWidth = 3; x.stroke(); }
    x.fillStyle = fg; x.font = font; x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText(text, c.width / 2, h / 2 + 2);
    const t = finish(c);
    t.userData = { aspect: c.width / h };
    return t;
}
