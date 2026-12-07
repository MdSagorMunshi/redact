/**
 * REDACT — web/src/engine/UrbanDeck.ts
 *
 * The stepped concrete ground deck that grounds the entire city: a tiled
 * paving-slab surface, scored expansion joints aligned to the parcel grid,
 * widened axial boulevard avenues, and rhythmic sodium-amber street bollards.
 *
 * LOCKED PALETTE ONLY. No floating boxes over a void — every monolith sits on
 * this deck.
 */

import * as THREE from "three";
import { mulberry32 } from "@shared/binary-schema";
import {
  BOULEVARD_EXTRA,
  CELL_STRIDE,
  PARCEL_SIZE,
  STREET_WIDTH,
  parcelWorldPosition,
} from "@shared/grid-layout";
import type { DeckTextureSet } from "./ConcreteTextures";

const DECK_TINT = 0x5a5a53;
const TARMAC = 0x36362f;
const JOINT = 0x242624;
const SODIUM = 0xd47e28;

const DECK_EXTENT = 4800;
const JOINT_GRID_RANGE = 22;
const BOLLARD_RANGE = 640;
const BOLLARD_SPACING = 42;

// Boulevard traffic.
const TRAFFIC_SEED = 0x7a1f_f1c3;
const TRAFFIC_SPAN = 620;
const TRAFFIC_LANE_OFFSET = 6;
const TRAFFIC_PER_LANE = 4;

/** A single AI-less vehicle looping along one boulevard lane. */
interface TrafficVehicle {
  /** Fixed world coord of the lane (X when travelling along Z, Z when along X). */
  lane: number;
  /** Travel axis: 1 = along Z, 0 = along X. */
  axis: 0 | 1;
  /** Position along the travel axis. */
  pos: number;
  /** Direction of travel (+1 / -1). */
  dir: number;
  /** Metres per second. */
  speed: number;
}

const QUAT_Z = new THREE.Quaternion();
const QUAT_X = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
const TMP_MATRIX = new THREE.Matrix4();
const TMP_POS = new THREE.Vector3();
const TMP_SCALE = new THREE.Vector3(1, 1, 1);

/** Centerline world X/Z of the widened boulevard between grid g-1 and g (g multiple of 6). */
function boulevardCenter(g: number): number {
  return (parcelWorldPosition(g - 1, 0).worldX + parcelWorldPosition(g, 0).worldX) / 2;
}

export class UrbanDeck {
  readonly group: THREE.Group;
  private readonly disposables: Array<{ dispose(): void }> = [];
  private readonly trafficVehicles: TrafficVehicle[] = [];
  private trafficBodies: THREE.InstancedMesh | null = null;
  private trafficLights: THREE.InstancedMesh | null = null;

  constructor(deckTextures: DeckTextureSet) {
    this.group = new THREE.Group();
    this.group.name = "urban-deck";

    this.group.add(this.buildBaseSlab(deckTextures));
    this.group.add(this.buildExpansionJoints());
    this.group.add(this.buildBoulevards());
    this.group.add(this.buildBollards());
    this.group.add(this.buildTraffic());
  }

  private buildBaseSlab(deckTextures: DeckTextureSet): THREE.Mesh {
    const geo = new THREE.PlaneGeometry(DECK_EXTENT, DECK_EXTENT, 1, 1);
    geo.rotateX(-Math.PI / 2);

    // Tile the slab texture so each paving slab is ~14m.
    const repeat = DECK_EXTENT / 56;
    deckTextures.map.repeat.set(repeat, repeat);
    deckTextures.bumpMap.repeat.set(repeat, repeat);
    deckTextures.roughnessMap.repeat.set(repeat, repeat);

    const mat = new THREE.MeshStandardMaterial({
      color: DECK_TINT,
      map: deckTextures.map,
      bumpMap: deckTextures.bumpMap,
      bumpScale: 0.05,
      roughnessMap: deckTextures.roughnessMap,
      roughness: 1.0,
      metalness: 0.0,
    });

    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.y = 0;
    mesh.receiveShadow = true;
    this.disposables.push(geo, mat);
    return mesh;
  }

  /** Crisp scored joint grid aligned to real parcel boundaries. */
  private buildExpansionJoints(): THREE.LineSegments {
    const positions: number[] = [];
    const extent = 720;

    for (let g = -JOINT_GRID_RANGE; g <= JOINT_GRID_RANGE; g++) {
      const x = parcelWorldPosition(g, 0).worldX;
      if (Math.abs(x) > extent) continue;
      positions.push(x, 0.02, -extent, x, 0.02, extent);
    }
    for (let g = -JOINT_GRID_RANGE; g <= JOINT_GRID_RANGE; g++) {
      const z = parcelWorldPosition(0, g).worldZ;
      if (Math.abs(z) > extent) continue;
      positions.push(-extent, 0.02, z, extent, 0.02, z);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    const mat = new THREE.LineBasicMaterial({ color: JOINT, transparent: true, opacity: 0.85 });
    const lines = new THREE.LineSegments(geo, mat);
    this.disposables.push(geo, mat);
    return lines;
  }

  /** Widened axial boulevard avenues (tarmac strips filling the 46m corridor). */
  private buildBoulevards(): THREE.Group {
    const group = new THREE.Group();
    group.name = "boulevards";
    const roadWidth = STREET_WIDTH + BOULEVARD_EXTRA + PARCEL_SIZE; // 46m corridor
    const span = DECK_EXTENT * 0.5;
    const mat = new THREE.MeshStandardMaterial({
      color: TARMAC,
      roughness: 0.97,
      metalness: 0.0,
    });
    this.disposables.push(mat);

    const kmax = Math.floor(span / (CELL_STRIDE * 6)) + 1;
    for (let k = -kmax; k <= kmax; k++) {
      if (k === 0) continue;
      const g = 6 * k;
      const c = boulevardCenter(g);
      if (Math.abs(c) > span) continue;

      // Vertical boulevard (constant X).
      const gx = new THREE.PlaneGeometry(roadWidth, DECK_EXTENT).rotateX(-Math.PI / 2);
      const mx = new THREE.Mesh(gx, mat);
      mx.position.set(c, 0.012, 0);
      mx.receiveShadow = true;
      group.add(mx);
      this.disposables.push(gx);

      // Horizontal boulevard (constant Z).
      const gz = new THREE.PlaneGeometry(DECK_EXTENT, roadWidth).rotateX(-Math.PI / 2);
      const mz = new THREE.Mesh(gz, mat);
      mz.position.set(0, 0.012, c);
      mz.receiveShadow = true;
      group.add(mz);
      this.disposables.push(gz);
    }
    return group;
  }

  /** Sodium-amber street bollards lining every boulevard edge. */
  private buildBollards(): THREE.InstancedMesh {
    const offsets: Array<[number, number]> = [];
    const kmax = Math.floor(BOLLARD_RANGE / (CELL_STRIDE * 6)) + 1;
    const edge = (STREET_WIDTH + BOULEVARD_EXTRA + PARCEL_SIZE) / 2 - 1.5;

    for (let k = -kmax; k <= kmax; k++) {
      if (k === 0) continue;
      const g = 6 * k;
      const c = boulevardCenter(g);
      if (Math.abs(c) > BOLLARD_RANGE) continue;
      for (let t = -BOLLARD_RANGE; t <= BOLLARD_RANGE; t += BOLLARD_SPACING) {
        offsets.push([c - edge, t]);
        offsets.push([c + edge, t]);
      }
    }
    for (let k = -kmax; k <= kmax; k++) {
      if (k === 0) continue;
      const g = 6 * k;
      const c = boulevardCenter(g);
      if (Math.abs(c) > BOLLARD_RANGE) continue;
      for (let t = -BOLLARD_RANGE; t <= BOLLARD_RANGE; t += BOLLARD_SPACING) {
        offsets.push([t, c - edge]);
        offsets.push([t, c + edge]);
      }
    }

    const geo = new THREE.BoxGeometry(0.5, 1.1, 0.5);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x2a1a08,
      emissive: new THREE.Color(SODIUM),
      emissiveIntensity: 1.6,
      roughness: 0.6,
      metalness: 0.0,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, offsets.length);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    const m = new THREE.Matrix4();
    for (let i = 0; i < offsets.length; i++) {
      m.makeTranslation(offsets[i][0], 0.55, offsets[i][1]);
      mesh.setMatrixAt(i, m);
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.disposables.push(geo, mat);
    return mesh;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.group.clear();
  }

  /** Sodium-amber ground traffic looping along every boulevard lane (2 draw calls). */
  private buildTraffic(): THREE.Group {
    const group = new THREE.Group();
    group.name = "traffic";

    const rng = mulberry32(TRAFFIC_SEED);
    const kmax = Math.floor(TRAFFIC_SPAN / (CELL_STRIDE * 6)) + 1;

    const addLane = (c: number, axis: 0 | 1, offset: number, dir: number): void => {
      for (let i = 0; i < TRAFFIC_PER_LANE; i++) {
        const spread = (i + rng()) / TRAFFIC_PER_LANE;
        this.trafficVehicles.push({
          lane: c + offset,
          axis,
          pos: -TRAFFIC_SPAN + spread * TRAFFIC_SPAN * 2,
          dir,
          speed: 13 + rng() * 11,
        });
      }
    };

    for (let k = -kmax; k <= kmax; k++) {
      if (k === 0) continue;
      const c = boulevardCenter(6 * k);
      if (Math.abs(c) > TRAFFIC_SPAN) continue;
      // Vertical boulevard (constant X → travel along Z).
      addLane(c, 1, -TRAFFIC_LANE_OFFSET, 1);
      addLane(c, 1, TRAFFIC_LANE_OFFSET, -1);
      // Horizontal boulevard (constant Z → travel along X).
      addLane(c, 0, -TRAFFIC_LANE_OFFSET, 1);
      addLane(c, 0, TRAFFIC_LANE_OFFSET, -1);
    }

    const count = Math.max(1, this.trafficVehicles.length);

    const bodyGeo = new THREE.BoxGeometry(2.2, 1.0, 5.0).translate(0, 0.5, 0);
    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0x1c1d1b,
      roughness: 0.7,
      metalness: 0.1,
    });
    const lightGeo = new THREE.BoxGeometry(1.9, 0.22, 4.6).translate(0, 0.72, 0);
    const lightMat = new THREE.MeshStandardMaterial({
      color: 0x2a1a08,
      emissive: new THREE.Color(SODIUM),
      emissiveIntensity: 2.4,
      roughness: 0.5,
      metalness: 0.0,
    });

    const bodies = new THREE.InstancedMesh(bodyGeo, bodyMat, count);
    const lights = new THREE.InstancedMesh(lightGeo, lightMat, count);
    for (const mesh of [bodies, lights]) {
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.frustumCulled = false;
      group.add(mesh);
    }

    this.trafficBodies = bodies;
    this.trafficLights = lights;
    this.disposables.push(bodyGeo, bodyMat, lightGeo, lightMat);

    this.layoutTraffic();
    return group;
  }

  /** Rewrite every instance matrix from the current vehicle positions. */
  private layoutTraffic(): void {
    const bodies = this.trafficBodies;
    const lights = this.trafficLights;
    if (!bodies || !lights) return;

    const n = this.trafficVehicles.length;
    for (let i = 0; i < n; i++) {
      const v = this.trafficVehicles[i];
      if (v.axis === 1) TMP_POS.set(v.lane, 0.05, v.pos);
      else TMP_POS.set(v.pos, 0.05, v.lane);
      TMP_MATRIX.compose(TMP_POS, v.axis === 1 ? QUAT_Z : QUAT_X, TMP_SCALE);
      bodies.setMatrixAt(i, TMP_MATRIX);
      lights.setMatrixAt(i, TMP_MATRIX);
    }
    bodies.count = n;
    lights.count = n;
    bodies.instanceMatrix.needsUpdate = true;
    lights.instanceMatrix.needsUpdate = true;
  }

  /** Advance the traffic loop; called once per frame from the engine. */
  updateTraffic(dt: number): void {
    if (this.trafficVehicles.length === 0) return;
    const span = TRAFFIC_SPAN * 2;
    for (const v of this.trafficVehicles) {
      v.pos += v.dir * v.speed * dt;
      if (v.pos > TRAFFIC_SPAN) v.pos -= span;
      else if (v.pos < -TRAFFIC_SPAN) v.pos += span;
    }
    this.layoutTraffic();
  }
}
