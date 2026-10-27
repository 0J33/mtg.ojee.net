// Table geometry shared with the 3d client (client/src/tabletop/layout.js —
// keep the numbers in sync). Every battlefield card has a mat-local position
// in cm: px across the mat (+ = owner's right), py into it (+ = toward the
// table centre). null means "not placed yet"; ensurePlacements fills those in
// before each broadcast so every client draws the same board.

const CARD_W = 6.3;
const CARD_H = 8.8;
const MAT_W = 90;
const MAT_D = 48;
// Battlefield area inside the mat (the zone columns sit outside it).
const BF_X = 31;   // |px| <= BF_X
const BF_Y = 21;   // |py| <= BF_Y
const SLOT = 7.2;  // horizontal pitch between auto-placed cards

// Rows, nearest the owner first. A card goes to the first row of its kind
// with a free slot, then spills into the others.
const ROWS = { land: -15.5, other: -5, creature: 5.5, creature2: 15.5 };

function rowOrder(card) {
    const t = (card.typeLine || '').toLowerCase();
    if (t.includes('land') && !t.includes('creature')) return ['land', 'other', 'creature', 'creature2'];
    if (t.includes('creature')) return ['creature', 'creature2', 'other', 'land'];
    return ['other', 'creature2', 'creature', 'land'];
}

function clampPos(px, py) {
    const x = Number(px), y = Number(py);
    if (!isFinite(x) || !isFinite(y)) return null;
    return {
        px: Math.round(Math.max(-MAT_W / 2 - 30, Math.min(MAT_W / 2 + 30, x)) * 100) / 100,
        py: Math.round(Math.max(-MAT_D / 2 - 30, Math.min(MAT_D / 2 + 60, y)) * 100) / 100,
    };
}

function slotsFor(y) {
    const out = [];
    const n = Math.floor((BF_X * 2) / SLOT);
    const start = -((n - 1) * SLOT) / 2;
    // Fill outward from the middle so a small board stays centred.
    const order = [];
    for (let i = 0; i < n; i++) order.push(i);
    order.sort((a, b) => Math.abs(a - (n - 1) / 2) - Math.abs(b - (n - 1) / 2) || a - b);
    for (const i of order) out.push({ px: start + i * SLOT, py: y });
    return out;
}

function placeOne(card, placed) {
    // Same-name untouched permanents (basic lands, token armies) pile up on
    // the first copy instead of eating a slot each.
    if (!card.faceDown) {
        const twins = placed.filter(c => c.name === card.name && !c.faceDown && c.px != null);
        // Newer copies cascade toward the owner and sit on top, so every
        // title bar stays readable. A full cascade starts a new pile.
        const piles = new Map();
        for (const c of twins) {
            const key = c.px.toFixed(1);
            if (!piles.has(key)) piles.set(key, []);
            piles.get(key).push(c);
        }
        for (const pile of piles.values()) {
            const base = pile.reduce((a, b) => (b.py > a.py ? b : a));
            const py = base.py - 0.9 * pile.length;
            if (py >= -BF_Y) return { px: base.px, py, top: true };
        }
    }
    const free = (p) => placed.every(c => c.px == null
        || Math.abs(c.px - p.px) > CARD_W * 0.9 || Math.abs(c.py - p.py) > CARD_H * 0.8);
    for (const row of rowOrder(card)) {
        for (const slot of slotsFor(ROWS[row])) if (free(slot)) return slot;
    }
    // Board is full: drop it slightly offset on the main row.
    const row = ROWS[rowOrder(card)[0]];
    return { px: (Math.random() - 0.5) * BF_X, py: row + (Math.random() - 0.5) * 3 };
}

function ensurePlacements(room) {
    for (const p of room.players || []) {
        const zones = p.zones || {};
        const bf = zones.battlefield || [];
        for (const zoneName of Object.keys(zones)) {
            if (zoneName === 'battlefield' || !Array.isArray(zones[zoneName])) continue;
            for (const c of zones[zoneName]) if (c && c.px != null) { c.px = null; c.py = null; }
        }
        // Coordinates are only meaningful on the mat they were set for. A
        // card that changed controller by any route (menu, take control,
        // end-of-turn return) gets a proper spot in its new owner's rows.
        for (const c of bf) {
            if (c.px == null) continue;
            if (!c.pxOwner) c.pxOwner = p.userId;
            else if (c.pxOwner !== p.userId) { c.px = null; c.py = null; }
        }
        const placed = bf.filter(c => c.px != null);
        let topZ = bf.reduce((m, c) => Math.max(m, c.zIndex || 0), 0);
        for (const c of bf) {
            if (c.px != null) continue;
            const pos = placeOne(c, placed);
            c.px = Math.round(pos.px * 100) / 100;
            c.py = Math.round(pos.py * 100) / 100;
            c.zIndex = ++topZ;
            c.pxOwner = p.userId;
            placed.push(c);
        }
    }
}

const MAT_PRESETS = new Set(['midnight', 'emerald', 'crimson', 'azure', 'umber', 'violet', 'slate', 'gold']);

// An image link, or a mat uploaded to this server (/api/mats/<file>).
const MAT_IMAGE = /^(https?:\/\/[^\s"'<>]{4,2000}|\/api\/mats\/[a-f0-9]{40}\.(jpg|png|webp|gif))$/;

// Returns the cleaned mat; `error` is set when an image was asked for and
// refused, so the client can say why instead of silently dropping it.
function sanitizeMat(input = {}, prev = {}) {
    const out = { preset: prev.preset || 'midnight', image: prev.image || null, sleeve: prev.sleeve || null };
    let error = null;
    if (typeof input.preset === 'string' && MAT_PRESETS.has(input.preset)) out.preset = input.preset;
    if ('image' in input) {
        const u = typeof input.image === 'string' ? input.image.trim() : '';
        if (!u) out.image = null;
        else if (MAT_IMAGE.test(u)) out.image = u;
        else error = 'That isn\'t an image link (it should start with https://).';
    }
    if ('sleeve' in input) {
        const s = typeof input.sleeve === 'string' ? input.sleeve.trim() : '';
        out.sleeve = /^#[0-9a-fA-F]{6}$/.test(s) ? s : null;
    }
    return { mat: out, error };
}

// Inside the battlefield area of a mat (not the pile columns, not off the edge)?
function inBattlefield(px, py) {
    return Math.abs(px) <= BF_X + 3 && Math.abs(py) <= BF_Y + 2;
}

module.exports = { CARD_W, CARD_H, MAT_W, MAT_D, clampPos, ensurePlacements, sanitizeMat, inBattlefield };
