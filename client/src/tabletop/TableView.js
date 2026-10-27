import * as THREE from 'three';
import Engine from './engine/Engine';
import CameraRig from './engine/CameraRig';
import TextureCache from './engine/textures';
import Environment from './engine/Environment';
import ShadowLayer from './engine/ShadowLayer';
import { cardBackTexture, matTexture } from './engine/textures';
import CardObject from './CardObject';
import PileObject from './PileObject';
import {
    CARD_W, CARD_H, MAT_W, MAT_D, ZONE_SLOTS, ZONE_LABELS, ZONE_X, SLOT_W, SLOT_H,
    tableLayout, matToWorld, worldToMat, seatAt, inBattlefield,
} from './layout';

// The magic table: turns gameState into a scene, and pointer input into
// socket events. Nothing in here touches React; Tabletop.js mounts it and
// gets told about hovers, menus and selection through callbacks.

const PILE_ZONES = ['library', 'graveyard', 'exile', 'commandZone', 'foretell', 'companions', 'sideboard', 'emblems'];
const ALWAYS_SHOWN = new Set(['library', 'graveyard', 'exile', 'commandZone']);
const BASE_Y = 0.2;
const LIFT_Y = 4.5;
const DRAG_PX = 6;
const LIVE_HZ = 40; // ms between presence packets
const INTERP_MS = 110; // remote presence plays back this far behind

const GOLD = '#d4af6f';
const ATTACK = '#e06060';

function cardYaw(theta, card) {
    return theta + (card.tapped ? -Math.PI / 2 : 0) + (card.rotated180 ? Math.PI : 0);
}

export default class TableView {
    constructor(container, { socket, callbacks = {}, touch = false }) {
        this.container = container;
        this.socket = socket;
        this.cb = callbacks;
        this.touch = touch;
        this.engine = new Engine(container, { maxDpr: touch ? 1.5 : 1.75 });
        this.rig = new CameraRig(this.engine.camera);
        this.textures = new TextureCache(this.engine);
        this.env = new Environment(this.engine);
        this.shadows = new ShadowLayer(this.engine);
        this.cardLayer = new THREE.Group();
        this.engine.scene.add(this.cardLayer);
        this.matLayer = new THREE.Group();
        this.engine.scene.add(this.matLayer);
        this.cursorLayer = new THREE.Group();
        this.engine.scene.add(this.cursorLayer);
        this.drawLayer = new THREE.Group();
        this.engine.scene.add(this.drawLayer);
        this.strokes = new Map();      // strokeId -> mesh (table drawings)
        this.erasedStrokes = new Set();
        this.pen = null;               // { mode: 'pen' | 'erase', color, size }

        this.cards = new Map();        // instanceId -> CardObject (battlefield + stack)
        this.piles = new Map();        // `${userId}:${zone}` -> PileObject
        this.handFans = new Map();     // userId -> CardObject[]
        this.mats = new Map();         // userId -> { mesh, key }
        this.ghosts = new Map();       // key -> CardObject (drag previews)
        this.remote = new Map();       // userId -> presence
        this.intents = new Map();      // instanceId -> my unconfirmed change (see intent())
        // Server states are numbered as they ARRIVE on the socket (acks and
        // states share that ordering); React hands them to setState later.
        this.netSeq = 0;
        this.appliedSeq = 0;
        this.seqOf = new WeakMap();    // state.players array -> arrival number
        this.selection = new Set();
        this.hover = null;
        this.layout = tableLayout(1);
        this.tableRadius = 150;
        this.state = null;
        this.me = null;
        this.mySeat = null;
        this.homed = false;
        this.selectMode = false;
        this.keys = new Set();

        this.raycaster = new THREE.Raycaster();
        this._ndc = new THREE.Vector2();
        this._plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
        this._v = new THREE.Vector3();

        this.engine.addTicker((dt, now) => this._tick(dt, now));
        this._bindInput();
        this._liveTimer = 0;
        this._onLive = (msg) => this._remoteLive(msg);
        socket.on('tableLive', this._onLive);
        this._onNetState = (st) => { this.netSeq++; if (st?.players) this.seqOf.set(st.players, this.netSeq); };
        socket.on('gameState', this._onNetState);
        this._onStroke = (st) => { if (st?.space === 'table') { this._addStroke(st); this.engine.invalidate(); } };
        this._onErased = ({ strokeIds } = {}) => { (strokeIds || []).forEach(id => this._removeStroke(id, true)); this.engine.invalidate(); };
        socket.on('newStroke', this._onStroke);
        socket.on('erasedStrokes', this._onErased);
    }

    // ─── state sync ────────────────────────────────────────────────────

    setState(state, { meId, isSpectator }) {
        // A state that ARRIVED after an intent's ack already contains that
        // change: from then on the server's word is final for it. A state
        // that arrived before the ack (but reaches us later, via React) must
        // not undo it.
        const seq = this.seqOf.get(state.players) ?? this.appliedSeq;
        this.appliedSeq = Math.max(this.appliedSeq, seq);
        const now = performance.now();
        for (const [id, it] of this.intents) {
            if ((it.acked && seq > it.ackSeq) || now > it.expires) this.intents.delete(id);
        }
        this._apply(state, { meId, isSpectator });
    }

    // Redraw from the last state with the current intents (after making one).
    resync() { if (this.state) this._apply(this.state, { meId: this.meId, isSpectator: this.isSpectator }); }

    // ─── optimistic intents ───────────────────────────────────────────
    // Something I did that the server hasn't confirmed yet. Until the first
    // state after its ack, the table shows the intent instead of the older
    // state, so nothing snaps back while the round trip is in flight.
    //   pos:   { x, z, yaw } — where the card now lies
    //   patch: { tapped, faceDown, flipped } — how it lies
    //   leave: 'hide' | { x, z, y, yaw } — it's going to the hand / a pile
    // Returns the socket ack to pass along with the emit.
    intent(ids, data, { ttl = 10000 } = {}) {
        const entry = { ...data, acked: false, ackSeq: 0, expires: performance.now() + ttl };
        for (const id of ids) this.intents.set(id, entry);
        return (res) => {
            if (res?.error) {
                for (const id of ids) if (this.intents.get(id) === entry) this.intents.delete(id);
                this.resync();
                return;
            }
            entry.acked = true;
            entry.ackSeq = this.netSeq;
        };
    }

    // intent() + show it right away.
    optimistic(ids, data, opts) {
        const ack = this.intent(ids, data, opts);
        this.resync();
        return ack;
    }

    // Send cards toward where they're going (their owner's pile, or out of
    // sight into a hand) until the server removes them.
    sendTo(ids, zone) {
        const byPile = {};
        for (const id of ids) {
            const c = this.cards.get(id);
            const pile = c && this.piles.get(`${c.ownerId}:${zone}`);
            byPile[id] = zone === 'hand' || !pile ? 'hide'
                : { x: pile.pose.x, z: pile.pose.z, y: 1 + (pile.height || 0), yaw: pile.pose.yaw };
        }
        const acks = ids.map(id => this.intent([id], { leave: byPile[id] }));
        this.resync();
        return (res) => acks.forEach(a => a(res));
    }

    _apply(state, { meId, isSpectator }) {
        this.state = state;
        this.meId = meId;
        this.isSpectator = !!isSpectator;
        const players = state.players || [];
        const layout = tableLayout(players.length || 1);
        const shapeChanged = !this._built || this.layout.count !== layout.count;
        this._built = true;
        this.layout = layout;
        this.seatOf = new Map(players.map((p, i) => [p.userId, layout.seats[i]]));
        this.playerById = new Map(players.map(p => [p.userId, p]));
        this.mySeat = this.seatOf.get(meId) || null;
        if (shapeChanged) {
            const radius = this.env.setTable(layout.shape);
            this.tableRadius = radius || this.tableRadius;
            this.rig.setLimits({ bound: this.tableRadius * 1.1, maxDist: this.tableRadius * 3.2 });
        }
        if (!this.homed || shapeChanged) { this.goHome(!this.homed); this.homed = true; }

        const backs = new Map(players.map(p => [p.userId, cardBackTexture(p.mat?.sleeve, () => this.engine.invalidate())]));
        this.backs = backs;
        const seen = new Set();

        players.forEach((p) => {
            const seat = this.seatOf.get(p.userId);
            this._syncMat(p, seat);
            this._syncPiles(p, seat, backs.get(p.userId));
            this._syncHandFan(p, seat, backs.get(p.userId));
            this._syncBattlefield(p, seat, backs.get(p.userId), seen);
        });
        this._syncStack(state.stack || [], seen);
        this._syncSharedPiles(state.piles || []);
        this._syncStrokes(state.drawings || []);

        for (const [id, obj] of this.cards) {
            if (!seen.has(id)) {
                obj.dispose();
                this.cards.delete(id);
                this.selection.delete(id);
            }
        }
        for (const [uid, m] of this.mats) {
            if (!this.playerById.has(uid)) { this.matLayer.remove(m.mesh); m.mesh.material.map?.dispose(); m.mesh.material.dispose(); this.mats.delete(uid); }
        }
        for (const [key, pile] of this.piles) {
            if (!pile.alive) { pile.dispose(); this.piles.delete(key); }
            pile.alive = false;
        }
        for (const [uid, fan] of this.handFans) {
            if (!this.playerById.has(uid)) { fan.forEach(c => c.dispose()); this.handFans.delete(uid); }
        }
        for (const c of this.cards.values()) c.material.uniforms.tableR.value = this.tableRadius;
        this._refreshGlows();
        this.cb.onSelection?.([...this.selection]);
        this.engine.invalidate();
    }

    _syncMat(p, seat) {
        const zones = Object.entries(ZONE_SLOTS)
            .filter(([z]) => ALWAYS_SHOWN.has(z) || (z !== 'commandZone' && ((p.zones?.[z + 'Count'] ?? p.zones?.[z]?.length) > 0)))
            .map(([z, s]) => ({ ...s, label: ZONE_LABELS[z] }));
        const mat = p.mat || {};
        const key = JSON.stringify([mat.preset, mat.image, p.username, zones.map(z => z.label), seat.theta, seat.cx, seat.cz]);
        let m = this.mats.get(p.userId);
        if (m && m.key === key) return;
        if (!m) {
            const geo = new THREE.PlaneGeometry(MAT_W, MAT_D);
            geo.rotateX(-Math.PI / 2);
            const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0, alphaTest: 0.5 }));
            mesh.renderOrder = 0;
            this.matLayer.add(mesh);
            m = { mesh };
            this.mats.set(p.userId, m);
        }
        m.key = key;
        const old = m.mesh.material.map;
        m.mesh.material.map = matTexture({
            preset: mat.preset, image: mat.image, name: p.username, zones,
            w: MAT_W, d: MAT_D, slot: { w: SLOT_W, h: SLOT_H }, divider: ZONE_X - SLOT_W / 2 - 1.4,
        }, () => this.engine.invalidate());
        m.mesh.material.needsUpdate = true;
        old?.dispose();
        m.mesh.position.set(seat.cx, 0.1, seat.cz);
        m.mesh.rotation.y = seat.theta;
    }

    _syncPiles(p, seat, backTex) {
        for (const zone of PILE_ZONES) {
            const key = `${p.userId}:${zone}`;
            const z = p.zones || {};
            let count, top;
            if (zone === 'library') {
                count = z.libraryCount || 0;
                top = count ? { instanceId: 'lib', hiddenFace: true, faceDown: true } : null;
            } else {
                const arr = Array.isArray(z[zone]) ? z[zone] : [];
                count = z[zone + 'Count'] ?? arr.length;
                const last = arr[arr.length - 1];
                if (last) top = last;
                else if (count) top = { instanceId: `${zone}-hidden`, hiddenFace: true, faceDown: true };
            }
            if (!ALWAYS_SHOWN.has(zone) && !count) {
                const old = this.piles.get(key);
                if (old) { old.dispose(); this.piles.delete(key); }
                continue;
            }
            let pile = this.piles.get(key);
            if (!pile) { pile = new PileObject(this, key); this.piles.set(key, pile); }
            pile.alive = true;
            pile.ownerId = p.userId;
            pile.zone = zone;
            pile.cardsData = zone === 'library' ? null : z[zone];
            const s = ZONE_SLOTS[zone];
            const w = matToWorld(seat, s.px, s.py);
            const t = top ? { ...top, tapped: false } : null;
            pile.set({ top: t, count, x: w.x, z: w.z, yaw: seat.theta, backTex, owner: p.userId });
            if (pile.top) { pile.top.pileZone = zone; pile.top.pileOwner = p.userId; }
        }
    }

    _syncHandFan(p, seat, backTex) {
        if (p.userId === this.meId && !this.isSpectator) {
            const old = this.handFans.get(p.userId);
            if (old) { old.forEach(c => c.dispose()); this.handFans.delete(p.userId); }
            return;
        }
        const n = Math.min(p.zones?.handCount || 0, 30);
        let fan = this.handFans.get(p.userId) || [];
        while (fan.length > n) fan.pop().dispose();
        while (fan.length < n) {
            const c = new CardObject(this, `hand:${p.userId}:${fan.length}`);
            c.handOwner = p.userId;
            fan.push(c);
        }
        const spread = Math.min(3.2, 38 / Math.max(1, n));
        // Held like a real hand: an arc pivoting at the player's wrists, so
        // the middle card is furthest out and the outer ones dip back toward
        // them, each tilted outward (to the player's right on the right).
        const tilt = Math.min(0.09, 0.9 / Math.max(1, n));
        fan.forEach((c, i) => {
            const k = i - (n - 1) / 2;
            const w = matToWorld(seat, k * spread, -MAT_D / 2 - this.layout.handOffset - k * k * tilt * 1.6);
            c.setData({ instanceId: c.id, hiddenFace: true, faceDown: true }, { backTex, owner: p.userId });
            c.setGoal({ x: w.x, z: w.z, y: BASE_Y + 0.4 + i * 0.03, yaw: seat.theta - k * tilt, flip: Math.PI, scale: 0.92 });
        });
        this.handFans.set(p.userId, fan);
    }

    _syncBattlefield(p, seat, backTex, seen) {
        const bf = [...(p.zones?.battlefield || [])].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
        const byId = new Map(bf.map(c => [c.instanceId, c]));
        const placed = [];
        const now = performance.now();
        for (let card of bf) {
            const id = card.instanceId;
            seen.add(id);
            let obj = this.cards.get(id);
            const fresh = !obj;
            if (!obj) { obj = new CardObject(this, id); this.cards.set(id, obj); }
            obj.zone = 'battlefield';
            obj.ownerId = p.userId;
            const intent = this.intents.get(id);
            if (intent?.patch) card = { ...card, ...intent.patch };
            obj.setData(card, { backTex, owner: p.userId });
            if (intent?.leave) {
                // On its way to a hand or pile: don't pull it back to the mat.
                if (intent.leave === 'hide') obj.pivot.visible = false;
                else obj.setGoal(intent.leave);
                obj.leaving = true;
                continue;
            }
            if (obj.leaving) { obj.leaving = false; obj.pivot.visible = true; }

            let px = card.px ?? 0, py = card.py ?? 0;
            // Attachments tuck under their host, peeking out above it.
            const host = card.attachedTo ? byId.get(card.attachedTo) : null;
            if (host && host.px != null) { px = host.px; py = host.py + 1.5; }
            if (card.attackingPlayerId) py += 3;
            const w = matToWorld(seat, px, py);
            let yaw = cardYaw(seat.theta, card);
            // Height: rest on whatever this card overlaps that's below it.
            let y = BASE_Y;
            for (const q of placed) {
                if (Math.abs(q.wx - w.x) < CARD_H * 0.95 && Math.abs(q.wz - w.z) < CARD_H * 0.95) {
                    const dx = q.wx - w.x, dz = q.wz - w.z;
                    if (dx * dx + dz * dz < 60) y = Math.max(y, q.y + 0.05);
                }
            }
            if (host) {
                const h = placed.find(q => q.id === host.instanceId);
                if (h) y = Math.max(BASE_Y, h.y - 0.04);
            }
            placed.push({ id, wx: w.x, wz: w.z, y });
            const goal = { x: w.x, z: w.z, y, yaw, flip: card.faceDown ? Math.PI : 0, scale: 1 };
            if (intent?.pos) { goal.x = intent.pos.x; goal.z = intent.pos.z; if (intent.pos.yaw != null) goal.yaw = intent.pos.yaw; }
            // Someone else just dropped this card: until the server shows it
            // somewhere new, keep it where their hand let go.
            const rh = obj.remoteRelease;
            if (rh) {
                if (now < rh.until && card.px === rh.px && card.py === rh.py && p.userId === rh.owner) { obj.restGoal = goal; continue; }
                obj.remoteRelease = null;
            }
            if (obj.dragging || obj.remoteHeld) {
                obj.restGoal = goal;
            } else {
                const ps = this._pendingSpawn;
                if (fresh && ps && ps.id === id) {
                    // The card we just dropped from hand: start where the
                    // drag preview is and retire the preview.
                    obj.setGoal({ ...ps.ghost.cur, flip: goal.flip });
                    ps.ghost.dispose();
                    this._pendingSpawn = null;
                } else if (fresh) {
                    // Someone just played this from their hand: grow it out
                    // of the card back they were carrying.
                    const g = this._takeGhostFor(p.userId, goal.x, goal.z);
                    if (g) { obj.setGoal({ ...g.cur, flip: goal.flip }); g.dispose(); }
                }
                obj.setGoal(goal);
            }
            obj.restGoal = goal;
            obj.attacking = !!card.attackingPlayerId;
        }
    }

    _syncStack(stack, seen) {
        // The stack lives in the middle of the table, fanned toward you.
        const n = stack.length;
        const theta = this.mySeat?.theta || 0;
        stack.forEach((entry, i) => {
            const id = `stack:${entry.id}`;
            seen.add(id);
            let obj = this.cards.get(id);
            if (!obj) {
                obj = new CardObject(this, id);
                this.cards.set(id, obj);
                obj.setGoal({ x: 0, z: 0, y: 30, yaw: theta, flip: 0, scale: 1.25 });
            }
            obj.zone = 'stack';
            obj.ownerId = entry.casterId;
            obj.setData({ instanceId: id, name: entry.name, imageUri: entry.imageUri, oracleText: entry.oracleText, manaCost: entry.manaCost }, { backTex: this.backs?.get(entry.casterId) || cardBackTexture(null), owner: entry.casterId });
            const k = i - (n - 1) / 2;
            const off = { x: Math.cos(theta) * k * 4, z: -Math.sin(theta) * k * 4 };
            obj.setGoal({ x: off.x, z: off.z + 0, y: 1 + i * 0.5, yaw: theta, flip: 0, scale: 1.25 });
            obj.stackEntry = entry;
        });
    }

    // Shared piles sit on a ring in the middle of the table, the same spot
    // for everyone.
    _syncSharedPiles(piles) {
        const n = piles.length;
        const ring = Math.max(15, this.layout.apothem * 0.55);
        piles.forEach((pile, i) => {
            const key = `shared:${pile.id}`;
            let obj = this.piles.get(key);
            if (!obj) { obj = new PileObject(this, key); this.piles.set(key, obj); }
            obj.alive = true;
            obj.ownerId = pile.createdBy;
            obj.zone = `pile:${pile.id}`;
            obj.shared = pile;
            obj.cardsData = pile.cards || [];
            // Where its creator put it, or a spot on the ring in the middle.
            const a = Math.PI / 4 + i * (2 * Math.PI / Math.max(4, n));
            const placed = typeof pile.x === 'number' && typeof pile.z === 'number';
            let x = placed ? pile.x : Math.sin(a) * ring, z = placed ? pile.z : Math.cos(a) * ring;
            if (this.pileDrag?.pile === obj) ({ x, z } = this.pileDrag.at);
            const cards = pile.cards || [];
            const last = cards[cards.length - 1];
            const top = last ? { ...last, tapped: false } : null;
            obj.set({
                top, count: pile.count ?? cards.length, x, z, yaw: this.mySeat?.theta || 0,
                backTex: this.backs?.get(pile.createdBy) || cardBackTexture(null), owner: pile.createdBy,
                title: `${pile.name}${pile.private ? ' · private' : ''}`, outline: true,
            });
        });
    }

    // ─── table drawings ───────────────────────────────────────────────

    // The server's list wins. A stroke I just drew is kept until the server
    // acknowledges it (an update sent before it arrived won't list it);
    // after that, if the server drops it (cleared, erased), it goes.
    _syncStrokes(drawings) {
        const want = new Set();
        for (const st of drawings) {
            if (st.space !== 'table' || this.erasedStrokes.has(st.strokeId)) continue;
            want.add(st.strokeId);
            const have = this.strokes.get(st.strokeId);
            if (have) have.userData.localUntil = 0;
            else this._addStroke(st);
        }
        const now = performance.now();
        for (const [id, mesh] of this.strokes) {
            if (!want.has(id) && !(mesh.userData.localUntil > now)) this._removeStroke(id);
        }
        this.engine.invalidate();
    }

    // Clear Mine / Clear All: gone from the screen now, not on the next update.
    clearStrokes(mine) {
        for (const [id, mesh] of [...this.strokes]) {
            if (!mine || mesh.userData.stroke?.playerId === this.meId || mesh.userData.localUntil) this._removeStroke(id);
        }
        this.engine.invalidate();
    }

    _addStroke(st, { local = false } = {}) {
        if (this.strokes.has(st.strokeId)) this._removeStroke(st.strokeId);
        const mesh = ribbon(st.points, st.size || 0.5, st.color || '#d4af6f');
        if (!mesh) return;
        mesh.userData = { stroke: local ? { ...st, playerId: this.meId } : st, localUntil: local ? performance.now() + 8000 : 0 };
        this.drawLayer.add(mesh);
        this.strokes.set(st.strokeId, mesh);

    }

    _removeStroke(id, remember = false) {
        const m = this.strokes.get(id);
        if (remember) this.erasedStrokes.add(id);
        if (!m) return;
        this.drawLayer.remove(m);
        m.geometry.dispose();
        m.material.dispose();
        this.strokes.delete(id);
    }

    // pen: null, or { mode: 'pen' | 'erase', color, size } with size in cm.
    setPen(pen) {
        this.pen = pen;
        this.engine.renderer.domElement.style.cursor = pen ? 'none' : '';
        if (!pen && this.brushRing) this.brushRing.visible = false;
        this.engine.invalidate();
    }

    // The brush outline under the pointer while drawing: its real size on
    // the felt, in the pen colour (white for the eraser).
    _brushAt(clientX, clientY) {
        if (!this.pen) return;
        if (!this.brushRing) {
            this.brushRing = new THREE.Mesh(
                new THREE.CircleGeometry(1, 40).rotateX(-Math.PI / 2),
                new THREE.MeshBasicMaterial({ color: '#fff', transparent: true, opacity: 0.9, depthTest: false, toneMapped: false }),
            );
            this.brushRing.renderOrder = 9;
            this.engine.scene.add(this.brushRing);
        }
        const pt = this.tablePoint(clientX, clientY, 0.14);
        if (!pt) { this.brushRing.visible = false; return; }
        const r = this.pen.mode === 'erase' ? this._eraseRadius() : Math.max(0.15, this.pen.size / 2);
        this.brushRing.visible = true;
        this.brushRing.position.set(pt.x, 0.16, pt.z);
        this.brushRing.scale.setScalar(r);
        this.brushRing.material.color.set(this.pen.mode === 'erase' ? '#ffffff' : this.pen.color);
        this.brushRing.material.opacity = this.pen.mode === 'erase' ? 0.55 : 0.95;
        this.engine.invalidate();
    }

    _eraseRadius() { return Math.max(1.2, (this.pen?.size || 0.5) * 1.6); }

    _drawStart(e) {
        const pt = this.tablePoint(e.clientX, e.clientY, 0.14);
        if (!pt) return;
        if (this.pen.mode === 'erase') {
            this.gesture = { kind: 'erase', ids: new Set() };
            this._eraseAt(pt);
            return;
        }
        this.gesture = { kind: 'draw', points: [pt], preview: null };
    }

    _drawMove(e) {
        const g = this.gesture;
        const pt = this.tablePoint(e.clientX, e.clientY, 0.14);
        if (!pt) return;
        if (g.kind === 'erase') { this._eraseAt(pt); return; }
        const last = g.points[g.points.length - 1];
        if (Math.hypot(pt.x - last.x, pt.z - last.z) < 0.35 || g.points.length > 1900) return;
        g.points.push(pt);
        if (g.preview) { this.drawLayer.remove(g.preview); g.preview.geometry.dispose(); g.preview.material.dispose(); }
        g.preview = ribbon(g.points, this.pen.size, this.pen.color);
        if (g.preview) this.drawLayer.add(g.preview);
        this.engine.invalidate();
    }

    _eraseAt(pt) {
        const g = this.gesture;
        for (const [id, mesh] of this.strokes) {
            const pts = mesh.userData.stroke?.points || [];
            if (pts.some(p => Math.hypot(p.x - pt.x, p.z - pt.z) < this._eraseRadius())) {
                g.ids.add(id);
                this._removeStroke(id, true);
            }
        }
        this.engine.invalidate();
    }

    _drawEnd() {
        const g = this.gesture;
        this.gesture = null;
        if (g.kind === 'erase') {
            if (g.ids.size) this.socket.emit('eraseStrokes', { strokeIds: [...g.ids] });
            return;
        }
        if (g.preview) { this.drawLayer.remove(g.preview); g.preview.geometry.dispose(); g.preview.material.dispose(); }
        // A click without a drag leaves a dot.
        if (g.points.length === 1) g.points.push({ x: g.points[0].x + 0.2, z: g.points[0].z });
        const stroke = {
            strokeId: (window.crypto?.randomUUID?.() || `s${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`),
            points: g.points, color: this.pen.color, size: this.pen.size, space: 'table',
        };
        this._addStroke(stroke, { local: true });
        // Once the server has it, every later update includes it, so the
        // grace period can end (updates on this socket arrive in order).
        this.socket.emit('drawStroke', stroke, () => {
            const m = this.strokes.get(stroke.strokeId);
            if (m) m.userData.localUntil = 0;
        });
        this.engine.invalidate();
    }

    // ─── camera presets ───────────────────────────────────────────────

    seatView(seat, { close = false } = {}) {
        const portrait = this.engine.size.h > this.engine.size.w;
        if (portrait) {
            // Phones: look nearly straight down so the wide mat fills the
            // narrow screen instead of leaving a band of empty felt above it.
            const t = matToWorld(seat, 0, -6);
            const aspect = Math.max(0.3, this.engine.size.w / this.engine.size.h);
            const halfFov = (this.engine.camera.fov * Math.PI) / 360;
            const fit = (MAT_W * 1.04) / (2 * Math.tan(halfFov) * aspect);
            return { tx: t.x, tz: t.z, yaw: seat.theta, pitch: 1.32, dist: Math.max(95, fit) };
        }
        // Aim a little toward the near edge so the land row clears the hand dock.
        const t = matToWorld(seat, 0, close ? -3 : -5);
        return { tx: t.x, tz: t.z, yaw: seat.theta, pitch: close ? 1.05 : 0.97, dist: close ? 106 : 110 };
    }

    goHome(instant = false) {
        if (this.mySeat && !this.isSpectator) this.rig.flyTo(this.seatView(this.mySeat), { instant });
        else this.goOverview(instant);
        this.engine.invalidate();
    }

    goOverview(instant = false) {
        const portrait = this.engine.size.h > this.engine.size.w;
        // Nudge the centre toward my seat so my own mat clears the hand dock.
        const th = this.mySeat?.theta || 0;
        const k = this.mySeat ? this.tableRadius * 0.1 : 0;
        this.rig.flyTo({ tx: Math.sin(th) * k, tz: Math.cos(th) * k, yaw: th, pitch: 1.3, dist: this.tableRadius * (portrait ? 3.6 : 2.4) }, { instant });
    }

    goSeat(index) {
        const seat = this.layout.seats[index];
        if (!seat) return;
        if (seat === this.mySeat) return this.goHome();
        this.rig.flyTo(this.seatView(seat, { close: true }));
    }

    goPlayer(userId) {
        const seat = this.seatOf?.get(userId);
        if (seat) this.goSeat(seat.index);
    }

    // ─── frame ─────────────────────────────────────────────────────────

    _tick(dt, now) {
        let busy = this.rig.update(dt);
        // Keyboard panning.
        const k = this.keys;
        const f = (k.has('w') || k.has('arrowup') ? 1 : 0) - (k.has('s') || k.has('arrowdown') ? 1 : 0);
        const s = (k.has('d') || k.has('arrowright') ? 1 : 0) - (k.has('a') || k.has('arrowleft') ? 1 : 0);
        if (f || s) { this.rig.nudge(f, s, dt); busy = true; }
        const turn = (k.has('e') ? 1 : 0) - (k.has('q') ? 1 : 0);
        if (turn) { this.rig.orbit(turn * 1.6 * dt, 0); busy = true; }
        if (this.drag) busy = this._dragFrame() || busy;
        for (const c of this.cards.values()) if (c.update(dt)) busy = true;
        for (const p of this.piles.values()) if (p.update(dt)) busy = true;
        for (const fan of this.handFans.values()) for (const c of fan) if (c.update(dt)) busy = true;
        for (const g of this.ghosts.values()) if (g.update(dt)) busy = true;
        if (this._pendingSpawn && !this._pendingSpawn.ghost.disposed && this._pendingSpawn.ghost.update(dt)) busy = true;
        if (this._tickRemote(dt, now)) busy = true;
        this.shadows.flush();
        if (busy || this.rig.flySpeed) this._camMoved = now;
        if (this._camMoved && now - (this._lastTier || 0) > 350) { this._lastTier = now; this._updateTiers(); }
        if (busy) this.cb.onFrame?.();
        return busy;
    }

    // Upgrade cards that are big on screen to the sharper art tier.
    _updateTiers() {
        const cam = this.engine.camera;
        const focal = this.engine.size.h / (2 * Math.tan((cam.fov * Math.PI) / 360));
        const list = [];
        const push = (c) => { if (c && c._frontKey && c._frontKey !== 'back') list.push(c); };
        for (const c of this.cards.values()) push(c);
        for (const p of this.piles.values()) push(p.top);
        for (const c of list) {
            const d = cam.position.distanceTo(c.pivot.position);
            c._px = (CARD_H * c.cur.scale * focal) / Math.max(1, d);
        }
        list.sort((a, b) => b._px - a._px);
        const cap = this.touch ? 40 : 90;
        list.forEach((c, i) => c.setTier(i < cap && c._px > 105 ? 1 : 0));
    }

    // ─── picking ───────────────────────────────────────────────────────

    _ray(clientX, clientY) {
        this.engine.ndc(clientX, clientY, this._ndc);
        this.raycaster.setFromCamera(this._ndc, this.engine.camera);
        return this.raycaster.ray;
    }

    tablePoint(clientX, clientY, y = 0) {
        const ray = this._ray(clientX, clientY);
        this._plane.constant = -y;
        const hit = ray.intersectPlane(this._plane, this._v);
        return hit ? { x: hit.x, z: hit.z } : null;
    }

    // What's under the pointer: a card, a pile, a hand fan, a mat, or felt.
    pick(clientX, clientY, { skip } = {}) {
        const ray = this._ray(clientX, clientY);
        let best = null, bestY = -Infinity, bestT = Infinity;
        const consider = (obj, info) => {
            if (skip && skip.has(obj)) return;
            const t = obj.hit(ray);
            if (t == null) return;
            const y = obj.pivot ? obj.pivot.position.y : 0.2;
            if (y > bestY + 0.01 || (Math.abs(y - bestY) <= 0.01 && t < bestT)) { best = info; bestY = y; bestT = t; }
        };
        for (const c of this.cards.values()) {
            if (c.dragging) continue;
            consider(c, { kind: 'card', obj: c, id: c.id, zone: c.zone, ownerId: c.ownerId, card: c.data });
        }
        for (const p of this.piles.values()) {
            const t = p.hit(ray);
            if (t == null) continue;
            const y = 0.2 + (p.height || 0);
            if (y >= bestY - 0.01) {
                best = { kind: 'pile', pile: p, ownerId: p.ownerId, zone: p.zone, count: p.count, card: p.top?.data };
                bestY = y; bestT = t;
            }
        }
        if (best) return best;
        for (const [uid, fan] of this.handFans) {
            for (const c of fan) if (c.hit(ray) != null) return { kind: 'handFan', ownerId: uid };
        }
        const pt = this.tablePoint(clientX, clientY);
        if (!pt) return { kind: 'void' };
        const onSeat = seatAt(this.layout, pt.x, pt.z, 3);
        if (onSeat) {
            const p = this.state.players[onSeat.seat.index];
            return { kind: 'mat', ownerId: p?.userId, px: onSeat.px, py: onSeat.py, x: pt.x, z: pt.z };
        }
        const r = Math.hypot(pt.x, pt.z);
        return { kind: r <= this.tableRadius + 9 ? 'felt' : 'void', x: pt.x, z: pt.z };
    }

    // ─── selection & glow ──────────────────────────────────────────────

    setSelection(ids) {
        this.selection = new Set(ids);
        this._refreshGlows();
        this.cb.onSelection?.([...this.selection]);
        this.engine.invalidate();
    }

    clearSelection() { if (this.selection.size) this.setSelection([]); }

    _refreshGlows() {
        for (const c of this.cards.values()) {
            const sel = this.selection.has(c.id);
            const hov = this.hover?.obj === c;
            const remote = c.remoteHeld;
            if (remote) c.setGlow(remote.color, 0.9);
            else if (sel) c.setGlow(GOLD, 1);
            else if (c.attacking) c.setGlow(ATTACK, 0.8);
            else if (hov) c.setGlow('#ffffff', 0.45);
            else c.setGlow('#ffffff', 0);
        }
        for (const p of this.piles.values()) {
            if (!p.top) continue;
            const hov = this.hover?.pile === p || this.dropTarget?.pile === p;
            p.top.setGlow(this.dropTarget?.pile === p ? GOLD : '#ffffff', hov ? (this.dropTarget?.pile === p ? 1 : 0.4) : 0);
        }
        this.engine.invalidate();
    }

    // The cards a hotkey or action applies to: the selection if the hovered
    // card is part of it (or nothing is hovered), else the hovered card.
    targets() {
        const h = this.hover;
        if (h?.kind === 'card' && h.zone === 'battlefield') {
            if (this.selection.has(h.id)) return [...this.selection];
            return [h.id];
        }
        return [...this.selection];
    }

    cardData(id) { return this.cards.get(id)?.data || null; }

    // ─── input ─────────────────────────────────────────────────────────

    _bindInput() {
        const el = this.engine.renderer.domElement;
        el.style.touchAction = 'none';
        this.pointers = new Map();
        this._onDown = (e) => this._pointerDown(e);
        this._onMove = (e) => this._pointerMove(e);
        this._onUp = (e) => this._pointerUp(e);
        this._onWheel = (e) => this._wheel(e);
        this._onCtx = (e) => e.preventDefault();
        this._onDbl = (e) => this._dblClick(e);
        this._onLeave = () => {
            if (!this.drag) this._setHover(null);
            if (this.brushRing) { this.brushRing.visible = false; this.engine.invalidate(); }
        };
        el.addEventListener('pointerdown', this._onDown);
        window.addEventListener('pointermove', this._onMove);
        window.addEventListener('pointerup', this._onUp);
        window.addEventListener('pointercancel', this._onUp);
        el.addEventListener('wheel', this._onWheel, { passive: false });
        el.addEventListener('contextmenu', this._onCtx);
        el.addEventListener('dblclick', this._onDbl);
        el.addEventListener('pointerleave', this._onLeave);
    }

    _pointerDown(e) {
        const el = this.engine.renderer.domElement;
        el.setPointerCapture?.(e.pointerId);
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, type: e.pointerType, button: e.button });
        this.cb.onInteract?.();
        if (e.pointerType === 'touch') return this._touchDown(e);
        const hit = this.pick(e.clientX, e.clientY);
        if (e.button === 2) { this.gesture = { kind: 'rmb', hit, sx: e.clientX, sy: e.clientY, moved: false }; return; }
        // Middle button: drag a selection box (from anywhere, even over cards).
        if (e.button === 1) {
            e.preventDefault();
            this.gesture = { kind: 'boxPress', sx: e.clientX, sy: e.clientY, additive: e.shiftKey || e.ctrlKey || e.metaKey, hit };
            return;
        }
        if (e.button !== 0) return;
        if (this.pen) { this._drawStart(e); return; }
        this._primaryDown(e, hit, { additive: e.shiftKey || e.ctrlKey || e.metaKey });
    }

    _primaryDown(e, hit, { additive }) {
        // Picking a target ("attach to…", "attack whom?") eats the click.
        if (this.cb.interceptClick?.(hit)) { this.gesture = null; return; }
        if (hit.kind === 'card' && hit.zone === 'battlefield' && !this.isSpectator) {
            this.gesture = { kind: 'cardPress', hit, sx: e.clientX, sy: e.clientY, additive, wasSelected: this.selection.has(hit.id) };
            if (!additive && !this.selection.has(hit.id)) this.setSelection([hit.id]);
            else if (additive && !this.selection.has(hit.id)) this.setSelection([...this.selection, hit.id]);
        } else if (hit.kind === 'card' && hit.zone === 'stack') {
            this.gesture = { kind: 'stackPress', hit, sx: e.clientX, sy: e.clientY };
        } else if (hit.kind === 'pile' && !this.isSpectator) {
            const shared = typeof hit.zone === 'string' && hit.zone.startsWith('pile:');
            this.gesture = { kind: shared && e.shiftKey ? 'pileMovePress' : 'pilePress', hit, sx: e.clientX, sy: e.clientY };
        } else {
            // Empty felt: drag moves the camera. Box select is the middle
            // button, Shift+drag, or the touch "Box select" toggle.
            const box = this.touch ? this.selectMode : e.shiftKey;
            this.gesture = { kind: box ? 'boxPress' : 'panPress', sx: e.clientX, sy: e.clientY, additive, hit };
        }
    }

    _pointerMove(e) {
        const p = this.pointers.get(e.pointerId);
        const prev = p ? { x: p.x, y: p.y } : null;
        if (p) { p.x = e.clientX; p.y = e.clientY; }
        this.lastPointer = { x: e.clientX, y: e.clientY, type: e.pointerType };
        if (this.drag && this.gesture?.kind !== 'touch2') {
            this.drag.pointer = { x: e.clientX, y: e.clientY };
            this._sendLive(e.clientX, e.clientY);
            this.engine.invalidate();
            return;
        }
        if (e.pointerType === 'touch') return this._touchMove(e, prev);
        const g = this.gesture;
        if (this.pen) this._brushAt(e.clientX, e.clientY);
        if (!g) {
            if (this.pen) { this._sendLive(e.clientX, e.clientY); return; }
            if (e.target === this.engine.renderer.domElement) this._queueHover(e.clientX, e.clientY);
            this._sendLive(e.clientX, e.clientY);
            return;
        }
        const dx = prev ? e.clientX - prev.x : 0, dy = prev ? e.clientY - prev.y : 0;
        const far = Math.hypot(e.clientX - (g.sx ?? e.clientX), e.clientY - (g.sy ?? e.clientY)) > DRAG_PX;
        if (g.kind === 'draw' || g.kind === 'erase') { this._drawMove(e); return; }
        if (g.kind === 'rmb') {
            if (far) g.moved = true;
            if (g.moved) { this.rig.orbit(-dx * 0.0055, dy * 0.004); this.engine.invalidate(); }
        } else if (g.kind === 'pan') {
            this.rig.pan(dx, dy, this.engine.size.h); this.engine.invalidate();
        } else if (g.kind === 'cardPress' && far) {
            this._startCardDrag(g.hit, e);
        } else if (g.kind === 'pilePress' && far) {
            this._startPileDrag(g.hit, e);
        } else if (g.kind === 'pileMovePress' && far) {
            this.gesture = { ...g, kind: 'pileMove' };
            this.pileDrag = { pile: g.hit.pile, at: { x: g.hit.pile.pose.x, z: g.hit.pile.pose.z } };
        } else if (g.kind === 'pileMove') {
            const pt = this.tablePoint(e.clientX, e.clientY);
            if (pt) { this.pileDrag.at = pt; this.pileDrag.pile.moveTo(pt.x, pt.z, 2); }
        } else if (g.kind === 'boxPress' && far) {
            this.gesture = { ...g, kind: 'box' };
            this.cb.onBox?.({ x0: g.sx, y0: g.sy, x1: e.clientX, y1: e.clientY });
        } else if (g.kind === 'box') {
            this.cb.onBox?.({ x0: g.sx, y0: g.sy, x1: e.clientX, y1: e.clientY });
        } else if (g.kind === 'panPress' && far) {
            this.gesture = { kind: 'pan' };
        }
        if (this.drag) this.drag.pointer = { x: e.clientX, y: e.clientY };
        this._sendLive(e.clientX, e.clientY);
    }

    _pointerUp(e) {
        this.pointers.delete(e.pointerId);
        if (e.pointerType === 'touch') return this._touchUp(e);
        const g = this.gesture;
        this.gesture = null;
        if (this.drag) { this._endDrag(e); return; }
        if (!g) return;
        if (g.kind === 'draw' || g.kind === 'erase') { this.gesture = g; this._drawEnd(); return; }
        if (g.kind === 'pileMove') {
            const { pile, at } = this.pileDrag;
            pile.moveTo(at.x, at.z, 0);
            this.socket.emit('placePile', { pileId: pile.zone.slice(5), x: at.x, z: at.z }, () => { this.pileDrag = null; });
            return;
        }
        if (g.kind === 'pileMovePress') { this.cb.onPileClick?.(g.hit, e.clientX, e.clientY); return; }
        if (g.kind === 'rmb' && !g.moved) {
            const hit = this.pick(e.clientX, e.clientY);
            if (hit.kind === 'card' && hit.zone === 'battlefield' && !this.selection.has(hit.id)) this.setSelection([hit.id]);
            this.cb.onMenu?.(hit, e.clientX, e.clientY);
        } else if (g.kind === 'cardPress') {
            if (g.additive && g.wasSelected) {
                const next = new Set(this.selection); next.delete(g.hit.id); this.setSelection([...next]);
            } else if (!g.additive) this.setSelection([g.hit.id]);
        } else if (g.kind === 'pilePress') {
            this.cb.onPileClick?.(g.hit, e.clientX, e.clientY);
        } else if (g.kind === 'stackPress') {
            this.cb.onOpenCard?.(g.hit.card);
        } else if (g.kind === 'box') {
            this._finishBox(g, e.clientX, e.clientY);
            this.cb.onBox?.(null);
        } else if (g.kind === 'boxPress' || g.kind === 'panPress') {
            if (!g.additive) this.clearSelection();
        }
    }

    _finishBox(g, x1, y1) {
        const r = this.engine.renderer.domElement.getBoundingClientRect();
        const lx = Math.min(g.sx, x1) - r.left, hx = Math.max(g.sx, x1) - r.left;
        const ly = Math.min(g.sy, y1) - r.top, hy = Math.max(g.sy, y1) - r.top;
        const picked = g.additive ? new Set(this.selection) : new Set();
        const pt = {};
        for (const c of this.cards.values()) {
            if (c.zone !== 'battlefield') continue;
            this.engine.project(c.pivot.position, pt);
            if (pt.visible && pt.x >= lx && pt.x <= hx && pt.y >= ly && pt.y <= hy) picked.add(c.id);
        }
        this.setSelection([...picked]);
    }

    _wheel(e) {
        e.preventDefault();
        const pt = this.tablePoint(e.clientX, e.clientY);
        const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        this.rig.zoomAt(Math.exp(delta * 0.0012), pt);
        this.engine.invalidate();
    }

    _dblClick(e) {
        if (this.isSpectator) return;
        const hit = this.pick(e.clientX, e.clientY);
        if (hit.kind === 'card' && hit.zone === 'battlefield') {
            this.cb.onAction?.('tap', [hit.id]);
        } else if (hit.kind === 'pile' && hit.zone === 'library' && hit.ownerId === this.meId) {
            this.socket.emit('drawCards', { count: 1 });
        } else if (hit.kind === 'mat' || hit.kind === 'felt') {
            this.goHome();
        }
    }

    // ─── touch ─────────────────────────────────────────────────────────

    _touchDown(e) {
        const n = this.pointers.size;
        clearTimeout(this._longPress);
        if (n >= 2) {
            // Second finger: whatever one-finger thing was starting becomes a
            // camera gesture.
            if (this.drag) this._cancelDrag();
            if (this.gesture?.preview) { this.drawLayer.remove(this.gesture.preview); this.gesture.preview = null; }
            this.gesture = { kind: 'touch2', ...this._twoFinger() };
            return;
        }
        if (this.pen) { this._drawStart(e); return; }
        const hit = this.pick(e.clientX, e.clientY);
        this._primaryDown(e, hit, { additive: hit.kind === 'card' });
        const g = this.gesture;
        this._longPress = setTimeout(() => {
            if (this.gesture !== g || this.drag) return;
            this.gesture = null;
            if (navigator.vibrate) navigator.vibrate(12);
            this.cb.onMenu?.(hit, e.clientX, e.clientY, { touch: true });
        }, 480);
    }

    _twoFinger() {
        const [a, b] = [...this.pointers.values()];
        return {
            dist: Math.hypot(a.x - b.x, a.y - b.y),
            angle: Math.atan2(b.y - a.y, b.x - a.x),
            mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        };
    }

    _touchMove(e, prev) {
        const g = this.gesture;
        if (!g) return;
        if (g.kind === 'draw' || g.kind === 'erase') { this._drawMove(e); return; }
        if (g.kind === 'touch2' && this.pointers.size >= 2) {
            const now = this._twoFinger();
            const pt = this.tablePoint(now.mid.x, now.mid.y);
            this.rig.zoomAt(g.dist / Math.max(1, now.dist), pt);
            let da = now.angle - g.angle;
            da = Math.atan2(Math.sin(da), Math.cos(da));
            this.rig.orbit(da, 0);
            const dy = now.mid.y - g.mid.y;
            const dx = now.mid.x - g.mid.x;
            // Both fingers sliding together: up/down tilts, sideways pans.
            this.rig.orbit(0, dy * 0.004);
            this.rig.pan(dx, 0, this.engine.size.h);
            Object.assign(g, now);
            this.engine.invalidate();
            return;
        }
        const far = Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > DRAG_PX * 1.6;
        if (far) clearTimeout(this._longPress);
        if (this.drag) { this.drag.pointer = { x: e.clientX, y: e.clientY }; this._sendLive(e.clientX, e.clientY); return; }
        if (g.kind === 'pan' && prev) { this.rig.pan(e.clientX - prev.x, e.clientY - prev.y, this.engine.size.h); this.engine.invalidate(); return; }
        if (!far) return;
        if (g.kind === 'cardPress') this._startCardDrag(g.hit, e);
        else if (g.kind === 'pilePress') this._startPileDrag(g.hit, e);
        else if (g.kind === 'panPress') this.gesture = { kind: 'pan' };
        else if (g.kind === 'boxPress') this.gesture = { ...g, kind: 'box' };
        else if (g.kind === 'box') this.cb.onBox?.({ x0: g.sx, y0: g.sy, x1: e.clientX, y1: e.clientY });
    }

    _touchUp(e) {
        clearTimeout(this._longPress);
        const g = this.gesture;
        if (g?.kind === 'touch2') {
            if (this.pointers.size < 2) this.gesture = this.pointers.size === 1 ? { kind: 'pan' } : null;
            return;
        }
        if (this.pointers.size > 0) return;
        if (g && (g.kind === 'draw' || g.kind === 'erase')) { this._drawEnd(); return; }
        this.gesture = null;
        if (this.drag) { this._endDrag(e); return; }
        if (!g) return;
        const now = performance.now();
        if (g.kind === 'cardPress') {
            // Tap toggles the card in the selection; a quick second tap on the
            // same card taps it (the double-click of touch).
            const last = this._lastTap;
            this._lastTap = { id: g.hit.id, t: now };
            if (last && last.id === g.hit.id && now - last.t < 320) {
                clearTimeout(this._openTimer);
                this.cb.onAction?.('tap', [g.hit.id]);
                this._lastTap = null;
                return;
            }
            if (g.wasSelected) {
                // Tapping your one selected card again opens it large (the
                // touch stand-in for hover preview); with several selected it
                // drops out of the selection.
                if (this.selection.size === 1 && !g.hit.card?.hiddenFace) {
                    const card = g.hit.card;
                    clearTimeout(this._openTimer);
                    this._openTimer = setTimeout(() => this.cb.onOpenCard?.(card), 330);
                    return;
                }
                const next = new Set(this.selection); next.delete(g.hit.id); this.setSelection([...next]);
            }
        } else if (g.kind === 'pilePress') {
            this.cb.onPileClick?.(g.hit, e.clientX, e.clientY);
        } else if (g.kind === 'stackPress') {
            this.cb.onOpenCard?.(g.hit.card);
        } else if (g.kind === 'box') {
            this._finishBox(g, e.clientX, e.clientY);
            this.cb.onBox?.(null);
        } else if (g.kind === 'panPress' || g.kind === 'boxPress') {
            if (g.hit?.kind === 'handFan') this.goPlayer(g.hit.ownerId);
            else this.clearSelection();
        }
    }

    // ─── hover ─────────────────────────────────────────────────────────

    _queueHover(x, y) {
        this._hoverAt = { x, y };
        if (this._hoverRaf) return;
        this._hoverRaf = requestAnimationFrame(() => {
            this._hoverRaf = 0;
            if (this.drag || this.gesture) return;
            const { x: hx, y: hy } = this._hoverAt;
            const hit = this.pick(hx, hy);
            this._setHover(hit.kind === 'card' || hit.kind === 'pile' || hit.kind === 'handFan' ? hit : null, hx, hy);
        });
    }

    _setHover(hit, x, y) {
        const prev = this.hover;
        const same = prev && hit && prev.kind === hit.kind && prev.obj === hit.obj && prev.pile === hit.pile && prev.ownerId === hit.ownerId;
        this.hover = hit;
        if (!same) this._refreshGlows();
        this.cb.onHover?.(hit, x, y);
    }

    // ─── dragging ──────────────────────────────────────────────────────

    _startCardDrag(hit, e) {
        clearTimeout(this._longPress);
        this.gesture = null;
        const ids = this.selection.has(hit.id) ? [...this.selection] : [hit.id];
        const grab = this.cards.get(hit.id);
        const objs = ids.map(id => this.cards.get(id)).filter(c => c && c.zone === 'battlefield');
        if (!objs.length) return;
        const items = objs.map(c => ({
            obj: c,
            id: c.id,
            dx: c.cur.x - grab.cur.x,
            dz: c.cur.z - grab.cur.z,
            ownerId: c.ownerId,
            yaw0: c.goal.yaw,
        }));
        objs.forEach(c => { c.dragging = true; c.fast = true; });
        this.drag = { kind: 'cards', items, grab, pointer: { x: e.clientX, y: e.clientY }, fromZone: 'battlefield' };
        this._setHover(null);
        this.cb.onDragState?.(true);
    }

    // Drag the top card off a pile (library top, graveyard top, …).
    _startPileDrag(hit, e) {
        clearTimeout(this._longPress);
        this.gesture = null;
        const pile = hit.pile;
        if (!pile.count) return;
        const isMineHidden = pile.zone === 'library';
        if (isMineHidden && pile.ownerId !== this.meId) return;
        const top = pile.top?.data;
        const id = pile.zone === 'library' ? '__top' : top?.instanceId;
        if (!id || (top?.hiddenFace && pile.zone !== 'library')) return;
        const ghost = this._ghost('drag', top || {}, pile.ownerId);
        ghost.setGoal({ x: pile.pose.x, z: pile.pose.z, y: 2, yaw: pile.pose.yaw, flip: (top?.faceDown || pile.zone === 'library') ? Math.PI : 0, scale: 1 });
        this.drag = {
            kind: 'zone', items: [{ obj: ghost, id, dx: 0, dz: 0, ownerId: pile.ownerId, yaw0: pile.pose.yaw }],
            grab: ghost, pointer: { x: e.clientX, y: e.clientY }, fromZone: pile.zone, fromOwner: pile.ownerId,
            back: pile.zone === 'library' || !!top?.faceDown,
        };
        this.cb.onDragState?.(true);
    }

    // Called by the hand dock: a hand card is being dragged out over the
    // table. The view owns it from here until pointerup.
    beginExternalDrag(card, e, { fromZone = 'hand' } = {}) {
        const ghost = this._ghost('drag', card, this.meId);
        const pt = this.tablePoint(e.clientX, e.clientY) || { x: 0, z: 0 };
        ghost.setGoal({ x: pt.x, z: pt.z, y: LIFT_Y, yaw: this.mySeat?.theta || 0, flip: card.faceDown ? Math.PI : 0, scale: 1 });
        this.drag = {
            kind: 'zone', items: [{ obj: ghost, id: card.instanceId, dx: 0, dz: 0, ownerId: this.meId, yaw0: this.mySeat?.theta || 0 }],
            grab: ghost, pointer: { x: e.clientX, y: e.clientY }, fromZone, fromOwner: this.meId, back: true, external: true,
            faceDown: !!card.faceDown,
        };
        this.gesture = null;
        this.cb.onDragState?.(true);
        this.engine.invalidate();
    }

    _ghost(key, card, ownerId) {
        const old = this.ghosts.get(key);
        if (old) old.dispose();
        const g = new CardObject(this, `ghost:${key}`);
        g.setData({ ...card, instanceId: `ghost:${key}` }, { backTex: this.backs?.get(ownerId) || cardBackTexture(null), owner: ownerId });
        g.fast = true;
        g.material.uniforms.tableR.value = this.tableRadius;
        this.ghosts.set(key, g);
        return g;
    }

    _dragFrame() {
        const d = this.drag;
        const pt = this.tablePoint(d.pointer.x, d.pointer.y, LIFT_Y * 0.4);
        const overHand = this.cb.isOverHand?.(d.pointer.x, d.pointer.y);
        d.overHand = !!overHand;
        if (!pt) return true;
        // Drop target preview.
        const hit = overHand ? { kind: 'hand' } : this._dropTarget(pt, d);
        if (hit?.pile !== this.dropTarget?.pile || hit?.kind !== this.dropTarget?.kind) {
            this.dropTarget = hit;
            this._refreshGlows();
            this.cb.onDropTarget?.(hit);
        }
        this.dropTarget = hit;
        // Cards follow the pointer, turning to face the mat they're over.
        const seat = hit?.kind === 'mat' ? this.seatOf.get(hit.ownerId) : null;
        for (const it of d.items) {
            const c = it.obj;
            const data = c.data || {};
            const baseTheta = seat ? seat.theta : (this.seatOf.get(it.ownerId)?.theta ?? 0);
            const yaw = d.kind === 'cards' ? cardYaw(baseTheta, data) : baseTheta;
            c.visible = !overHand;
            c.pivot.visible = !overHand;
            c.setGoal({ x: pt.x + it.dx, z: pt.z + it.dz, y: LIFT_Y + (c === d.grab ? 0.3 : 0), yaw, scale: 1 });
        }
        return true;
    }

    _dropTarget(pt, d) {
        // Piles first (generous radius), then mats, then open felt.
        let best = null, bestD = Infinity;
        for (const p of this.piles.values()) {
            if (p.zone === 'emblems') continue;
            if (d.fromZone === p.zone && d.fromOwner === p.ownerId) continue;
            const dist = Math.hypot(p.pose.x - pt.x, p.pose.z - pt.z);
            if (dist < 5.2 && dist < bestD) { best = { kind: 'pile', pile: p, ownerId: p.ownerId, zone: p.zone }; bestD = dist; }
        }
        if (best) return best;
        const s = seatAt(this.layout, pt.x, pt.z, 6);
        if (s) return { kind: 'mat', ownerId: this.state.players[s.seat.index]?.userId, px: s.px, py: s.py };
        if (Math.hypot(pt.x, pt.z) <= this.tableRadius) return { kind: 'felt' };
        return null;
    }

    _cancelDrag() {
        const d = this.drag;
        if (!d) return;
        for (const it of d.items) {
            it.obj.dragging = false; it.obj.fast = false; it.obj.pivot.visible = true;
            if (it.obj.restGoal) it.obj.setGoal(it.obj.restGoal);
        }
        this._clearGhost();
        this.drag = null;
        this.dropTarget = null;
        this._refreshGlows();
        this.cb.onDropTarget?.(null);
        this.cb.onDragState?.(false);
        this._sendLive(null, null, { end: true });
    }

    _clearGhost() {
        const g = this.ghosts.get('drag');
        if (g) { g.dispose(); this.ghosts.delete('drag'); }
    }

    _endDrag(e) {
        const d = this.drag;
        const target = this.dropTarget;
        const pt = this.tablePoint(d.pointer.x, d.pointer.y, LIFT_Y * 0.4);
        this.drag = null;
        this.dropTarget = null;
        this.cb.onDropTarget?.(null);
        this.cb.onDragState?.(false);
        this._sendLive(null, null, { end: true });
        for (const it of d.items) { it.obj.dragging = false; it.obj.pivot.visible = true; setTimeout(() => { it.obj.fast = false; }, 300); }
        const fail = () => {
            for (const it of d.items) if (it.obj.restGoal) it.obj.setGoal(it.obj.restGoal);
            this._clearGhost();
            this._refreshGlows();
        };
        if (!target || !pt) return fail();
        const ids = d.items.map(it => it.id);
        const bottom = e.shiftKey || e.altKey;
        if (target.kind === 'hand') {
            if (d.fromZone === 'hand') return fail();
            if (d.fromZone === 'library') this.socket.emit('drawCards', { count: 1 });
            else if (d.kind === 'cards') {
                for (const it of d.items) it.obj.pivot.visible = false;
                this.socket.emit('bulkMove', { instanceIds: ids, toZone: 'hand', targetPlayerId: this.meId }, this.optimistic(ids, { leave: 'hide' }));
            } else this.socket.emit('moveCard', { instanceId: ids[0], fromZone: d.fromZone, toZone: 'hand', targetPlayerId: this.meId });
            this._clearGhost();
            this.cb.sfx?.('draw');
            return;
        }
        if (target.kind === 'pile') {
            const zone = target.zone;
            const lib = zone === 'library' ? { libraryPosition: bottom ? 'bottom' : 'top' } : {};
            if (d.kind === 'cards') {
                // A pile owner's library / graveyard / exile: cards go to that player.
                const at = { x: target.pile.pose.x, z: target.pile.pose.z, y: 1 + (target.pile.height || 0), yaw: target.pile.pose.yaw };
                this.socket.emit('bulkMove', { instanceIds: ids, toZone: zone, targetPlayerId: target.ownerId, ...lib }, this.optimistic(ids, { leave: at }));
            } else {
                if (d.fromZone === 'hand') this.cb.onHandOut?.(ids[0], true);
                this.socket.emit('moveCard', { instanceId: ids[0], fromZone: d.fromZone, toZone: zone, targetPlayerId: target.ownerId, ...lib, ...(d.fromZone === 'library' && zone === 'exile' ? { faceDown: true } : {}) },
                    (res) => { if (res?.error && d.fromZone === 'hand') this.cb.onHandOut?.(ids[0], false); });
            }
            for (const it of d.items) {
                // Fly into the pile; the state update removes the object.
                it.obj.setGoal({ x: target.pile.pose.x, z: target.pile.pose.z, y: 1 + (target.pile.height || 0), yaw: target.pile.pose.yaw });
            }
            setTimeout(() => this._clearGhost(), 250);
            this.cb.sfx?.('place');
            return;
        }
        // Mat or open felt → battlefield at this spot.
        const ownerId = target.kind === 'mat' ? target.ownerId : (d.kind === 'cards' ? null : this.meId);
        if (d.kind === 'cards') {
            // Group drops keep their shape; each card lands on the mat it's over.
            const byTarget = new Map();
            for (const it of d.items) {
                const wx = pt.x + it.dx, wz = pt.z + it.dz;
                const dest = ownerId || it.ownerId;
                const seat = this.seatOf.get(dest);
                if (!seat) continue;
                let m = worldToMat(seat, wx, wz);
                // Dropped squarely on one card: cascade onto it.
                if (d.items.length === 1) {
                    const under = this._cardUnder(wx, wz, new Set(ids));
                    if (under && under.ownerId === dest && under.data?.px != null) m = { px: under.data.px, py: under.data.py - 0.9 };
                }
                if (!byTarget.has(dest)) byTarget.set(dest, []);
                byTarget.get(dest).push({ instanceId: it.id, px: m.px, py: m.py });
                // Given away outside their battlefield: the server finds it a
                // spot in their rows, so don't pin it where it was dropped.
                if (dest !== it.ownerId && !inBattlefield(m.px, m.py)) continue;
                const w = matToWorld(seat, m.px, m.py);
                const yaw = cardYaw(seat.theta, it.obj.data || {});
                it.ack = this.intent([it.id], { pos: { x: w.x, z: w.z, yaw } });
                it.obj.setGoal({ x: w.x, z: w.z, y: BASE_Y + 1, yaw });
            }
            for (const [dest, moves] of byTarget) {
                const sameOwner = moves.every(m => this.cards.get(m.instanceId)?.ownerId === dest);
                const acks = d.items.filter(it => moves.some(m => m.instanceId === it.id) && it.ack).map(it => it.ack);
                this.socket.emit('placeCards', { moves, ...(sameOwner ? {} : { targetPlayerId: dest }) }, (res) => acks.forEach(a => a(res)));
                const attached = moves.filter(m => this.cards.get(m.instanceId)?.data?.attachedTo);
                for (const m of attached) this.socket.emit('setCardField', { instanceId: m.instanceId, field: 'attachedTo', value: null });
            }
            this.cb.sfx?.('place');
        } else {
            const seat = this.seatOf.get(ownerId);
            if (!seat) return fail();
            const m = worldToMat(seat, pt.x, pt.z);
            const faceDown = d.fromZone === 'library' ? true : (d.faceDown || this.keys.has('f')) || undefined;
            const pinned0 = ownerId === this.meId || inBattlefield(m.px, m.py);
            const w0 = matToWorld(seat, m.px, m.py);
            const playAck = d.items[0].id !== '__top' && pinned0
                ? this.intent([d.items[0].id], { pos: { x: w0.x, z: w0.z } }) : null;
            if (d.fromZone === 'hand') this.cb.onHandOut?.(d.items[0].id, true);
            this.socket.emit('moveCard', {
                instanceId: d.items[0].id, fromZone: d.fromZone, toZone: 'battlefield', targetPlayerId: ownerId,
                px: m.px, py: m.py, ...(faceDown !== undefined ? { faceDown } : {}),
            }, (res) => {
                playAck?.(res);
                if (res?.error && d.fromZone === 'hand') this.cb.onHandOut?.(d.items[0].id, false);
            });
            // Hand the ghost over to the real card when it appears.
            const ghost = this.ghosts.get('drag');
            const pinned = ownerId === this.meId || inBattlefield(m.px, m.py);
            if (ghost && d.items[0].id !== '__top' && pinned) {
                this.ghosts.delete('drag');
                const w = matToWorld(seat, m.px, m.py);
                ghost.setGoal({ x: w.x, z: w.z, y: BASE_Y + 0.8, yaw: seat.theta });
                const id = d.items[0].id;
                if (this._pendingSpawn) this._pendingSpawn.ghost.dispose();
                this._pendingSpawn = { id, ghost };
                setTimeout(() => {
                    if (this._pendingSpawn?.ghost === ghost) { ghost.dispose(); this._pendingSpawn = null; }
                }, 2500);
            } else this._clearGhost();
            this.cb.sfx?.('place');
        }
        this._refreshGlows();
    }

    _cardUnder(x, z, skipIds) {
        let best = null, bestY = -1;
        for (const c of this.cards.values()) {
            if (c.zone !== 'battlefield' || skipIds.has(c.id)) continue;
            if (Math.hypot(c.cur.x - x, c.cur.z - z) < 3 && c.cur.y > bestY) { best = c; bestY = c.cur.y; }
        }
        return best ? { ownerId: best.ownerId, data: best.data } : null;
    }

    // ─── live presence ────────────────────────────────────────────────

    _sendLive(clientX, clientY, extra) {
        const now = performance.now();
        if (!extra && now - this._liveTimer < LIVE_HZ) return;
        this._liveTimer = now;
        const pt = clientX != null ? this.tablePoint(clientX, clientY) : null;
        const msg = { x: pt?.x ?? null, z: pt?.z ?? null, ...(extra || {}) };
        if (this.pen) msg.pen = { c: this.pen.mode === 'erase' ? '#ffffff' : this.pen.color, s: this.pen.mode === 'erase' ? this._eraseRadius() * 2 : this.pen.size };
        if (this.drag) {
            msg.drag = this.drag.items.map(it => ({
                id: this.drag.back && this.drag.fromZone !== 'graveyard' ? null : it.id,
                x: it.obj.goal.x, z: it.obj.goal.z, r: it.obj.goal.yaw,
                back: !!this.drag.back && this.drag.fromZone !== 'graveyard',
            }));
        }
        this.socket.emit('tableLive', msg);
    }

    // Presence packets are buffered and played back a little in the past
    // (INTERP_MS), interpolating between the two packets around that moment.
    // Network jitter then never shows up as a cursor or card jumping.
    _remoteLive(msg) {
        if (!msg || msg.userId === this.meId) return;
        let r = this.remote.get(msg.userId);
        if (!r) {
            r = { cursor: makeCursor(msg.color), x: msg.x ?? 0, z: msg.z ?? 0, ghosts: [], held: new Set(), samples: [] };
            this.cursorLayer.add(r.cursor);
            this.remote.set(msg.userId, r);
        }
        r.username = msg.username;
        r.color = msg.color;
        r.isSpectator = msg.isSpectator;
        r.seenAt = performance.now();
        r.samples.push({ t: r.seenAt, x: msg.x, z: msg.z, drag: msg.end ? null : (Array.isArray(msg.drag) ? msg.drag : null), pen: msg.pen });
        if (r.samples.length > 24) r.samples.splice(0, r.samples.length - 24);
        this.engine.invalidate();
    }

    _remoteAt(r, t) {
        const S = r.samples;
        if (!S.length) return null;
        if (t <= S[0].t) return { ...S[0] };
        for (let i = S.length - 1; i >= 0; i--) {
            if (S[i].t <= t) {
                const a = S[i], b = S[i + 1];
                if (!b || a.x == null || b.x == null) return { ...a };
                const f = Math.min(1, (t - a.t) / Math.max(1, b.t - a.t));
                const lerp = (u, v) => u + (v - u) * f;
                let drag = a.drag;
                if (a.drag && b.drag && a.drag.length === b.drag.length) {
                    drag = a.drag.map((d, k) => ({ ...d, x: lerp(d.x, b.drag[k].x), z: lerp(d.z, b.drag[k].z) }));
                }
                return { x: lerp(a.x, b.x), z: lerp(a.z, b.z), drag, pen: a.pen };
            }
        }
        return { ...S[S.length - 1] };
    }

    _tickRemote(dt) {
        let busy = false;
        const now = performance.now();
        for (const [uid, r] of this.remote) {
            const stale = now - r.seenAt > 6000;
            const st = this._remoteAt(r, now - INTERP_MS);
            if (now - r.seenAt < INTERP_MS + 400) busy = true; // still playing back
            if (!st) continue;
            r.hidden = st.x == null;
            r.cursor.visible = !r.hidden && !stale;
            if (!r.hidden) { r.x = st.x; r.z = st.z; r.cursor.position.set(st.x, 0.6, st.z); }
            setRemotePen(r, st.pen);
            this._remoteCarry(uid, r, st.drag || [], now);
            for (const g of r.ghosts) if (g.update(dt)) busy = true;
            if (!this.playerById?.has(uid) && stale) { this.cursorLayer.remove(r.cursor); this.remote.delete(uid); }
        }
        // Card backs someone just let go of: they wait (briefly) for the
        // real card to show up and take their place.
        this.lingering = (this.lingering || []).filter(g => {
            if (now > g.lingerUntil) { g.dispose(); return false; }
            if (g.update(dt)) busy = true;
            return true;
        });
        return busy;
    }

    // What a remote player is carrying, frame by frame.
    _remoteCarry(uid, r, drag, now) {
        const holding = new Set();
        let backs = [];
        for (const d of drag) {
            const c = d.id ? this.cards.get(d.id) : null;
            if (c && c.zone === 'battlefield') {
                holding.add(c.id);
                if (!c.remoteHeld) { c.remoteHeld = { userId: uid, color: r.color }; c.remoteRelease = null; this._refreshGlows(); }
                c.snapXZ = true;
                c.setGoal({ x: d.x, z: d.z, y: LIFT_Y, yaw: d.r });
            } else backs.push(d);
        }
        // Let go: the card stays where it was dropped until the server
        // says where it actually is (no snapping back to the old spot).
        for (const id of r.held) {
            if (holding.has(id)) continue;
            const c = this.cards.get(id);
            if (!c || c.remoteHeld?.userId !== uid) continue;
            c.remoteHeld = null;
            c.snapXZ = false;
            c.remoteRelease = { until: now + 3000, px: c.data?.px, py: c.data?.py, owner: c.ownerId };
            c.setGoal({ y: BASE_Y + 0.4 });
            this._refreshGlows();
        }
        r.held = holding;
        // A real card already took this drag's place: show no back until
        // the drag (as played back) is over.
        if (r.suppressBacks) {
            if (!drag.length) r.suppressBacks = false;
            backs = [];
        }
        // Card backs for cards from hidden zones.
        while (r.ghosts.length > backs.length) {
            const g = r.ghosts.pop();
            g.snapXZ = false;
            g.setGoal({ y: BASE_Y + 0.6 });
            g.lingerUntil = now + 2500;
            (this.lingering = this.lingering || []).push(g);
        }
        backs.forEach((d, i) => {
            let g = r.ghosts[i];
            if (!g) {
                g = new CardObject(this, `rghost:${uid}:${now}:${i}`);
                g.setData({ instanceId: g.id, hiddenFace: true, faceDown: true }, { backTex: this.backs?.get(uid) || cardBackTexture(null), owner: uid });
                g.material.uniforms.tableR.value = this.tableRadius;
                g.setGoal({ x: d.x, z: d.z, y: LIFT_Y, yaw: d.r, flip: Math.PI, scale: 1 });
                r.ghosts[i] = g;
            }
            g.snapXZ = true;
            g.setGoal({ x: d.x, z: d.z, y: LIFT_Y, yaw: d.r, flip: Math.PI });
        });
    }

    // The card back a player is (or was just) carrying, for the real card
    // that just landed to take over — so the back never lingers beside it.
    // The state often arrives before playback has finished the drag; then
    // the back is still "in hand", and the rest of that drag shows nothing.
    _takeGhostFor(ownerId, x, z) {
        let best = -1, bestD = 40;
        (this.lingering || []).forEach((g, i) => {
            const d = Math.hypot(g.cur.x - x, g.cur.z - z);
            if (d < bestD) { bestD = d; best = i; }
        });
        if (best >= 0) return this.lingering.splice(best, 1)[0];
        const r = this.remote.get(ownerId);
        if (r?.ghosts.length) {
            r.suppressBacks = true;
            return r.ghosts.pop();
        }
        return null;
    }

    // For the DOM layer: remote cursors' screen positions.
    remoteCursors() {
        const out = [];
        const pt = {};
        for (const [uid, r] of this.remote) {
            if (!r.cursor.visible) continue;
            this.engine.project(r.cursor.position, pt);
            if (pt.visible) out.push({ userId: uid, username: r.username, color: r.color, x: pt.x, y: pt.y });
        }
        return out;
    }

    // Seat anchors for nameplates (screen space).
    seatAnchors() {
        const out = [];
        const v = new THREE.Vector3();
        const pt = {};
        for (const p of this.state?.players || []) {
            const seat = this.seatOf.get(p.userId);
            if (!seat) continue;
            const w = matToWorld(seat, 0, -MAT_D / 2 - 2.5);
            v.set(w.x, 2, w.z);
            this.engine.project(v, pt);
            out.push({ userId: p.userId, x: pt.x, y: pt.y, visible: pt.visible, dist: this.engine.camera.position.distanceTo(v) });
        }
        return out;
    }

    // Mat-local → world for a player's mat (null if they have no seat).
    matWorld(ownerId, px, py) {
        const seat = this.seatOf?.get(ownerId);
        return seat ? matToWorld(seat, px, py) : null;
    }

    // Screen-space bounding box of a card object (all four corners
    // projected), for placing the hover preview beside it.
    screenRect(obj) {
        if (!obj?.pivot) return null;
        const c = obj.cur, p = obj.pivot.position;
        const cy = Math.cos(c.yaw), sy = Math.sin(c.yaw);
        const hw = (CARD_W / 2) * c.scale, hh = (CARD_H / 2) * c.scale;
        const v = new THREE.Vector3();
        const pt = {};
        const host = this.engine.renderer.domElement.getBoundingClientRect();
        let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity, any = false;
        for (const [lx, lz] of [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]]) {
            v.set(p.x + cy * lx + sy * lz, p.y, p.z - sy * lx + cy * lz);
            this.engine.project(v, pt);
            if (!pt.visible) continue;
            any = true;
            l = Math.min(l, pt.x); r = Math.max(r, pt.x); t = Math.min(t, pt.y); b = Math.max(b, pt.y);
        }
        return any ? { left: l + host.left, right: r + host.left, top: t + host.top, bottom: b + host.top } : null;
    }

    projectCard(id) {
        const c = this.cards.get(id);
        if (!c) return null;
        return this.engine.project(c.pivot.position, {});
    }

    dispose() {
        this.disposed = true;
        const el = this.engine.renderer.domElement;
        el.removeEventListener('pointerdown', this._onDown);
        window.removeEventListener('pointermove', this._onMove);
        window.removeEventListener('pointerup', this._onUp);
        window.removeEventListener('pointercancel', this._onUp);
        el.removeEventListener('wheel', this._onWheel);
        el.removeEventListener('contextmenu', this._onCtx);
        el.removeEventListener('dblclick', this._onDbl);
        el.removeEventListener('pointerleave', this._onLeave);
        this.socket.off('tableLive', this._onLive);
        this.socket.off('gameState', this._onNetState);
        this.socket.off('newStroke', this._onStroke);
        this.socket.off('erasedStrokes', this._onErased);
        clearTimeout(this._longPress);
        for (const c of this.cards.values()) c.dispose();
        for (const p of this.piles.values()) p.dispose();
        for (const f of this.handFans.values()) f.forEach(c => c.dispose());
        for (const g of this.ghosts.values()) g.dispose();
        this.textures.dispose();
        this.engine.dispose();
    }
}

function makeCursor(color) {
    const g = new THREE.Group();
    const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.7, 1.15, 28).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthTest: false, toneMapped: false }),
    );
    const dot = new THREE.Mesh(
        new THREE.CircleGeometry(0.35, 16).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color, depthTest: false, toneMapped: false }),
    );
    ring.renderOrder = dot.renderOrder = 9;
    g.add(ring, dot);
    return g;
}

// A flat strip along a polyline on the felt: one draw call per stroke,
// width in cm, no line-width limits.
function ribbon(points, width, color) {
    if (!points || points.length < 2) return null;
    const n = points.length;
    const pos = new Float32Array(n * 2 * 3);
    const idx = [];
    const hw = width / 2;
    for (let i = 0; i < n; i++) {
        const a = points[Math.max(0, i - 1)], b = points[Math.min(n - 1, i + 1)];
        let dx = b.x - a.x, dz = b.z - a.z;
        const len = Math.hypot(dx, dz) || 1;
        dx /= len; dz /= len;
        const p = points[i];
        pos.set([p.x - dz * hw, 0.135, p.z + dx * hw, p.x + dz * hw, 0.135, p.z - dx * hw], i * 6);
        if (i < n - 1) { const k = i * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setIndex(idx);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity: 0.92, depthWrite: false, toneMapped: false }));
    mesh.renderOrder = 1;
    return mesh;
}

// Another player drawing: their cursor becomes a solid dot of their pen.
function setRemotePen(r, pen) {
    const valid = pen && typeof pen.c === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(pen.c) && isFinite(pen.s);
    if (!valid) {
        if (r.penDot) r.penDot.visible = false;
        r.cursor.children.forEach(ch => { if (ch !== r.penDot) ch.visible = true; });
        return;
    }
    if (!r.penDot) {
        r.penDot = new THREE.Mesh(
            new THREE.CircleGeometry(1, 32).rotateX(-Math.PI / 2),
            new THREE.MeshBasicMaterial({ color: pen.c, transparent: true, opacity: 0.95, depthTest: false, toneMapped: false }),
        );
        r.penDot.renderOrder = 9;
        r.cursor.add(r.penDot);
    }
    r.cursor.children.forEach(ch => { ch.visible = ch === r.penDot; });
    r.penDot.visible = true;
    r.penDot.material.color.set(pen.c);
    r.penDot.material.opacity = pen.c.toLowerCase() === '#ffffff' ? 0.55 : 0.95;
    r.penDot.scale.setScalar(Math.max(0.3, Math.min(4, pen.s / 2)));
}
