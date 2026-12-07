/**
 * REDACT — web/src/engine/Skyline.ts
 *
 * A single, static, shadow-less distant-city silhouette that fills the empty
 * horizon beyond the playable deck. Two concentric merged rings of extruded
 * brutalist slabs read as atmospheric depth: a nearer, darker tonality and a
 * farther, hazier one. Because the scene fog is exponential and heavy, these
 * use unlit `MeshBasicMaterial` with `fog: false` so they hold a constant,
 * deliberate tonality instead of dissolving entirely — the effect is a pale
 * concrete horizon band, never a saturated skyline.
 *
 * LOCKED PALETTE ONLY — the tonality tracks the time-of-day fog colour so the
 * silhouette warms at dusk and cools at night without ever leaving the gray
 * palette.
 */

import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { mulberry32 } from "@shared/binary-schema";

const NEAR_RADIUS = 1380;
const FAR_RADIUS = 2260;
const SEED = 0x5c17_7e12;

interface RingSpec {
  radius: number;
  count: number;
  /** Base tonality of the ring's slabs (a neutral, low-value gray). */
  baseHex: number;
  minHeight: number;
  maxHeight: number;
}

const RINGS: readonly RingSpec[] = [
  { radius: NEAR_RADIUS, count: 64, baseHex: 0x131412, minHeight: 70, maxHeight: 250 },
  { radius: FAR_RADIUS, count: 92, baseHex: 0x1d1f1d, minHeight: 90, maxHeight: 330 },
];

export class Skyline {
  readonly group: THREE.Group;
  private readonly materials: THREE.MeshBasicMaterial[] = [];
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor() {
    this.group = new THREE.Group();
    this.group.name = "skyline";
    this.group.matrixAutoUpdate = false;

    const rng = mulberry32(SEED);

    for (const spec of RINGS) {
      const geos: THREE.BufferGeometry[] = [];
      const n = spec.count;
      for (let i = 0; i < n; i++) {
        const angle = (i / n) * Math.PI * 2 + (rng() - 0.5) * 0.06;
        const radius = spec.radius * (0.9 + rng() * 0.2);
        const w = 34 + rng() * 64;
        const d = 30 + rng() * 58;
        const h = spec.minHeight + rng() * (spec.maxHeight - spec.minHeight);
        const x = Math.cos(angle) * radius;
        const z = Math.sin(angle) * radius;

        const box = new THREE.BoxGeometry(w, h, d);
        box.rotateY(angle + (rng() - 0.5) * 0.25);
        box.translate(x, h / 2 - 4, z);
        geos.push(box);

        // Occasional doubled/spire massing for skyline interest.
        if (rng() > 0.72) {
          const sh = h * (1.1 + rng() * 0.5);
          const sw = w * (0.3 + rng() * 0.25);
          const spire = new THREE.BoxGeometry(sw, sh, sw * 0.8);
          spire.rotateY(angle);
          spire.translate(x, sh / 2 - 4, z);
          geos.push(spire);
        }
      }

      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      if (!merged) continue;

      const mat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(spec.baseHex),
        fog: false,
      });
      const mesh = new THREE.Mesh(merged, mat);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.group.add(mesh);
      this.materials.push(mat);
      this.disposables.push(merged, mat);
    }
  }

  /** Nudge the silhouette tonality toward the current atmosphere fog colour. */
  setAtmosphere(fogHex: number): void {
    const fog = new THREE.Color(fogHex);
    for (let i = 0; i < this.materials.length; i++) {
      // The nearer ring stays slightly darker, the farther one hazier.
      const lift = i === 0 ? -0.12 : 0.16;
      this.materials[i].color.copy(fog).offsetHSL(0, -0.1, lift * 0.5);
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.materials.length = 0;
    this.group.clear();
  }
}
