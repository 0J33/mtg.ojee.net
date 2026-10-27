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
    // pose in world space, backTex for the owner's sleeve.
    set({ top, count, x, z, yaw, backTex, owner, showCount = true }) {
        this.count = count;
        this.pose = { x, z, yaw };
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
        if (this.tag) { this.view.cardLayer.remove(this.tag); this.tag.material.dispose(); }
    }
}
