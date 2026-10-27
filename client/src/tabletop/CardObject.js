import * as THREE from 'three';
import { CARD_W, CARD_H } from './layout';
import { artUrl, generatedFace, labelTexture } from './engine/textures';

// One physical card on the table. It always has two faces — front art on
// one side, the owner's card back on the other — so flipping a card is a
// real rotation, not a texture swap. Everything animates toward a target
// that TableView sets; update() eases and reports whether it's still moving.

let sharedGeo = null;
function cardGeometry() {
    if (sharedGeo) return sharedGeo;
    const w = CARD_W, h = CARD_H, r = 0.32;
    const s = new THREE.Shape();
    s.moveTo(-w / 2 + r, -h / 2);
    s.lineTo(w / 2 - r, -h / 2); s.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + r);
    s.lineTo(w / 2, h / 2 - r); s.quadraticCurveTo(w / 2, h / 2, w / 2 - r, h / 2);
    s.lineTo(-w / 2 + r, h / 2); s.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - r);
    s.lineTo(-w / 2, -h / 2 + r); s.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + r, -h / 2);
    const g = new THREE.ShapeGeometry(s, 4);
    const pos = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / w + 0.5, pos.getY(i) / h + 0.5);
    sharedGeo = g;
    return g;
}

const VERT = /* glsl */`
varying vec2 vUv;
varying vec3 vWorld;
void main() {
    vUv = uv;
    vec4 w = modelMatrix * vec4(position, 1.0);
    vWorld = w.xyz;
    gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FRAG = /* glsl */`
uniform sampler2D mapFront;
uniform sampler2D mapBack;
uniform float dim;
uniform float tableR;
uniform float opacity;
varying vec2 vUv;
varying vec3 vWorld;
void main() {
    vec4 c = gl_FrontFacing ? texture2D(mapFront, vUv) : texture2D(mapBack, vec2(1.0 - vUv.x, vUv.y));
    float d = length(vWorld.xz);
    float light = mix(1.04, 0.74, smoothstep(tableR * 0.3, tableR * 1.2, d));
    gl_FragColor = vec4(c.rgb * light * dim, opacity);
    #include <colorspace_fragment>
}`;

// Placeholder while art loads: a dark card with a faint frame.
let loadingTex = null;
function loadingTexture() {
    if (loadingTex) return loadingTex;
    const c = document.createElement('canvas');
    c.width = 64; c.height = 90;
    const x = c.getContext('2d');
    x.fillStyle = '#1d1a16'; x.fillRect(0, 0, 64, 90);
    x.strokeStyle = '#4a3f30'; x.lineWidth = 3; x.strokeRect(4, 4, 56, 82);
    loadingTex = new THREE.CanvasTexture(c);
    loadingTex.colorSpace = THREE.SRGBColorSpace;
    return loadingTex;
}

const labelCache = new Map();
function cachedLabel(text, style) {
    const key = text + '|' + (style?.border || '');
    if (!labelCache.has(key)) labelCache.set(key, labelTexture(text, style));
    return labelCache.get(key);
}

const damp = (cur, goal, k) => cur + (goal - cur) * k;

export default class CardObject {
    constructor(view, id) {
        this.view = view;
        this.id = id;
        this.pivot = new THREE.Group();
        this.material = new THREE.ShaderMaterial({
            vertexShader: VERT,
            fragmentShader: FRAG,
            side: THREE.DoubleSide,
            toneMapped: false,
            uniforms: {
                mapFront: { value: loadingTexture() },
                mapBack: { value: loadingTexture() },
                dim: { value: 1 },
                tableR: { value: view.tableRadius || 150 },
                opacity: { value: 1 },
            },
        });
        this.mesh = new THREE.Mesh(cardGeometry(), this.material);
        this.mesh.rotation.order = 'XYZ';
        this.mesh.rotation.x = -Math.PI / 2;
        this.mesh.renderOrder = 2;
        this.mesh.userData.card = this;
        this.pivot.add(this.mesh);
        view.cardLayer.add(this.pivot);
        this.slot = view.shadows.alloc();

        // Current and goal state.
        this.cur = { x: 0, z: 0, y: 0.2, yaw: 0, flip: 0, scale: 1 };
        this.goal = { ...this.cur };
        this.spawned = false;
        this.transform = null;     // DFC transform animation progress
        this.glow = { color: '#ffffff', strength: 0, goal: 0 };
        this.frontUrl = null;
        this.frontTier = 0;
        this.backTex = null;
        this.badge = null;
        this.data = null;
        this.sig = '';
    }

    // Visual data from game state. Returns nothing; marks what changed.
    setData(card, { backTex, owner }) {
        const prev = this.data;
        this.data = card;
        this.owner = owner;
        if (backTex !== this.backTex) {
            this.backTex = backTex;
            this.material.uniforms.mapBack.value = backTex;
        }
        const front = this._frontSource(card);
        const prevFront = prev ? this._frontSource(prev) : null;
        const transformed = prev && !!prev.flipped !== !!card.flipped && prevFront !== front;
        if (transformed && this.spawned) {
            this.transform = { p: 0, pending: front };
        } else if (front !== this._frontKey) {
            this._setFront(front);
        }
        this.material.uniforms.dim.value = card.phasedOut ? 0.42 : 1;
        this._updateBadge(card);
    }

    _frontSource(card) {
        if (card.hiddenFace) return 'back';
        const url = (card.flipped && card.backImageUri)
            ? (card.backSkinUrl || card.backImageUri)
            : (card.skinUrl || card.imageUri || card.customImageUrl);
        return url || 'generated';
    }

    _setFront(src) {
        this._releaseFront();
        this._frontKey = src;
        const u = this.material.uniforms;
        if (src === 'back') { u.mapFront.value = this.backTex || loadingTexture(); return; }
        if (src === 'generated') {
            this._generated = generatedFace(this.data || {});
            u.mapFront.value = this._generated;
            return;
        }
        this._requestTier(this.frontTier, true);
    }

    // Swap between scryfall small / normal art as the card grows or shrinks
    // on screen. Keeps showing the old tier until the new one is ready.
    setTier(tier) {
        if (tier === this.frontTier) return;
        this.frontTier = tier;
        if (this._frontKey && this._frontKey !== 'back' && this._frontKey !== 'generated') this._requestTier(tier, false);
    }

    _requestTier(tier, fresh) {
        const url = artUrl(this._frontKey, tier);
        if (url === this.frontUrl) return;
        const cache = this.view.textures;
        const old = this.frontUrl, oldCb = this._onTex;
        const cb = (tex) => {
            if (this._onTex !== cb || this.disposed) return;
            if (tex) this.material.uniforms.mapFront.value = tex;
            else if (!this._generated) {
                // No CORS / dead link: draw the card ourselves.
                this._generated = generatedFace(this.data || {});
                this.material.uniforms.mapFront.value = this._generated;
            }
            if (old && old !== url) cache.release(old, oldCb);
            this.view.engine.invalidate();
        };
        this.frontUrl = url;
        this._onTex = cb;
        if (fresh) this.material.uniforms.mapFront.value = loadingTexture();
        cache.acquire(url, cb);
    }

    _releaseFront() {
        if (this.frontUrl) this.view.textures.release(this.frontUrl, this._onTex);
        this.frontUrl = null;
        this._onTex = null;
        if (this._generated) { this._generated.dispose(); this._generated = null; }
    }

    _updateBadge(card) {
        const parts = [];
        const counters = card.counters || {};
        for (const [k, v] of Object.entries(counters)) {
            if (!v) continue;
            if (k === '+1/+1') parts.push(`+${v}/+${v}`);
            else if (k === '-1/-1') parts.push(`-${v}/-${v}`);
            else parts.push(`${v} ${k}`);
        }
        if (card.damage) parts.push(`${card.damage} dmg`);
        if (card.suspendCounters) parts.push(`${card.suspendCounters} time`);
        if (card.goaded) parts.push('goaded');
        if (card.attackingPlayerId) parts.push('attacking');
        const text = parts.slice(0, 3).join(' · ');
        if (text === (this.badgeText || '')) return;
        this.badgeText = text;
        if (this.badge) { this.pivot.remove(this.badge); this.badge.material.dispose(); this.badge = null; }
        if (!text) return;
        const danger = card.damage || card.attackingPlayerId || (counters['-1/-1'] > 0);
        const tex = cachedLabel(text, { border: danger ? '#d88080' : '#d4af6f' });
        const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, toneMapped: false, transparent: true });
        const sp = new THREE.Sprite(mat);
        const h = 1.7;
        sp.scale.set(h * tex.userData.aspect, h, 1);
        sp.position.set(0, 1.2, CARD_H * 0.32);
        sp.renderOrder = 5;
        this.badge = sp;
        this.pivot.add(sp);
    }

    // Goal pose (world space).
    setGoal(g) {
        Object.assign(this.goal, g);
        if (!this.spawned) {
            Object.assign(this.cur, this.goal);
            this.spawned = true;
            this._apply();
        }
    }

    setGlow(color, strength) {
        this.glow.color = color;
        this.glow.goal = strength;
    }

    update(dt) {
        const c = this.cur, g = this.goal;
        const k = 1 - Math.exp(-dt * (this.fast ? 30 : 14));
        const kr = 1 - Math.exp(-dt * 12);
        let moving = false;
        // Carried cards stick to the hand that holds them; only the lift
        // and turn are eased.
        const stick = this.dragging || this.snapXZ;
        for (const key of ['x', 'z', 'y', 'scale']) {
            if (stick && (key === 'x' || key === 'z')) {
                if (c[key] !== g[key]) { c[key] = g[key]; moving = true; }
                continue;
            }
            const d = g[key] - c[key];
            if (Math.abs(d) > 0.002) { c[key] = damp(c[key], g[key], key === 'y' ? kr : k); moving = true; } else c[key] = g[key];
        }
        for (const key of ['yaw', 'flip']) {
            let d = g[key] - c[key];
            if (key === 'yaw') d = Math.atan2(Math.sin(d), Math.cos(d));
            if (Math.abs(d) > 0.001) { c[key] += d * kr; moving = true; } else c[key] = c[key] + d;
        }
        if (this.transform) {
            const t = this.transform;
            const before = t.p;
            t.p = Math.min(1, t.p + dt * 2.6);
            if (before < 0.5 && t.p >= 0.5) this._setFront(t.pending);
            if (t.p >= 1) this.transform = null;
            moving = true;
        }
        const gl = this.glow;
        if (Math.abs(gl.goal - gl.strength) > 0.01) { gl.strength = damp(gl.strength, gl.goal, kr); moving = true; } else gl.strength = gl.goal;
        if (moving || this._needsApply) this._apply();
        this._needsApply = false;
        return moving;
    }

    _apply() {
        const c = this.cur;
        let flip = c.flip;
        let arc = 0;
        // Half-turn arcs: lift the card while it's on its edge so it never
        // clips through the felt.
        const flipProgress = Math.abs(Math.sin(flip));
        arc = flipProgress * CARD_W * 0.5;
        if (this.transform) {
            const p = this.transform.p;
            const a = p < 0.5 ? p * Math.PI : (p - 1) * Math.PI;
            flip += a;
            arc = Math.max(arc, Math.abs(Math.sin(a)) * CARD_W * 0.5);
        }
        this.pivot.position.set(c.x, c.y + arc, c.z);
        this.pivot.rotation.y = c.yaw;
        this.pivot.scale.setScalar(c.scale);
        this.mesh.rotation.y = flip;
        this.view.shadows.set(this.slot, c.x, c.z, c.yaw, c.y + arc, this.glow.color, this.glow.strength, c.scale);
    }

    // Exact pick: intersect the ray with this card's plane, test the rect.
    hit(ray, out) {
        const y = this.pivot.position.y;
        if (Math.abs(ray.direction.y) < 1e-6) return null;
        const t = (y - ray.origin.y) / ray.direction.y;
        if (t <= 0) return null;
        const px = ray.origin.x + ray.direction.x * t;
        const pz = ray.origin.z + ray.direction.z * t;
        const dx = px - this.pivot.position.x, dz = pz - this.pivot.position.z;
        const cy = Math.cos(this.cur.yaw), sy = Math.sin(this.cur.yaw);
        const lx = cy * dx - sy * dz;
        const lz = sy * dx + cy * dz;
        const s = this.cur.scale;
        if (Math.abs(lx) > (CARD_W / 2) * s || Math.abs(lz) > (CARD_H / 2) * s) return null;
        if (out) { out.t = t; out.x = px; out.z = pz; }
        return t;
    }

    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        this._releaseFront();
        this.view.cardLayer.remove(this.pivot);
        this.view.shadows.release(this.slot);
        if (this.badge) this.badge.material.dispose();
        this.material.dispose();
    }
}
