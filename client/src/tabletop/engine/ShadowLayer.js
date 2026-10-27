import * as THREE from 'three';
import { blobTexture, glowTexture } from './textures';

// Every card's soft shadow in one draw call, and every highlight glow in
// another. Slots are handed out per object; free slots are parked at scale 0.
export default class ShadowLayer {
    constructor(engine, { capacity = 1024, w = 6.3, h = 8.8 } = {}) {
        this.engine = engine;
        this.capacity = capacity;
        const geo = new THREE.PlaneGeometry(w * 1.6, h * 1.45);
        geo.rotateX(-Math.PI / 2);

        this.shadow = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({
            color: '#000', alphaMap: blobTexture(), transparent: true, depthWrite: false, opacity: 0.5,
        }), capacity);
        this.glow = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({
            color: '#fff', alphaMap: glowTexture(), transparent: true, depthWrite: false,
            blending: THREE.AdditiveBlending, toneMapped: false,
        }), capacity);
        this.glow.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
        for (const m of [this.shadow, this.glow]) {
            m.frustumCulled = false;
            m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
            m.count = capacity;
            m.renderOrder = 1;
            engine.scene.add(m);
        }
        this.glow.renderOrder = 3;
        this.free = [];
        for (let i = capacity - 1; i >= 0; i--) { this.free.push(i); this._park(i); }
        this._m = new THREE.Matrix4();
        this._q = new THREE.Quaternion();
        this._s = new THREE.Vector3();
        this._p = new THREE.Vector3();
        this._c = new THREE.Color();
        this._up = new THREE.Vector3(0, 1, 0);
    }

    alloc() { return this.free.length ? this.free.pop() : -1; }

    release(i) {
        if (i < 0) return;
        this._park(i);
        this.free.push(i);
    }

    _park(i) {
        const zero = new THREE.Matrix4().makeScale(0, 0, 0);
        this.shadow.setMatrixAt(i, zero);
        this.glow.setMatrixAt(i, zero);
        this.shadow.instanceMatrix.needsUpdate = true;
        this.glow.instanceMatrix.needsUpdate = true;
    }

    // x/z: card centre; lift: height above the felt; yaw: rotation;
    // glow: null or a THREE.Color-able value with strength 0..1.
    set(i, x, z, yaw, lift, glowColor, glowStrength, scale = 1) {
        if (i < 0) return;
        const spread = 1 + lift * 0.06;
        const off = lift * 0.35;
        // Shadow: sits on the felt, spreads and fades as the card rises.
        this._q.setFromAxisAngle(this._up, yaw);
        this._p.set(x + off * 0.3, 0.12, z + off);
        this._s.set(spread * scale, 1, spread * scale);
        this._m.compose(this._p, this._q, this._s);
        this.shadow.setMatrixAt(i, this._m);
        // Glow: right under the card.
        if (glowStrength > 0.01) {
            this._p.set(x, Math.max(0.13, lift - 0.04), z);
            this._s.set(scale, 1, scale);
            this._m.compose(this._p, this._q, this._s);
            this.glow.setMatrixAt(i, this._m);
            this._c.set(glowColor).multiplyScalar(glowStrength);
            this.glow.setColorAt(i, this._c);
        } else {
            this._m.makeScale(0, 0, 0);
            this.glow.setMatrixAt(i, this._m);
        }
        this.dirty = true;
    }

    flush() {
        if (!this.dirty) return;
        this.dirty = false;
        this.shadow.instanceMatrix.needsUpdate = true;
        this.glow.instanceMatrix.needsUpdate = true;
        if (this.glow.instanceColor) this.glow.instanceColor.needsUpdate = true;
    }
}
