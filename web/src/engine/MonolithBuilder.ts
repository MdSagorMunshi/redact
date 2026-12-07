/**
 * REDACT — web/src/engine/MonolithBuilder.ts
 *
 * Constructs all 8 composed, multi-volume brutalist archetypes from the 24-byte
 * record. Every monolith is assembled from a podium/plinth + primary massing +
 * stepped/cantilevered tiers + facade detailing + rooftop penthouse/antenna and
 * an optional recessed sodium-amber slit — NEVER a single BoxGeometry.
 *
 * Crucially, the massing is PROCEDURAL and hash-driven: the record's
 * `geometrySeed` seeds a mulberry32 PRNG that randomizes the podium steps, the
 * setback/drift of every tier, the cantilever pods, the side annexes and the
 * rooftop crown. Two monuments never share the same silhouette even when they
 * decode to the same archetype. `facadePattern` selects a surface-relief
 * treatment and `accentVariant` biases the crown, so the 24 bytes fully
 * determine a unique building.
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

/** Per-monument randomized massing context: dimensions + decoded hash material + PRNG. */
interface Massing {
  fw: number;
  fd: number;
  h: number;
  shade: BucketKey;
  /** facadePattern byte (0..4) — selects a surface-relief treatment. */
  facade: number;
  /** accentVariant (0..7) — biases crown / antenna choices. */
  accent: number;
  tc: ReturnType<typeof tierAndCantileverParts>;
  rng: () => number;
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
    const fp = footprintFactors(rec.footprintRatio);
    const mt = materialToneParts(rec.materialTone);
    const m: Massing = {
      fw: fp.width * PARCEL_SIZE,
      fd: fp.depth * PARCEL_SIZE,
      h: heightMetersFromClass(rec.heightClass),
      shade: clamp(mt.shadeIndex, 0, 3) as BucketKey,
      facade: rec.facadePattern % 5,
      accent: mt.accentVariant,
      tc: tierAndCantileverParts(rec.tierAndCantilever),
      rng: mulberry32(rec.geometrySeed >>> 0),
    };

    const parts: Part[] = [];
    switch (rec.archetype & 0x07) {
      case 0:
        this.buildZiggurat(parts, m);
        break;
      case 1:
        this.buildCantilever(parts, m);
        break;
      case 2:
        this.buildBriseSoleil(parts, m);
        break;
      case 3:
        this.buildTwinCore(parts, m);
        break;
      case 4:
        this.buildBunker(parts, m);
        break;
      case 5:
        this.buildSilo(parts, m);
        break;
      case 6:
        this.buildWaffle(parts, m);
        break;
      default:
        this.buildObelisk(parts, m);
        break;
    }

    const beacon = beaconParts(rec.beaconProfile);
    if (beacon.mode !== 0) this.addBeacon(parts, m, beacon.mode, beacon.pulsePhase);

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
  // Shared randomized massing primitives (all hash-driven)
  // -------------------------------------------------------------------------

  /** Randomized 1..3-step stepped plinth. Returns the Y where the primary mass begins. */
  private podium(parts: Part[], m: Massing): number {
    const { fw, fd, h, shade, rng } = m;
    const steps = 1 + Math.floor(rng() * 3);
    let y = 0;
    let w = fw * (1.12 + rng() * 0.14);
    let d = fd * (1.12 + rng() * 0.14);
    for (let i = 0; i < steps; i++) {
      const sh = clamp(h * (0.02 + rng() * 0.03), 1.0, 3.0);
      this.put(parts, shade, box(w, sh, d, 0, y + sh / 2, 0));
      y += sh;
      w *= 0.9 + rng() * 0.06;
      d *= 0.9 + rng() * 0.06;
    }
    return y;
  }

  /** `min..max` randomized ground annexes / wing volumes clinging to the base mass. */
  private annex(parts: Part[], m: Massing, min: number, max: number): void {
    const { fw, fd, h, shade, rng } = m;
    const count = min + Math.floor(rng() * (max - min + 1));
    for (let i = 0; i < count; i++) {
      const dir = Math.floor(rng() * 4);
      const dx = dir === 0 ? 1 : dir === 2 ? -1 : 0;
      const dz = dir === 1 ? 1 : dir === 3 ? -1 : 0;
      const ah = clamp(h * (0.18 + rng() * 0.42), 3, h * 0.72);
      const thick = (dx !== 0 ? fw : fd) * (0.2 + rng() * 0.2);
      const along = (dx !== 0 ? fd : fw) * (0.42 + rng() * 0.34);
      const slide = (rng() - 0.5) * 0.22;
      const wx = dx !== 0 ? thick : along;
      const wz = dz !== 0 ? thick : along;
      const px = dx !== 0 ? dx * (fw * 0.5 + thick * 0.35) : slide * fw;
      const pz = dz !== 0 ? dz * (fd * 0.5 + thick * 0.35) : slide * fd;
      this.put(parts, shade, box(wx, ah, wz, px, ah / 2, pz));
    }
  }

  /** Randomized rooftop crown: parapet+penthouse / spire / clustered blocks / slab. */
  private crown(parts: Part[], m: Massing, w: number, d: number, y: number): void {
    const { shade, rng, accent } = m;
    const pick = (rng() + accent * 0.09) % 1;
    if (pick < 0.24) {
      this.put(parts, shade, box(w * 1.08, 0.7 + rng() * 0.5, d * 1.08, 0, y + 0.45, 0));
      this.put(parts, BASALT, box(w * 0.6, 1.5 + rng() * 1.4, d * 0.6, 0, y + 1.5, 0));
    } else if (pick < 0.46) {
      this.put(parts, BASALT, box(w * 0.5, 1.8 + rng() * 1.6, d * 0.5, 0, y + 1.7, 0));
      this.put(parts, shade, box(0.4, 4.5 + rng() * 2, 0.4, 0, y + 3.0 + 2.6, 0));
    } else if (pick < 0.66) {
      const n = 2 + Math.floor(rng() * 2);
      for (let i = 0; i < n; i++) {
        const t = i / (n - 1) - 0.5;
        this.put(parts, shade, box(w * 0.3, 1.8 + rng() * 1.4, d * 0.3, t * w * 0.7, y + 1.4, 0));
      }
    } else if (pick < 0.84) {
      this.put(parts, shade, box(w * 0.26, 2.6 + rng() * 2.2, d * 0.26, 0, y + 2.2, 0));
      this.put(parts, shade, box(0.32, 4.5, 0.32, 0, y + 4.0 + 2.4, 0));
    } else {
      this.put(parts, shade, box(w * 1.05, 0.7, d * 1.05, 0, y + 0.35, 0));
    }
  }

  // -------------------------------------------------------------------------
  // Archetype 0 — Stepped Ziggurat
  // -------------------------------------------------------------------------
  private buildZiggurat(parts: Part[], m: Massing): void {
    const { fw, fd, h, shade, tc, rng, facade } = m;
    const y0 = this.podium(parts, m);
    const tiers = clamp(2 + tc.tierCount, 3, 6);
    const remain = Math.max(3, h - y0);
    const tierH = remain / tiers;
    let y = y0;
    let w = fw * (0.92 + rng() * 0.08);
    let d = fd * (0.92 + rng() * 0.08);

    for (let i = 0; i < tiers; i++) {
      // Stepped cornice slab (occasionally omitted for irregularity).
      if (rng() > 0.25) {
        this.put(
          parts,
          shade,
          box(w * (1.05 + rng() * 0.07), 0.5 + rng() * 0.35, d * (1.05 + rng() * 0.07), 0, y + 0.3, 0),
        );
      }
      const ox = (rng() - 0.5) * fw * 0.1;
      const oz = (rng() - 0.5) * fd * 0.1;
      const bodyH = Math.max(0.8, tierH - 0.5);
      this.put(parts, shade, box(w, bodyH, d, ox, y + 0.5 + bodyH / 2, oz));

      // Raw scored-slab relief on the +Z face (facadePattern 3).
      if (facade === 3 && rng() > 0.45) {
        this.put(
          parts,
          BASALT,
          box(w * 0.82, bodyH * 0.46, 0.3, ox, y + 0.5 + bodyH / 2, oz + d / 2 + 0.05),
        );
      }

      y += tierH;
      const shrink = 0.78 + rng() * 0.12;
      w = Math.max(fw * 0.24, w * shrink);
      d = Math.max(fd * 0.24, d * shrink);
    }

    this.annex(parts, m, 0, 1);
    this.crown(parts, m, w, d, y);
  }

  // -------------------------------------------------------------------------
  // Archetype 1 — Cantilevered Slab
  // -------------------------------------------------------------------------
  private buildCantilever(parts: Part[], m: Massing): void {
    const { fw, fd, h, shade, tc, rng } = m;
    const y0 = this.podium(parts, m);
    const bodyH = Math.max(4, h - y0);

    // Central elevator core with concrete shear walls flanking a dark recess.
    const coreW = fw * (0.44 + rng() * 0.26);
    const coreD = fd * (0.4 + rng() * 0.2);
    this.put(parts, BASALT, box(coreW * 0.8, bodyH, coreD * 0.8, 0, y0 + bodyH / 2, 0));
    this.put(parts, shade, box(coreW * 0.22, bodyH, coreD, -coreW * 0.5, y0 + bodyH / 2, 0));
    this.put(parts, shade, box(coreW * 0.22, bodyH, coreD, coreW * 0.5, y0 + bodyH / 2, 0));

    // A randomized stack of cantilevered pods marching around the core.
    const dirs: Array<[number, number]> = [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ];
    const pods = clamp(1 + tc.tierCount, 1, 4);
    for (let i = 0; i < pods; i++) {
      const [dx, dz] = dirs[(tc.cantileverDirection + i) % 4];
      const py = y0 + bodyH * (0.22 + ((i + 0.5) / pods) * 0.62);
      const ph = bodyH * (0.13 + rng() * 0.12);
      const pw = fw * (0.8 + rng() * 0.4);
      const pd = fd * (0.5 + rng() * 0.2);
      const over = (0.32 + tc.overhangIntensity * 0.16 + rng() * 0.14) * fw;
      const wx = dx !== 0 ? pw : pd;
      const wz = dz !== 0 ? pd : pw;
      const px = dx * over;
      const pz = dz * over;
      this.put(parts, shade, box(wx, ph, wz, px, py, pz));
      // Dark soffit slab under each overhang.
      this.put(parts, BASALT, box(wx * 0.96, 0.3, wz * 0.96, px, py - ph / 2 + 0.15, pz));
    }

    this.crown(parts, m, coreW * 1.3, coreD * 1.3, h);
  }

  // -------------------------------------------------------------------------
  // Archetype 2 — Brise-Soleil Ribbed Tower
  // -------------------------------------------------------------------------
  private buildBriseSoleil(parts: Part[], m: Massing): void {
    const { fw, fd, h, shade, tc, rng } = m;
    const y0 = this.podium(parts, m);
    const bodyH = Math.max(4, h - y0);

    // Recessed dark basalt core.
    this.put(parts, BASALT, box(fw * 0.68, bodyH, fd * 0.68, 0, y0 + bodyH / 2, 0));

    const finDepth = fw * (0.07 + rng() * 0.05);
    const finCount = clamp(3 + tc.tierCount, 4, 10);
    const halfW = fw * 0.34;
    const halfD = fd * 0.34;
    const spanW = fw * 0.68;
    const spanD = fd * 0.68;
    const midY = y0 + bodyH / 2;
    for (let i = 0; i < finCount; i++) {
      const t = (i + 0.5) / finCount - 0.5;
      const zp = t * spanD;
      const xp = t * spanW;
      const finScale = 0.5 + rng() * 0.4;
      // +/-X facades.
      this.put(parts, shade, box(finDepth, bodyH, (spanD / finCount) * finScale, halfW, midY, zp));
      this.put(parts, shade, box(finDepth, bodyH, (spanD / finCount) * finScale, -halfW, midY, zp));
      // +/-Z facades.
      this.put(parts, shade, box((spanW / finCount) * finScale, bodyH, finDepth, xp, midY, halfD));
      this.put(parts, shade, box((spanW / finCount) * finScale, bodyH, finDepth, xp, midY, -halfD));
    }

    // Heavy bottom lintel slab.
    this.put(
      parts,
      shade,
      box(fw * (1.08 + rng() * 0.08), 1.0, fd * (1.08 + rng() * 0.08), 0, y0 + 0.5, 0),
    );

    this.annex(parts, m, 0, 1);
    this.crown(parts, m, fw * 0.8, fd * 0.8, h);
  }

  // -------------------------------------------------------------------------
  // Archetype 3 — Twin-Core Skybridge
  // -------------------------------------------------------------------------
  private buildTwinCore(parts: Part[], m: Massing): void {
    const { fw, fd, h, shade, tc, rng } = m;
    const y0 = this.podium(parts, m);
    const bodyH = Math.max(4, h - y0);

    const towerW = fw * (0.28 + rng() * 0.1);
    const towerD = fd * (0.5 + rng() * 0.22);
    const offX = fw * (0.22 + rng() * 0.12);
    const midY = y0 + bodyH / 2;

    for (const sgn of [-1, 1]) {
      const tw = towerW * (0.85 + rng() * 0.3);
      this.put(parts, shade, box(tw, bodyH, towerD, sgn * offX, midY, 0));
      // Dark recessed elevator core inside each tower.
      this.put(parts, BASALT, box(tw * 0.5, bodyH * 0.9, towerD * 0.5, sgn * offX, y0 + bodyH * 0.45, 0));
      // Stepped setback widening with tier count.
      const sb = clamp(tc.tierCount, 1, 4);
      this.put(parts, shade, box(tw * 1.08, 0.7, towerD * 1.08, sgn * offX, y0 + bodyH * (0.28 + sb * 0.05), 0));
      this.crown(parts, m, tw * 1.1, towerD, h);
    }

    // Skybridge near the top, its height randomized.
    const bridgeY = y0 + bodyH * (0.5 + rng() * 0.24);
    const bridgeH = Math.max(4, bodyH * (0.08 + rng() * 0.07));
    const bridgeSpan = offX * 2 + towerW;
    this.put(parts, shade, box(bridgeSpan, bridgeH, towerD * 0.86, 0, bridgeY, 0));
    // Narrow dark slit wrapping the bridge.
    this.put(parts, BASALT, box(bridgeSpan + 0.2, bridgeH * 0.22, towerD * 0.86 + 0.2, 0, bridgeY, 0));

    this.annex(parts, m, 0, 1);
  }

  // -------------------------------------------------------------------------
  // Archetype 4 — Bunker Bastion
  // -------------------------------------------------------------------------
  private buildBunker(parts: Part[], m: Massing): void {
    const { fw, fd, h, shade, tc, rng } = m;
    const y0 = this.podium(parts, m);

    const bodyH = (h - y0) * (0.7 + rng() * 0.14);
    this.put(parts, shade, box(fw, bodyH, fd, 0, y0 + bodyH / 2, 0));

    // Stepped upper cap.
    const capH = Math.max(1.5, h - y0 - bodyH);
    const capW = fw * (0.68 + rng() * 0.18);
    const capD = fd * (0.68 + rng() * 0.18);
    this.put(parts, shade, box(capW, capH, capD, 0, y0 + bodyH + capH / 2, 0));

    // Angled/stepped concrete buttresses on all four sides.
    const steps = clamp(2 + tc.tierCount, 2, 5);
    for (const sgn of [-1, 1]) {
      for (let i = 0; i < steps; i++) {
        const bh = bodyH * (0.5 - i * 0.08);
        if (bh <= 0.6) break;
        const bw = fw * (0.14 - i * 0.02);
        this.put(parts, shade, box(bw, bh, fd * (0.8 - i * 0.1), sgn * (fw * 0.5 + bw / 2), bh / 2, 0));
        const bd = fd * (0.14 - i * 0.02);
        this.put(parts, shade, box(fw * (0.8 - i * 0.1), bh * 0.92, bd, 0, bh / 2, sgn * (fd * 0.5 + bd / 2)));
      }
    }

    this.annex(parts, m, 0, 2);
    this.crown(parts, m, capW, capD, y0 + bodyH + capH);
  }

  // -------------------------------------------------------------------------
  // Archetype 5 — Faceted Concrete Silo
  // -------------------------------------------------------------------------
  private buildSilo(parts: Part[], m: Massing): void {
    const { fw, fd, h, shade, tc, rng } = m;
    const y0 = this.podium(parts, m);
    const drumH = Math.max(5, h - y0);
    const R = Math.min(fw, fd) * (0.4 + rng() * 0.08);

    // 12-sided fluted concrete drum.
    const drum = new THREE.CylinderGeometry(R, R, drumH, 12);
    drum.translate(0, y0 + drumH / 2, 0);
    this.put(parts, shade, drum);

    // Fluting ribs around the drum.
    const ribs = clamp(3 + tc.tierCount, 4, 10);
    for (let i = 0; i < ribs; i++) {
      const a = (i / ribs) * Math.PI * 2;
      this.put(parts, shade, box(0.55, drumH * 0.96, 0.55, Math.cos(a) * R, y0 + drumH / 2, Math.sin(a) * R));
    }

    // Sharp rectangular stairwell cores (1..2), randomly placed.
    const cores = 1 + Math.floor(rng() * 2);
    for (let i = 0; i < cores; i++) {
      const sgn = i % 2 === 0 ? -1 : 1;
      this.put(
        parts,
        BASALT,
        box(fw * 0.15, drumH * 0.9, fd * (0.2 + rng() * 0.1), sgn * (R + fw * 0.13), y0 + drumH * 0.45, (rng() - 0.5) * fd * 0.2),
      );
    }

    // Heavy circular rooftop parapet ring + recessed cap.
    const ring = new THREE.CylinderGeometry(R * 1.08, R * 1.08, 1.4, 12);
    ring.translate(0, y0 + drumH + 0.7, 0);
    this.put(parts, shade, ring);
    const cap = new THREE.CylinderGeometry(R * 0.9, R * 0.9, 0.6, 12);
    cap.translate(0, y0 + drumH + 1.5, 0);
    this.put(parts, BASALT, cap);

    this.annex(parts, m, 0, 1);
    if (rng() > 0.4) {
      this.put(parts, shade, box(0.35, 4.5 + rng(), 0.35, 0, y0 + drumH + 4.2, 0));
    }
  }

  // -------------------------------------------------------------------------
  // Archetype 6 — Waffle Megablock
  // -------------------------------------------------------------------------
  private buildWaffle(parts: Part[], m: Massing): void {
    const { fw, fd, h, shade, tc, rng } = m;
    const y0 = this.podium(parts, m);
    const bodyH = Math.max(4, h - y0);

    // Dark recessed shadow bays behind the exo-frame.
    this.put(parts, BASALT, box(fw * 0.86, bodyH * 0.94, fd * 0.86, 0, y0 + bodyH * 0.47, 0));

    const floors = clamp(3 + tc.tierCount, 4, 11);
    const cols = clamp(2 + Math.floor(rng() * 3), 2, 5);
    const pierT = fw * (0.05 + rng() * 0.04);
    const halfW = fw * 0.5;
    const halfD = fd * 0.5;
    const midY = y0 + bodyH / 2;

    // Vertical piers on all four facades.
    for (let i = 0; i <= cols; i++) {
      const t = i / cols - 0.5;
      const px = t * fw;
      const pz = t * fd;
      this.put(parts, shade, box(pierT, bodyH, pierT, px, midY, halfD));
      this.put(parts, shade, box(pierT, bodyH, pierT, px, midY, -halfD));
      this.put(parts, shade, box(pierT, bodyH, pierT, halfW, midY, pz));
      this.put(parts, shade, box(pierT, bodyH, pierT, -halfW, midY, pz));
    }

    // Horizontal floor spandrels.
    for (let f = 1; f < floors; f++) {
      const y = y0 + (f / floors) * bodyH;
      this.put(parts, shade, box(fw + pierT, pierT * 0.8, pierT, 0, y, halfD));
      this.put(parts, shade, box(fw + pierT, pierT * 0.8, pierT, 0, y, -halfD));
      this.put(parts, shade, box(pierT, pierT * 0.8, fd + pierT, halfW, y, 0));
      this.put(parts, shade, box(pierT, pierT * 0.8, fd + pierT, -halfW, y, 0));
    }

    this.annex(parts, m, 0, 1);
    this.crown(parts, m, fw * 0.8, fd * 0.8, h);
  }

  // -------------------------------------------------------------------------
  // Archetype 7 — Chamfered Obelisk (now a randomized setback tower)
  // -------------------------------------------------------------------------
  private buildObelisk(parts: Part[], m: Massing): void {
    const { fw, fd, h, shade, tc, rng } = m;
    const y0 = this.podium(parts, m);
    const shaftH = Math.max(4, h - y0);

    // Half the time a faceted prism, otherwise a chamfered octagonal frustum.
    const rBot = Math.min(fw, fd) * (0.42 + rng() * 0.1);
    const rTop = rBot * (0.45 + rng() * 0.25);
    if (rng() > 0.5) {
      const segs = 6 + Math.floor(rng() * 3) * 2; // 6 / 8 / 10
      const shaft = new THREE.CylinderGeometry(rTop, rBot, shaftH, segs);
      shaft.rotateY(Math.PI / segs);
      shaft.translate(0, y0 + shaftH / 2, 0);
      this.put(parts, shade, shaft);
    } else {
      this.put(parts, shade, octa(rTop, rBot, shaftH, 0, y0 + shaftH / 2, 0));
    }

    // Randomized setback "cheeks" flanking the shaft — breaks the plain-pillar read.
    const cheeks = clamp(1 + Math.floor(tc.tierCount / 2), 1, 3);
    for (let i = 0; i < cheeks; i++) {
      const sgn = i % 2 === 0 ? -1 : 1;
      const ch = shaftH * (0.18 + rng() * 0.4);
      this.put(
        parts,
        shade,
        box(fw * (0.2 + rng() * 0.16), ch, fd * (0.28 + rng() * 0.24), sgn * rBot * 0.7, ch / 2, (rng() - 0.5) * fd * 0.2),
      );
    }

    this.annex(parts, m, 0, 1);
    this.crown(parts, m, rTop * 2.4, rTop * 2.4, h);
  }

  // -------------------------------------------------------------------------
  // Sodium-amber beacon / slit detailing
  // -------------------------------------------------------------------------
  private addBeacon(parts: Part[], m: Massing, mode: number, pulsePhase: number): void {
    const { fw, fd, h, rng } = m;
    const phase = (pulsePhase % 64) / 64;
    if (mode === 1) {
      // Recessed vertical light slit on the +Z facade.
      const slitY = h * (0.34 + phase * 0.14);
      this.put(
        parts,
        AMBER,
        box(fw * (0.08 + rng() * 0.05), h * (0.4 + rng() * 0.25), fd * 0.14, 0, slitY, fd * 0.5 + 0.06),
      );
    } else if (mode === 2) {
      // Continuous horizontal crown band near the top.
      const bandY = h * (0.62 + phase * 0.1);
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
