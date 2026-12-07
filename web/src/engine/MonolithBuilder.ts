/**
 * REDACT — web/src/engine/MonolithBuilder.ts
 *
 * Constructs all 8 composed, multi-volume brutalist archetypes from the 24-byte
 * record. Every monolith is assembled from a podium/plinth + primary massing +
 * stepped/cantilevered tiers + facade detailing + rooftop penthouse/antenna and
 * an optional recessed sodium-amber slit — NEVER a single BoxGeometry.
 *
 * Static committed monoliths are grouped into 8x8 sectors and merged by shared
 * material bucket (Concrete shades 0..3, Dark Basalt Core, Sodium-Amber) via
 * `mergeGeometries`, keeping draw calls low. Every merged vertex carries a
 * per-vertex `aMonumentId` attribute, consumed by an `onBeforeCompile` uniform
 * `uEraLimit` hook so the era scrubber is an O(1) uniform update with zero
 * geometry rebuilds.
 */

import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import {
  beaconParts,
  footprintFactors,
  heightMetersFromClass,
  materialToneParts,
  mulberry32,
  rotationQuarterRadians,
  tierAndCantileverParts,
} from "@shared/binary-schema";
import { PARCEL_SIZE, getParcelCoords } from "@shared/grid-layout";
import type { LedgerRecord } from "@shared/protocol";
import type { ConcreteTextureSet } from "./ConcreteTextures";

/** Material buckets: 0..3 concrete shades, 4 dark basalt core, 5 sodium-amber emissive. */
type BucketKey = 0 | 1 | 2 | 3 | 4 | 5;

const BASALT: BucketKey = 4;
const AMBER: BucketKey = 5;

const CONCRETE_SHADES = [0x4e4d49, 0x696863, 0x817f78, 0x96938b] as const;
const BASALT_HEX = 0x232422;
const SODIUM_HEX = 0xd47e28;

interface Part {
  bucket: BucketKey;
  geo: THREE.BufferGeometry;
}

export interface SectorBuildResult {
  group: THREE.Group;
  /** `"gx,gz"` -> monumentId for every monolith in this sector. */
  parcelIds: Map<string, number>;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function box(
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
): THREE.BufferGeometry {
  return new THREE.BoxGeometry(w, h, d).translate(x, y, z);
}

function octa(
  rTop: number,
  rBot: number,
  h: number,
  x: number,
  y: number,
  z: number,
): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(rTop, rBot, h, 8);
  g.rotateY(Math.PI / 8);
  g.translate(x, y, z);
  return g;
}

/**
 * Attaches the per-vertex shader attributes every bucket material depends on:
 *   - `aMonumentId` — the owning monument id (era cull + raycast picking).
 *   - `aBase`       — the monument's world base pivot, so the assembly sweep can
 *                     scale a monument up about its OWN footings rather than
 *                     collapsing it toward the world origin.
 */
function addMonumentAttrs(
  geo: THREE.BufferGeometry,
  monumentId: number,
  baseX: number,
  baseY: number,
  baseZ: number,
): void {
  const count = geo.getAttribute("position").count;
  const ids = new Float32Array(count);
  ids.fill(monumentId);
  geo.setAttribute("aMonumentId", new THREE.BufferAttribute(ids, 1));
  const base = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    base[i * 3] = baseX;
    base[i * 3 + 1] = baseY;
    base[i * 3 + 2] = baseZ;
  }
  geo.setAttribute("aBase", new THREE.BufferAttribute(base, 3));
}

export interface MonolithBuilderOptions {
  textures: ConcreteTextureSet;
  /** UV tile repeat for the concrete maps (default 1.4). */
  textureRepeat?: number;
}

export class MonolithBuilder {
  /** Index by BucketKey: 0..3 concrete shades, 4 basalt, 5 amber. */
  readonly materials: readonly THREE.MeshStandardMaterial[];
  private readonly eraUniform = { value: 1e9 };
  private readonly timeUniform = { value: 0 };
  private readonly buildFrontUniform = { value: 0 };
  private readonly buildWindowUniform = { value: 2 };

  constructor(opts: MonolithBuilderOptions) {
    const { textures } = opts;
    const repeat = opts.textureRepeat ?? 1.4;
    textures.map.repeat.set(repeat, repeat);
    textures.bumpMap.repeat.set(repeat, repeat);
    textures.roughnessMap.repeat.set(repeat, repeat);

    const concrete = CONCRETE_SHADES.map(
      (hex) =>
        new THREE.MeshStandardMaterial({
          color: new THREE.Color(hex),
          map: textures.map,
          bumpMap: textures.bumpMap,
          bumpScale: 0.035,
          roughnessMap: textures.roughnessMap,
          roughness: 1.0,
          metalness: 0.0,
        }),
    );

    const basalt = new THREE.MeshStandardMaterial({
      color: new THREE.Color(BASALT_HEX),
      bumpMap: textures.bumpMap,
      bumpScale: 0.02,
      roughnessMap: textures.roughnessMap,
      roughness: 0.95,
      metalness: 0.0,
    });

    const amber = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0x2a1a08),
      emissive: new THREE.Color(SODIUM_HEX),
      emissiveIntensity: 2.1,
      roughness: 0.5,
      metalness: 0.0,
    });

    this.materials = [...concrete, basalt, amber];
    for (let i = 0; i < this.materials.length; i++) {
      this.applyEraHook(this.materials[i], i === AMBER);
    }
  }

  /**
   * Installs the shared shader hook every bucket material reads:
   *   - era cull + progressive assembly sweep (single uniform each, O(1));
   *   - for the amber emissive bucket only, `uTime`-driven sodium flicker + a
   *     slow aviation-beacon blink keyed off the owning monument id.
   */
  private applyEraHook(material: THREE.MeshStandardMaterial, animateEmissive: boolean): void {
    const era = this.eraUniform;
    const time = this.timeUniform;
    const front = this.buildFrontUniform;
    const window = this.buildWindowUniform;

    material.onBeforeCompile = (shader) => {
      shader.uniforms.uEraLimit = era;
      shader.uniforms.uBuildFront = front;
      shader.uniforms.uBuildWindow = window;

      shader.vertexShader =
        "attribute float aMonumentId;\n" +
        "attribute vec3 aBase;\n" +
        "uniform float uEraLimit;\n" +
        "uniform float uBuildFront;\n" +
        "uniform float uBuildWindow;\n" +
        "varying float vMonumentId;\n" +
        shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\n" +
          "  float vAlive = step(aMonumentId, uEraLimit);\n" +
          "  float vBuild = smoothstep(aMonumentId - uBuildWindow, aMonumentId, uBuildFront);\n" +
          "  float vVis = vAlive * clamp(vBuild, 0.0, 1.0);\n" +
          "  transformed = aBase + (transformed - aBase) * vVis;\n" +
          "  vMonumentId = aMonumentId;",
      );

      if (animateEmissive) {
        shader.uniforms.uTime = time;
        shader.fragmentShader =
          "uniform float uTime;\nvarying float vMonumentId;\n" + shader.fragmentShader;
        shader.fragmentShader = shader.fragmentShader.replace(
          "#include <emissivemap_fragment>",
          "#include <emissivemap_fragment>\n" +
            "  float vFlick = 0.84 + 0.16 * sin(uTime * 2.3 + vMonumentId * 0.7);\n" +
            "  float vBlink = pow(max(0.0, sin(uTime * 1.1 + vMonumentId * 0.31)), 12.0);\n" +
            "  totalEmissiveRadiance *= vFlick + vBlink * 0.85;",
        );
      }
    };
    material.customProgramCacheKey = () =>
      animateEmissive ? "redact-era-amber-v2" : "redact-era-v2";
  }

  /** O(1) era scrub: every bucket material reads the same uniform object. */
  setEraLimit(limit: number): void {
    this.eraUniform.value = Math.max(0, limit);
  }

  /** Global animation clock driving the sodium flicker / beacon blink. */
  setTime(seconds: number): void {
    this.timeUniform.value = seconds;
  }

  /** Animated build-front (in monument-id units) for the assembly sweep. */
  setBuildFront(front: number): void {
    this.buildFrontUniform.value = front;
  }

  /** Width of the assembly fade band, in monument-id units. */
  setBuildWindow(window: number): void {
    this.buildWindowUniform.value = Math.max(0.5, window);
  }

  // -------------------------------------------------------------------------
  // Sector assembly
  // -------------------------------------------------------------------------

  buildSector(records: LedgerRecord[]): SectorBuildResult {
    const buckets: THREE.BufferGeometry[][] = [[], [], [], [], [], []];
    const parcelIds = new Map<string, number>();

    for (const rec of records) {
      const coords = getParcelCoords(rec.monumentId);
      parcelIds.set(`${coords.gx},${coords.gz}`, rec.monumentId);
      const parts = this.buildParts(rec);
      for (const p of parts) {
        p.geo.translate(coords.worldX, 0, coords.worldZ);
        addMonumentAttrs(p.geo, rec.monumentId, coords.worldX, 0, coords.worldZ);
        buckets[p.bucket].push(p.geo);
      }
    }

    const group = new THREE.Group();
    group.name = `sector:${records.length}`;
    for (let b = 0 as BucketKey; b < 6; b = (b + 1) as BucketKey) {
      const geos = buckets[b];
      if (geos.length === 0) continue;
      const merged = mergeGeometries(geos, false);
      for (const g of geos) g.dispose();
      if (!merged) continue;
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, this.materials[b]);
      mesh.castShadow = b !== AMBER;
      mesh.receiveShadow = true;
      mesh.name = `bucket:${b}`;
      group.add(mesh);
    }
    return { group, parcelIds };
  }

  /** Live-spawning monolith kept as an individual (un-merged) group at local origin. */
  buildLiveMonolith(record: LedgerRecord): THREE.Group {
    const group = new THREE.Group();
    group.name = `live:${record.monumentId}`;
    group.userData.monumentId = record.monumentId;
    const parts = this.buildParts(record);
    for (const p of parts) {
      // Live risers animate via their own group transform, so they carry the
      // neutral attributes: id 0 (immune to the era cull) and a zero pivot.
      addMonumentAttrs(p.geo, 0, 0, 0, 0);
      const mesh = new THREE.Mesh(p.geo, this.materials[p.bucket]);
      mesh.castShadow = p.bucket !== AMBER;
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    return group;
  }

  dispose(): void {
    for (const m of this.materials) m.dispose();
  }

  // -------------------------------------------------------------------------
  // Archetype dispatch
  // -------------------------------------------------------------------------

  private buildParts(rec: LedgerRecord): Part[] {
    const h = heightMetersFromClass(rec.heightClass);
    const fp = footprintFactors(rec.footprintRatio);
    const fw = fp.width * PARCEL_SIZE;
    const fd = fp.depth * PARCEL_SIZE;
    const tc = tierAndCantileverParts(rec.tierAndCantilever);
    const mt = materialToneParts(rec.materialTone);
    const beacon = beaconParts(rec.beaconProfile);
    const rng = mulberry32(rec.geometrySeed >>> 0);
    const shade = clamp(mt.shadeIndex, 0, 3) as BucketKey;

    const parts: Part[] = [];
    switch (rec.archetype) {
      case 0:
        this.buildZiggurat(parts, fw, fd, h, tc, shade, rng);
        break;
      case 1:
        this.buildCantilever(parts, fw, fd, h, tc, shade, rng);
        break;
      case 2:
        this.buildBriseSoleil(parts, fw, fd, h, tc, shade, rng);
        break;
      case 3:
        this.buildTwinCore(parts, fw, fd, h, tc, shade, rng);
        break;
      case 4:
        this.buildBunker(parts, fw, fd, h, tc, shade, rng);
        break;
      case 5:
        this.buildSilo(parts, fw, fd, h, tc, shade, rng);
        break;
      case 6:
        this.buildWaffle(parts, fw, fd, h, tc, shade, rng);
        break;
      default:
        this.buildObelisk(parts, fw, fd, h, tc, shade, rng);
        break;
    }

    if (beacon.mode !== 0) {
      this.addBeacon(parts, fw, fd, h, beacon.mode, beacon.pulsePhase);
    }

    const rot = rotationQuarterRadians(rec.rotationQuarter);
    if (rot !== 0) {
      for (const p of parts) p.geo.rotateY(rot);
    }
    return parts;
  }

  private put(parts: Part[], bucket: BucketKey, geo: THREE.BufferGeometry): void {
    parts.push({ bucket, geo });
  }

  // -------------------------------------------------------------------------
  // Archetype 0 — Stepped Ziggurat
  // -------------------------------------------------------------------------
  private buildZiggurat(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    tc: ReturnType<typeof tierAndCantileverParts>,
    shade: BucketKey,
    rng: () => number,
  ): void {
    const podiumH = clamp(h * 0.05, 1.6, 3.5);
    this.put(parts, shade, box(fw * 1.06, podiumH, fd * 1.06, 0, podiumH / 2, 0));

    const tiers = clamp(tc.tierCount, 3, 5);
    const remain = Math.max(4, h - podiumH);
    const tierH = remain / tiers;
    let y = podiumH;
    let w = fw * 0.96;
    let d = fd * 0.96;

    for (let i = 0; i < tiers; i++) {
      // Cornice slab (stepped overhang).
      this.put(parts, shade, box(w * 1.06, 0.6, d * 1.06, 0, y + 0.3, 0));
      // Massing, with slight asymmetric drift per tier.
      const ox = (rng() - 0.5) * fw * 0.05;
      const oz = (rng() - 0.5) * fd * 0.05;
      const bodyH = Math.max(0.6, tierH - 0.6);
      this.put(parts, shade, box(w, bodyH, d, ox, y + 0.6 + bodyH / 2, oz));
      y += tierH;
      w = Math.max(fw * 0.3, w * 0.86);
      d = Math.max(fd * 0.3, d * 0.86);
    }

    // Heavy recessed penthouse crown.
    this.put(parts, BASALT, box(w * 1.0, 2.4, d * 1.0, 0, y + 1.2, 0));
    this.put(parts, shade, box(w * 0.62, 1.6, d * 0.62, 0, y + 2.4 + 0.8, 0));
    this.put(parts, shade, box(0.4, 5, 0.4, 0, y + 2.4 + 1.6 + 2.5, 0));
  }

  // -------------------------------------------------------------------------
  // Archetype 1 — Cantilevered Slab
  // -------------------------------------------------------------------------
  private buildCantilever(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    tc: ReturnType<typeof tierAndCantileverParts>,
    shade: BucketKey,
    rng: () => number,
  ): void {
    const podiumH = clamp(h * 0.04, 1.4, 3);
    this.put(parts, shade, box(fw * 1.05, podiumH, fd * 1.05, 0, podiumH / 2, 0));

    // Central elevator core with concrete shear walls flanking a dark recess.
    const coreW = fw * 0.7;
    const coreD = fd * 0.55;
    this.put(parts, BASALT, box(coreW * 0.8, h, coreD * 0.8, 0, h / 2, 0));
    this.put(parts, shade, box(coreW * 0.22, h, coreD, -coreW * 0.5, h / 2, 0));
    this.put(parts, shade, box(coreW * 0.22, h, coreD, coreW * 0.5, h / 2, 0));

    const dirs: Array<[number, number]> = [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ];
    const [dx, dz] = dirs[clamp(tc.cantileverDirection, 0, 3)];
    const over = (0.4 + tc.overhangIntensity * 0.24) * fw;
    const blocks = clamp(tc.tierCount, 1, 2);

    for (let i = 0; i < blocks; i++) {
      const by = h * (0.48 + i * 0.24);
      const bh = h * 0.24;
      const bw = fw * (1.18 + i * 0.12 + rng() * 0.05);
      const bd = fd * 0.72;
      const k = 1 - i * 0.32;
      const ox = dx * over * k;
      const oz = dz * over * k;
      this.put(parts, shade, box(bw, bh, bd, ox, by, oz));
      // Dark soffit slab under each overhang.
      this.put(parts, BASALT, box(bw * 0.98, 0.3, bd * 0.98, ox, by - bh / 2 + 0.15, oz));
    }

    this.put(parts, shade, box(fw * 0.9, 0.8, fd * 0.8, 0, h + 0.4, 0));
    this.put(parts, BASALT, box(fw * 0.5, 2.2, fd * 0.5, 0, h + 1.9, 0));
    this.put(parts, shade, box(0.4, 5, 0.4, 0, h + 4.7, 0));
  }

  // -------------------------------------------------------------------------
  // Archetype 2 — Brise-Soleil Ribbed Tower
  // -------------------------------------------------------------------------
  private buildBriseSoleil(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    tc: ReturnType<typeof tierAndCantileverParts>,
    shade: BucketKey,
    rng: () => number,
  ): void {
    const podiumH = clamp(h * 0.045, 1.6, 3.2);
    this.put(parts, shade, box(fw * 1.06, podiumH, fd * 1.06, 0, podiumH / 2, 0));
    // Recessed dark basalt core.
    this.put(parts, BASALT, box(fw * 0.7, h, fd * 0.7, 0, h / 2, 0));

    const finDepth = fw * 0.09;
    const finCount = clamp(3 + tc.tierCount, 4, 9);
    const halfW = fw * 0.35;
    const halfD = fd * 0.35;
    const spanW = fw * 0.7;
    const spanD = fd * 0.7;
    for (let i = 0; i < finCount; i++) {
      const t = (i + 0.5) / finCount - 0.5;
      const zp = t * spanD;
      const xp = t * spanW;
      // +/-X facades.
      this.put(parts, shade, box(finDepth, h, (spanD / finCount) * 0.5, halfW, h / 2, zp));
      this.put(parts, shade, box(finDepth, h, (spanD / finCount) * 0.5, -halfW, h / 2, zp));
      // +/-Z facades.
      this.put(parts, shade, box((spanW / finCount) * 0.5, h, finDepth, xp, h / 2, halfD));
      this.put(parts, shade, box((spanW / finCount) * 0.5, h, finDepth, xp, h / 2, -halfD));
    }

    // Heavy top & bottom concrete lintel slabs.
    this.put(parts, shade, box(fw * 1.12, 1.0, fd * 1.12, 0, podiumH + 0.5, 0));
    this.put(parts, shade, box(fw * 1.12, 1.2, fd * 1.12, 0, h + 0.6, 0));

    // Rooftop mechanical penthouse + antenna.
    const ph = 2 + rng();
    this.put(parts, BASALT, box(fw * 0.5, ph, fd * 0.5, 0, h + 1.2 + ph / 2, 0));
    this.put(parts, shade, box(0.4, 5, 0.4, 0, h + 1.2 + ph + 2.5, 0));
  }

  // -------------------------------------------------------------------------
  // Archetype 3 — Twin-Core Skybridge
  // -------------------------------------------------------------------------
  private buildTwinCore(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    tc: ReturnType<typeof tierAndCantileverParts>,
    shade: BucketKey,
    rng: () => number,
  ): void {
    const podiumH = clamp(h * 0.04, 1.4, 3);
    this.put(parts, shade, box(fw * 1.04, podiumH, fd * 0.95, 0, podiumH / 2, 0));

    const towerW = fw * 0.32;
    const towerD = fd * 0.62;
    const offX = fw * 0.27;
    for (const sgn of [-1, 1]) {
      this.put(parts, shade, box(towerW, h, towerD, sgn * offX, h / 2, 0));
      // Dark recessed elevator core inside each tower.
      this.put(parts, BASALT, box(towerW * 0.5, h * 0.9, towerD * 0.5, sgn * offX, h * 0.45, 0));
      // Stepped setbacks widen with tier count.
      const sb = clamp(tc.tierCount, 1, 4);
      this.put(
        parts,
        shade,
        box(towerW * 1.08, 0.7, towerD * 1.08, sgn * offX, h * (0.3 + sb * 0.05), 0),
      );
    }

    // Skybridge at 55%..75% elevation.
    const bridgeY = h * (0.55 + rng() * 0.2);
    const bridgeH = Math.max(4, h * 0.12);
    this.put(parts, shade, box(offX * 2 + towerW, bridgeH, towerD * 0.9, 0, bridgeY, 0));
    // Narrow slit openings (dark band wrapping the bridge).
    this.put(
      parts,
      BASALT,
      box(offX * 2 + towerW + 0.2, bridgeH * 0.24, towerD * 0.9 + 0.2, 0, bridgeY, 0),
    );

    // Rooftop caps + penthouses + antenna.
    for (const sgn of [-1, 1]) {
      this.put(parts, shade, box(towerW * 1.12, 0.7, towerD * 1.12, sgn * offX, h + 0.35, 0));
      this.put(parts, BASALT, box(towerW * 0.72, 2, towerD * 0.72, sgn * offX, h + 1.7, 0));
    }
    this.put(parts, shade, box(0.35, 5, 0.35, offX, h + 2.7 + 2.5, 0));
  }

  // -------------------------------------------------------------------------
  // Archetype 4 — Bunker Bastion
  // -------------------------------------------------------------------------
  private buildBunker(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    tc: ReturnType<typeof tierAndCantileverParts>,
    shade: BucketKey,
    rng: () => number,
  ): void {
    const podiumH = clamp(h * 0.06, 1.6, 3);
    this.put(parts, shade, box(fw * 1.14, podiumH, fd * 1.14, 0, podiumH / 2, 0));

    const bodyH = h * 0.82;
    const bodyY = podiumH + bodyH / 2;
    this.put(parts, shade, box(fw, bodyH, fd, 0, bodyY, 0));
    // Stepped upper cap.
    this.put(parts, shade, box(fw * 0.86, h * 0.12, fd * 0.86, 0, podiumH + bodyH + h * 0.06, 0));

    // Angled/stepped concrete buttresses along +/-X.
    const steps = clamp(tc.tierCount, 2, 4);
    for (const sgn of [-1, 1]) {
      for (let i = 0; i < steps; i++) {
        const bw = fw * (0.16 - i * 0.03);
        const bh = h * (0.55 - i * 0.11);
        this.put(parts, shade, box(bw, bh, fd * (0.86 - i * 0.1), sgn * (fw * 0.5 + bw / 2), bh / 2, 0));
      }
    }
    // Buttresses along +/-Z.
    for (const sgn of [-1, 1]) {
      for (let i = 0; i < steps; i++) {
        const bd = fd * (0.16 - i * 0.03);
        const bh = h * (0.5 - i * 0.1);
        this.put(parts, shade, box(fw * (0.86 - i * 0.1), bh, bd, 0, bh / 2, sgn * (fd * 0.5 + bd / 2)));
      }
    }

    // Rooftop penthouse + antenna.
    const ph = 1.8 + rng();
    this.put(parts, BASALT, box(fw * 0.5, ph, fd * 0.5, 0, podiumH + bodyH + h * 0.12 + ph / 2, 0));
    this.put(parts, shade, box(0.4, 4.5, 0.4, 0, podiumH + bodyH + h * 0.12 + ph + 2.25, 0));
  }

  // -------------------------------------------------------------------------
  // Archetype 5 — Faceted Concrete Silo
  // -------------------------------------------------------------------------
  private buildSilo(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    tc: ReturnType<typeof tierAndCantileverParts>,
    shade: BucketKey,
    rng: () => number,
  ): void {
    const podiumH = clamp(h * 0.04, 1.4, 3);
    // Stepped square plinth.
    this.put(parts, shade, box(fw * 1.16, podiumH, fd * 1.16, 0, podiumH / 2, 0));
    this.put(parts, shade, box(fw * 1.0, podiumH * 0.6, fd * 1.0, 0, podiumH * 1.3, 0));

    const baseY = podiumH * 1.6;
    const drumH = Math.max(6, h - baseY);
    const R = Math.min(fw, fd) * 0.45;

    // 12-sided fluted concrete drum.
    const drum = new THREE.CylinderGeometry(R, R, drumH, 12);
    drum.translate(0, baseY + drumH / 2, 0);
    this.put(parts, shade, drum);

    // Fluting ribs around the drum (count varies with tier count).
    const ribs = clamp(3 + tc.tierCount, 4, 9);
    for (let i = 0; i < ribs; i++) {
      const a = (i / ribs) * Math.PI * 2;
      const rx = Math.cos(a) * R;
      const rz = Math.sin(a) * R;
      this.put(parts, shade, box(0.6, drumH * 0.96, 0.6, rx, baseY + drumH / 2, rz));
    }

    // Two sharp rectangular stairwell cores flanking the drum.
    for (const sgn of [-1, 1]) {
      this.put(parts, BASALT, box(fw * 0.16, drumH * 0.9, fd * 0.22, sgn * (R + fw * 0.13), baseY + drumH * 0.45, 0));
    }

    // Heavy circular rooftop parapet ring + recessed cap.
    const ring = new THREE.CylinderGeometry(R * 1.08, R * 1.08, 1.4, 12);
    ring.translate(0, baseY + drumH + 0.7, 0);
    this.put(parts, shade, ring);
    const cap = new THREE.CylinderGeometry(R * 0.9, R * 0.9, 0.6, 12);
    cap.translate(0, baseY + drumH + 1.5, 0);
    this.put(parts, BASALT, cap);

    this.put(parts, shade, box(0.35, 5, 0.35, 0, baseY + drumH + 1.8 + 2.5 + rng() * 0.5, 0));
  }

  // -------------------------------------------------------------------------
  // Archetype 6 — Waffle Megablock
  // -------------------------------------------------------------------------
  private buildWaffle(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    tc: ReturnType<typeof tierAndCantileverParts>,
    shade: BucketKey,
    rng: () => number,
  ): void {
    const podiumH = clamp(h * 0.045, 1.5, 3);
    this.put(parts, shade, box(fw * 1.08, podiumH, fd * 1.08, 0, podiumH / 2, 0));

    const bodyH = h;
    // Dark recessed shadow bays behind the exo-frame.
    this.put(parts, BASALT, box(fw * 0.86, bodyH * 0.94, fd * 0.86, 0, bodyH * 0.47, 0));

    const floors = clamp(3 + tc.tierCount, 4, 10);
    const cols = clamp(2 + Math.floor(rng() * 3), 2, 5);
    const pierT = fw * 0.07;
    const halfW = fw * 0.5;
    const halfD = fd * 0.5;

    // Vertical piers on all four facades.
    for (let i = 0; i <= cols; i++) {
      const t = i / cols - 0.5;
      const px = t * fw;
      const pz = t * fd;
      this.put(parts, shade, box(pierT, bodyH, pierT, px, bodyH / 2, halfD));
      this.put(parts, shade, box(pierT, bodyH, pierT, px, bodyH / 2, -halfD));
      this.put(parts, shade, box(pierT, bodyH, pierT, halfW, bodyH / 2, pz));
      this.put(parts, shade, box(pierT, bodyH, pierT, -halfW, bodyH / 2, pz));
    }

    // Horizontal floor spandrels.
    for (let f = 1; f < floors; f++) {
      const y = (f / floors) * bodyH;
      this.put(parts, shade, box(fw + pierT, pierT * 0.8, pierT, 0, y, halfD));
      this.put(parts, shade, box(fw + pierT, pierT * 0.8, pierT, 0, y, -halfD));
      this.put(parts, shade, box(pierT, pierT * 0.8, fd + pierT, halfW, y, 0));
      this.put(parts, shade, box(pierT, pierT * 0.8, fd + pierT, -halfW, y, 0));
    }

    this.put(parts, shade, box(fw * 0.8, 0.8, fd * 0.8, 0, bodyH + 0.4, 0));
    this.put(parts, BASALT, box(fw * 0.4, 2, fd * 0.4, 0, bodyH + 1.8, 0));
    this.put(parts, shade, box(0.35, 5, 0.35, 0, bodyH + 4.5, 0));
  }

  // -------------------------------------------------------------------------
  // Archetype 7 — Chamfered Obelisk
  // -------------------------------------------------------------------------
  private buildObelisk(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    tc: ReturnType<typeof tierAndCantileverParts>,
    shade: BucketKey,
    rng: () => number,
  ): void {
    // Stepped plinth base (count follows tier count).
    const plinthSteps = clamp(2 + (tc.tierCount > 3 ? 1 : 0), 2, 4);
    let py = 0;
    let pw = fw * 1.16;
    let pd = fd * 1.16;
    for (let i = 0; i < plinthSteps; i++) {
      const sh = 1.6;
      this.put(parts, shade, box(pw, sh, pd, 0, py + sh / 2, 0));
      py += sh;
      pw *= 0.9;
      pd *= 0.9;
    }

    const baseY = py;
    const shaftH = Math.max(4, h - baseY);
    const rBot = Math.min(fw, fd) * 0.5;
    const rTop = rBot * (0.5 + rng() * 0.12);
    // Chamfered octagonal tapered shaft.
    this.put(parts, shade, octa(rTop, rBot, shaftH, 0, baseY + shaftH / 2, 0));

    // Upper cap + needle needle mast.
    this.put(parts, BASALT, octa(rTop * 0.92, rTop * 0.92, 1.2, 0, baseY + shaftH + 0.6, 0));
    this.put(parts, shade, box(0.3, 4, 0.3, 0, baseY + shaftH + 1.2 + 2, 0));
  }

  // -------------------------------------------------------------------------
  // Sodium-amber beacon / slit detailing
  // -------------------------------------------------------------------------
  private addBeacon(
    parts: Part[],
    fw: number,
    fd: number,
    h: number,
    mode: number,
    pulsePhase: number,
  ): void {
    const phase = (pulsePhase % 64) / 64;
    if (mode === 1) {
      // Recessed vertical light slit on the +Z facade.
      const slitY = h * (0.36 + phase * 0.1);
      this.put(parts, AMBER, box(fw * 0.1, h * 0.6, fd * 0.14, 0, slitY, fd * 0.5 + 0.06));
    } else if (mode === 2) {
      // Continuous horizontal crown band near the top.
      const bandY = h * (0.66 + phase * 0.06);
      const bandT = Math.max(0.5, h * 0.028);
      this.put(parts, AMBER, box(fw * 0.9, bandT, fd * 0.12, 0, bandY, fd * 0.5 + 0.05));
      this.put(parts, AMBER, box(fw * 0.12, bandT, fd * 0.9, fw * 0.5 + 0.05, bandY, 0));
      this.put(parts, AMBER, box(fw * 0.12, bandT, fd * 0.9, -(fw * 0.5 + 0.05), bandY, 0));
    } else {
      // Rooftop aviation beacon.
      this.put(parts, AMBER, box(1.1, 1.1, 1.1, fw * 0.42, h + 1.4, fd * 0.42));
    }
  }
}
