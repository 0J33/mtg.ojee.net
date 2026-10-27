// Table geometry, in centimetres. Pure math, no three.js. The server mirrors
// the card / mat numbers in server/socket/tableLayout.js — keep them in sync.
//
// World frame: y up, the felt is y = 0, the table centre is the origin.
// Seat frame (mat-local): origin at the mat centre, +px to the owner's right,
// +py away from the owner toward the table centre. A seat sits at angle θ
// around the table; world = matCentre + Ry(θ)·(px, 0, -py).

export const CARD_W = 6.3;
export const CARD_H = 8.8;
export const MAT_W = 90;
export const MAT_D = 48;
export const BF_X = 31;
export const BF_Y = 21;
// Pile slots: a card-sized outline (6.8 × 9.2) with a 2.8 cm margin to the
// mat's edge and 1.6 cm between slots.
export const SLOT_W = 6.8;
export const SLOT_H = 9.2;
const SLOT_MARGIN = 2.8;
const SLOT_GAP = 1.6;
export const ZONE_X = MAT_W / 2 - SLOT_MARGIN - SLOT_W / 2;
const slotY = (i) => -MAT_D / 2 + SLOT_MARGIN + SLOT_H / 2 + i * (SLOT_H + SLOT_GAP);

const GAP = 6;            // between neighbouring mats
const CENTER_MIN = 28;    // shared space in the middle, at least
const HAND_OFFSET = 9;    // opponents' hand fans sit this far past the near edge
const RIM = 20;           // table beyond the hand fans

// Mat-local slots for the piles. The right column is the library side.
export const ZONE_SLOTS = {
    library: { px: ZONE_X, py: slotY(0) },
    graveyard: { px: ZONE_X, py: slotY(1) },
    exile: { px: ZONE_X, py: slotY(2) },
    foretell: { px: ZONE_X, py: slotY(3) },
    commandZone: { px: -ZONE_X, py: slotY(0) },
    companions: { px: -ZONE_X, py: slotY(1) },
    sideboard: { px: -ZONE_X, py: slotY(2) },
    emblems: { px: -ZONE_X, py: slotY(3) },
};

export const ZONE_LABELS = {
    library: 'Library', graveyard: 'Graveyard', exile: 'Exile', foretell: 'Foretold',
    commandZone: 'Command', companions: 'Companions', sideboard: 'Sideboard', emblems: 'Emblems',
};

// Seats for n players, clockwise from above starting at players[0] — play
// passes to the left, so seat i+1 is on seat i's left.
export function tableLayout(n) {
    const count = Math.max(1, Math.min(8, n | 0));
    // Inner edges of the mats form a regular polygon; its apothem is the
    // distance from the centre to each mat's inner edge.
    const apothem = count <= 2
        ? CENTER_MIN
        : Math.max(CENTER_MIN, (MAT_W + GAP) / (2 * Math.tan(Math.PI / count)));
    const matDist = apothem + MAT_D / 2;
    const seats = [];
    for (let i = 0; i < count; i++) {
        const theta = count === 1 ? 0 : -i * (2 * Math.PI / count);
        seats.push({
            index: i,
            theta,
            cx: Math.sin(theta) * matDist,
            cz: Math.cos(theta) * matDist,
        });
    }
    const outer = apothem + MAT_D;
    let shape;
    if (count <= 2) {
        // A long table: mats at both ends, room on the sides.
        shape = { kind: 'rect', w: MAT_W + 2 * 26, d: 2 * (outer + HAND_OFFSET + RIM) };
    } else {
        const corner = Math.hypot(outer, MAT_W / 2);
        shape = { kind: 'round', r: Math.max(outer + HAND_OFFSET + RIM, corner + 10) };
    }
    return { count, apothem, matDist, seats, shape, handOffset: HAND_OFFSET };
}

export function matToWorld(seat, px, py) {
    const c = Math.cos(seat.theta), s = Math.sin(seat.theta);
    const lx = px, lz = -py;
    return { x: seat.cx + c * lx + s * lz, z: seat.cz - s * lx + c * lz };
}

export function worldToMat(seat, x, z) {
    const dx = x - seat.cx, dz = z - seat.cz;
    const c = Math.cos(seat.theta), s = Math.sin(seat.theta);
    const lx = c * dx - s * dz;
    const lz = s * dx + c * dz;
    return { px: lx, py: -lz };
}

// Is a mat-local point on the mat (with a little forgiveness at the edges)?
export function onMat(p, pad = 2) {
    return Math.abs(p.px) <= MAT_W / 2 + pad && Math.abs(p.py) <= MAT_D / 2 + pad;
}

// Inside the battlefield area (not the pile columns or off the mat)?
// Mirrors server/socket/tableLayout.js.
export function inBattlefield(px, py) {
    return Math.abs(px) <= BF_X + 3 && Math.abs(py) <= BF_Y + 2;
}

// Which seat's mat contains this world point (or null).
export function seatAt(layout, x, z, pad = 2) {
    for (const seat of layout.seats) {
        const p = worldToMat(seat, x, z);
        if (onMat(p, pad)) return { seat, ...p };
    }
    return null;
}

// Angular size of a 2d box once tapped.
export function cardExtent(tapped) {
    return tapped ? { w: CARD_H, h: CARD_W } : { w: CARD_W, h: CARD_H };
}
