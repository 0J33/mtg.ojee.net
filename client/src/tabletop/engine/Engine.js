import * as THREE from 'three';

// The renderer and its loop. Nothing here knows about cards or magic.
//
// Frames are drawn on demand: anything that changes the picture calls
// invalidate(), and tickers (animations) return true while they still need
// frames. A table where nothing moves costs no GPU time at all.
export default class Engine {
    constructor(container, { maxDpr = 1.75 } = {}) {
        this.container = container;
        this.maxDpr = maxDpr;
        this.renderer = new THREE.WebGLRenderer({
            antialias: true,
            powerPreference: 'high-performance',
            alpha: false,
            stencil: false,
        });
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.0;
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
        this.renderer.domElement.className = 'tt-canvas';
        container.appendChild(this.renderer.domElement);

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(42, 1, 2, 4000);
        this.maxAnisotropy = this.renderer.capabilities.getMaxAnisotropy();

        this.tickers = new Set();
        this.afterRender = new Set();
        this._dirty = true;
        this._raf = 0;
        this._last = performance.now();
        this.size = { w: 1, h: 1 };
        this.stats = { frames: 0, fps: 0, lastFpsAt: performance.now(), drawCalls: 0 };

        this._loop = this._loop.bind(this);
        this._ro = new ResizeObserver(() => this.resize());
        this._ro.observe(container);
        this.resize();
        this._onVisibility = () => { if (!document.hidden) this.invalidate(); };
        document.addEventListener('visibilitychange', this._onVisibility);
        this._raf = requestAnimationFrame(this._loop);
    }

    resize() {
        const w = Math.max(1, this.container.clientWidth);
        const h = Math.max(1, this.container.clientHeight);
        this.size = { w, h };
        this.renderer.setSize(w, h, false);
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
        this.invalidate();
    }

    invalidate() { this._dirty = true; }

    // fn(dt, now) → true while it still wants frames.
    addTicker(fn) { this.tickers.add(fn); this.invalidate(); return () => this.tickers.delete(fn); }

    _loop(now) {
        this._raf = requestAnimationFrame(this._loop);
        const dt = Math.min(0.05, (now - this._last) / 1000);
        this._last = now;
        let busy = false;
        for (const t of this.tickers) if (t(dt, now)) busy = true;
        if (!busy && !this._dirty) return;
        this._dirty = false;
        this.renderer.render(this.scene, this.camera);
        for (const fn of this.afterRender) fn();
        const s = this.stats;
        s.frames++;
        s.drawCalls = this.renderer.info.render.calls;
        if (now - s.lastFpsAt > 1000) {
            s.fps = Math.round((s.frames * 1000) / (now - s.lastFpsAt));
            s.frames = 0;
            s.lastFpsAt = now;
        }
    }

    // Screen pixel → normalized device coords.
    ndc(clientX, clientY, out = new THREE.Vector2()) {
        const r = this.renderer.domElement.getBoundingClientRect();
        out.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
        return out;
    }

    // World point → CSS pixels relative to the canvas (z > 1 = behind camera).
    project(v, out = { x: 0, y: 0, visible: false }) {
        const p = _tmp.copy(v).project(this.camera);
        out.x = (p.x * 0.5 + 0.5) * this.size.w;
        out.y = (-p.y * 0.5 + 0.5) * this.size.h;
        out.visible = p.z < 1 && p.z > -1;
        return out;
    }

    dispose() {
        cancelAnimationFrame(this._raf);
        this._ro.disconnect();
        document.removeEventListener('visibilitychange', this._onVisibility);
        this.scene.traverse(o => {
            if (o.geometry) o.geometry.dispose();
            if (o.material) {
                const mats = Array.isArray(o.material) ? o.material : [o.material];
                for (const m of mats) m.dispose();
            }
        });
        this.renderer.dispose();
        this.renderer.domElement.remove();
    }
}

const _tmp = new THREE.Vector3();
