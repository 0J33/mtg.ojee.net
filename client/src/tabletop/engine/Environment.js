import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { feltTexture, woodTexture, floorTexture } from './textures';

// The room: a table whose outline is a circle or a rounded rectangle, a
// dark floor far below, warm light from above. Rebuilt only when the table
// shape changes (a player joins or leaves before the game starts).
export default class Environment {
    constructor(engine) {
        this.engine = engine;
        const { scene, renderer } = engine;
        scene.background = new THREE.Color('#0b0a09');
        scene.fog = new THREE.Fog('#0b0a09', 420, 1400);

        const pmrem = new THREE.PMREMGenerator(renderer);
        const env = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
        scene.environment = env;
        scene.environmentIntensity = 0.32;
        pmrem.dispose();

        this.hemi = new THREE.HemisphereLight('#ffe9cc', '#1a120c', 0.55);
        scene.add(this.hemi);
        this.key = new THREE.SpotLight('#ffdcb0', 5.2, 0, Math.PI / 3.2, 0.7, 0);
        this.key.position.set(0, 420, 40);
        this.key.target.position.set(0, 0, 0);
        scene.add(this.key, this.key.target);

        this.tex = { felt: feltTexture(), wood: woodTexture(), floor: floorTexture() };
        this.group = new THREE.Group();
        scene.add(this.group);

        const floorMat = new THREE.MeshStandardMaterial({ map: this.tex.floor, roughness: 0.9, metalness: 0 });
        this.tex.floor.repeat.set(30, 30);
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000), floorMat);
        floor.rotation.x = -Math.PI / 2;
        floor.position.y = -76;
        scene.add(floor);
        this.shapeKey = null;
    }

    setTable(shape) {
        const key = JSON.stringify(shape);
        if (key === this.shapeKey) return;
        this.shapeKey = key;
        for (const c of [...this.group.children]) {
            this.group.remove(c);
            c.geometry?.dispose();
        }
        const rimW = 9;
        const inner = outline(shape, 0);
        const outer = outline(shape, rimW);

        // Felt.
        const feltGeo = new THREE.ShapeGeometry(inner, 96);
        planarUv(feltGeo, 60);
        this.tex.felt.repeat.set(1, 1);
        const felt = new THREE.Mesh(feltGeo, new THREE.MeshStandardMaterial({
            map: this.tex.felt, roughness: 0.97, metalness: 0, color: '#c8d6cc',
        }));
        felt.rotation.x = -Math.PI / 2;
        felt.name = 'felt';
        this.group.add(felt);

        // Wood rim, slightly raised, rounded over.
        const ring = outer.clone();
        ring.holes.push(new THREE.Path(inner.getPoints(96)));
        const rimGeo = new THREE.ExtrudeGeometry(ring, {
            depth: 2.2, bevelEnabled: true, bevelThickness: 1.2, bevelSize: 1.2, bevelSegments: 3, curveSegments: 96,
        });
        planarUv(rimGeo, 120);
        const woodMat = new THREE.MeshStandardMaterial({ map: this.tex.wood, roughness: 0.55, metalness: 0.05, color: '#b08868' });
        const rim = new THREE.Mesh(rimGeo, woodMat);
        rim.rotation.x = -Math.PI / 2;
        rim.position.y = -0.8;
        this.group.add(rim);

        // Apron below the rim, and a pedestal to the floor.
        const apronGeo = new THREE.ExtrudeGeometry(outline(shape, rimW - 2), { depth: 9, bevelEnabled: false, curveSegments: 96 });
        planarUv(apronGeo, 120);
        const apron = new THREE.Mesh(apronGeo, new THREE.MeshStandardMaterial({ map: this.tex.wood, roughness: 0.7, color: '#6e5240' }));
        apron.rotation.x = Math.PI / 2;
        apron.position.y = -0.6;
        this.group.add(apron);
        const size = shape.kind === 'round' ? shape.r : Math.min(shape.w, shape.d) / 2;
        const ped = new THREE.Mesh(
            new THREE.CylinderGeometry(size * 0.18, size * 0.32, 66, 48),
            new THREE.MeshStandardMaterial({ color: '#2a1d14', roughness: 0.6 }),
        );
        ped.position.y = -42;
        this.group.add(ped);

        const radius = shape.kind === 'round' ? shape.r : Math.hypot(shape.w, shape.d) / 2;
        this.key.angle = Math.min(1.2, Math.atan((radius * 1.25) / 420));
        this.engine.invalidate();
        return radius;
    }
}

function outline(shape, grow) {
    const s = new THREE.Shape();
    if (shape.kind === 'round') {
        s.absarc(0, 0, shape.r + grow, 0, Math.PI * 2, false);
        return s;
    }
    const w = shape.w / 2 + grow, d = shape.d / 2 + grow, r = Math.min(26 + grow, w);
    s.moveTo(-w + r, -d);
    s.lineTo(w - r, -d); s.quadraticCurveTo(w, -d, w, -d + r);
    s.lineTo(w, d - r); s.quadraticCurveTo(w, d, w - r, d);
    s.lineTo(-w + r, d); s.quadraticCurveTo(-w, d, -w, d - r);
    s.lineTo(-w, -d + r); s.quadraticCurveTo(-w, -d, -w + r, -d);
    return s;
}

// World-space planar UVs (shape geometry UVs are raw coordinates).
function planarUv(geo, cm) {
    const pos = geo.attributes.position, uv = geo.attributes.uv;
    for (let i = 0; i < pos.count; i++) uv.setXY(i, pos.getX(i) / cm, pos.getY(i) / cm);
    uv.needsUpdate = true;
}
