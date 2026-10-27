import * as THREE from 'three';
import { CARD_W, CARD_H } from './layout';
import CardObject from './CardObject';
import { labelTexture } from './engine/textures';

// A zone pile on a mat (library, graveyard, exile, command…): a block of
// card edges as thick as the pile, the top card on it, and a count tag.
// The top card is a real CardObject, so it flips and loads art like any
// other card.

const THICK = 0.032; // cm per card
let bodyGeo = null;
let slotMat = null;

// A dashed card outline on the felt, so an empty pile is still a place you
// can see and drop onto.
function slotMaterial() {
    if (slotMat) return slotMat;
    const c = document.createElement('canvas');
    c.width = 128; c.height = 176;
    const x = c.getContext('2d');
    x.fillStyle = 'rgba(0,0,0,0.28)';
    x.strokeStyle = 'rgba(212,175,111,0.75)';
    x.lineWidth = 4; x.setLineDash([10, 7]);
    const r = 10, w = 120, h = 168, l = 4, t = 4;
    x.beginPath();
    x.moveTo(l + r, t); x.lineTo(l + w - r, t); x.quadraticCurveTo(l + w, t, l + w, t + r);
    x.lineTo(l + w, t + h - r); x.quadraticCurveTo(l + w, t + h, l + w - r, t + h);
    x.lineTo(l + r, t + h); x.quadraticCurveTo(l, t + h, l, t + h - r);
    x.lineTo(l, t + r); x.quadraticCurveTo(l, t, l + r, t);
    x.fill(); x.stroke();
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    slotMat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false });
    return slotMat;
}
const bodyMat = new THREE.MeshStandardMaterial({ color: '#d9d2c2', roughness: 0.85 });
const countCache = new Map();

export default class PileObject {
    constructor(view, key) {
        this.view = view;
        this.key = key;
        if (!bodyGeo) bodyGeo = new THREE.BoxGeometry(CARD_W * 0.985, 1, CARD_H * 0.985);
        this.body = new THREE.Mesh(bodyGeo, bodyMat);
        this.body.visible = false;
        view.cardLayer.add(this.body);
        this.top = null;
        this.count = 0;
        this.tag = null;
        this.pose = { x: 0, z: 0, yaw: 0 };
    }

    // top: card data for the top card (or a {hiddenFace} stand-in), count,
    // pose in world space, backTex for the owner's sleeve. title: a name
    // shown above the pile; outline: draw the slot on the felt.
    set({ top, count, x, z, yaw, backTex, owner, showCount = true, title = null, outline = false }) {
        this.count = count;
        this.pose = { x, z, yaw };
        this._setOutline(outline, x, z, yaw);
        this._setTitle(title, x, z);
        const h = Math.max(0.05, Math.min(count, 120) * THICK);
        this.height = h;
        this.body.visible = count > 1;
        this.body.scale.y = h;
        this.body.position.set(x, 0.12 + h / 2, z);
        this.body.rotation.y = yaw;
        if (count > 0 && top) {
            const id = `${this.key}:top:${top.instanceId || 'hidden'}`;
            if (!this.top || this.top.id !== id) {
                const prev = this.top;
                this.top = new CardObject(this.view, id);
                this.top.pile = this;
                if (prev) {
                    // New card on top: drop it in from a little above.
                    this.top.setGoal({ x, z, y: 0.2 + h + 2.5, yaw, flip: top.faceDown ? Math.PI : 0, scale: 1 });
                    prev.dispose();
                }
            }
            this.top.setData(top, { backTex, owner });
            this.top.setGoal({ x, z, y: 0.16 + h + 0.03, yaw, flip: top.faceDown ? Math.PI : 0, scale: 1 });
        } else if (this.top) {
            this.top.dispose();
            this.top = null;
        }
        const label = showCount && count > 0 ? String(count) : '';
        if (label !== this.tagLabel) {
            this.tagLabel = label;
            if (this.tag) { this.view.cardLayer.remove(this.tag); this.tag.material.dispose(); this.tag = null; }
            if (label) {
                if (!countCache.has(label)) countCache.set(label, labelTexture(label, { font: '600 40px Georgia, serif' }));
                const tex = countCache.get(label);
                this.tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, toneMapped: false }));
                this.tag.scale.set(1.5 * tex.userData.aspect, 1.5, 1);
                this.tag.renderOrder = 6;
                this.view.cardLayer.add(this.tag);
            }
        }
        if (this.tag) {
            // Tag sits on the pile's near-left corner, toward the owner.
            const lx = -CARD_W * 0.42, lz = CARD_H * 0.46;
            const c = Math.cos(yaw), s = Math.sin(yaw);
            this.tag.position.set(x + c * lx + s * lz, 0.5 + h + 0.8, z - s * lx + c * lz);
        }
    }

    _setOutline(on, x, z, yaw) {
        if (on && !this.slot) {
            const geo = new THREE.PlaneGeometry(CARD_W * 1.08, CARD_H * 1.06).rotateX(-Math.PI / 2);
            this.slot = new THREE.Mesh(geo, slotMaterial());
            this.slot.renderOrder = 1;
            this.view.cardLayer.add(this.slot);
        }
        if (this.slot) {
            this.slot.visible = on;
            this.slot.position.set(x, 0.13, z);
            this.slot.rotation.y = yaw;
        }
    }

    _setTitle(title, x, z) {
        if (title !== this.titleText) {
            this.titleText = title;
            if (this.title) { this.view.cardLayer.remove(this.title); this.title.material.map.dispose(); this.title.material.dispose(); this.title = null; }
            if (title) {
                const tex = labelTexture(title, { font: '600 34px Cinzel, Georgia, serif', fg: '#e2c287', border: 'rgba(212,175,111,0.5)' });
                this.title = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, toneMapped: false }));
                this.title.scale.set(2.3 * tex.userData.aspect, 2.3, 1);
                this.title.renderOrder = 6;
                this.view.cardLayer.add(this.title);
            }
        }
        if (this.title) this.title.position.set(x, 1.2 + (this.height || 0) + CARD_H * 0.15, z);
    }

    // Slide the whole pile (while it's being carried).
    moveTo(x, z, lift = 0) {
        const dx = x - this.pose.x, dz = z - this.pose.z;
        this.pose = { ...this.pose, x, z };
        this.body.position.x += dx; this.body.position.z += dz;
        this.body.position.y = 0.12 + (this.height || 0) / 2 + lift;
        if (this.top) this.top.setGoal({ x, z, y: 0.16 + (this.height || 0) + 0.03 + lift });
        for (const o of [this.tag, this.title]) if (o) { o.position.x += dx; o.position.z += dz; }
        if (this.slot) { this.slot.position.x = x; this.slot.position.z = z; }
        this.view.engine.invalidate();
    }

    update(dt) { return this.top ? this.top.update(dt) : false; }

    // Hit-test the pile's footprint (the whole slot, empty or not).
    hit(ray) {
        const y = 0.2 + (this.height || 0);
        if (Math.abs(ray.direction.y) < 1e-6) return null;
        const t = (y - ray.origin.y) / ray.direction.y;
        if (t <= 0) return null;
        const px = ray.origin.x + ray.direction.x * t - this.pose.x;
        const pz = ray.origin.z + ray.direction.z * t - this.pose.z;
        const c = Math.cos(this.pose.yaw), s = Math.sin(this.pose.yaw);
        const lx = c * px - s * pz, lz = s * px + c * pz;
        return Math.abs(lx) <= CARD_W / 2 + 0.4 && Math.abs(lz) <= CARD_H / 2 + 0.4 ? t : null;
    }

    dispose() {
        this.top?.dispose();
        this.view.cardLayer.remove(this.body);
        if (this.slot) { this.view.cardLayer.remove(this.slot); this.slot.geometry.dispose(); }
        if (this.title) { this.view.cardLayer.remove(this.title); this.title.material.map.dispose(); this.title.material.dispose(); }
        if (this.tag) { this.view.cardLayer.remove(this.tag); this.tag.material.dispose(); }
    }
}
