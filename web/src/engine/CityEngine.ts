/**
 * REDACT — web/src/engine/CityEngine.ts
 *
 * The imperative Three.js heart of REDACT. Owns the renderer, scene, lighting,
 * the 60 FPS loop, raycast picking, the spatial parcel hashmap, the crimson
 * selection/survey instrumentation and the 2.4s hydraulic rise animation.
 *
 * 100% isolated from React: React mounts this on a single <canvas> and drives it
 * through the imperative public API below. The render loop never touches React
 * state reconciliation.
 *
 * LOCKED PALETTE ONLY. No purple/violet/indigo/magenta/cyan-neon anywhere.
 */

import * as THREE from "three";
import { heightMetersFromClass } from "@shared/binary-schema";
import { CELL_STRIDE, BOULEVARD_EVERY, BOULEVARD_EXTRA, PARCEL_SIZE, getParcelCoords } from "@shared/grid-layout";
import type { LedgerRecord } from "@shared/protocol";
import { AmbientAudio } from "./AmbientAudio";
import { CameraController } from "./CameraController";
import type { CameraMode } from "./CameraController";
import { createConcreteTextures, createDeckTextures, disposeTextureSet } from "./ConcreteTextures";
import type { ConcreteTextureSet, DeckTextureSet } from "./ConcreteTextures";
import { MonolithBuilder } from "./MonolithBuilder";
import { PostProcessing } from "./PostProcessing";
import { Skyline } from "./Skyline";
import { UrbanDeck } from "./UrbanDeck";

export type { CameraMode };

/** Lifecycle + interaction hooks the React HUD subscribes to. */
export interface CityEngineCallbacks {
  /** Fired whenever the selected monolith changes (null = nothing selected). */
  onSelect?: (record: LedgerRecord | null) => void;
  /** Fired on hover (throttled) so the HUD can show a hover readout. */
  onHover?: (record: LedgerRecord | null) => void;
  /** Fired when the camera navigation mode changes (ORBIT / FLY / WALK). */
  onCameraModeChange?: (mode: CameraMode) => void;
  /** Fired when ambient audio is enabled or disabled. */
  onAudioChange?: (enabled: boolean) => void;
  /** Fired when the era scrubber limit changes. */
  onEraLimitChange?: (limit: number) => void;
}

// Locked palette (spec §3).
const VOID_COLOR = 0x101110;
const FOG_COLOR = 0x1b1d1b;
const SUN_COLOR = 0xdde0d8;
const HEMI_SKY = 0x8b908a;
const HEMI_GROUND = 0x1d1f1d;
const RIM_COLOR = 0x5e635e;
const CRIMSON = 0xb3261e;

const RISE_DURATION_MS = 2400;
const HOVER_THROTTLE_MS = 60;
const PULSE_DURATION_MS = 1500;
const DAY_CYCLE_SECONDS = 210;

/** One keyframe of the neutral, locked-palette day/night atmosphere cycle. */
interface SkyStop {
  t: number;
  sun: number;
  sunIntensity: number;
  fog: number;
  bg: number;
  hemi: number;
  exposure: number;
}

const SKY_STOPS: readonly SkyStop[] = [
  { t: 0.0, sun: 0xc4c2b6, sunIntensity: 1.15, fog: 0x2a2c2a, bg: 0x1a1c1a, hemi: 0.72, exposure: 1.0 },
  { t: 0.25, sun: 0xe6e8de, sunIntensity: 2.35, fog: 0x1e201e, bg: 0x131513, hemi: 0.9, exposure: 1.08 },
  { t: 0.5, sun: 0xcaa878, sunIntensity: 1.55, fog: 0x2b2823, bg: 0x161410, hemi: 0.62, exposure: 1.02 },
  { t: 0.75, sun: 0x8a8f92, sunIntensity: 0.55, fog: 0x15171a, bg: 0x0b0c0e, hemi: 0.34, exposure: 0.94 },
  { t: 1.0, sun: 0xc4c2b6, sunIntensity: 1.15, fog: 0x2a2c2a, bg: 0x1a1c1a, hemi: 0.72, exposure: 1.0 },
];

/** Shared scratch for keyframe colour interpolation (single-threaded, safe). */
const SKY_SCRATCH = new THREE.Color();

interface LiveEntry {
  group: THREE.Group;
  perimeter: THREE.Group | null;
  perimeterMat: THREE.LineBasicMaterial;
  height: number;
  startTime: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Inverse of the grid-layout axis mapping: nearest grid index for a world coord. */
function gridFromAxis(world: number): number {
  let best = Math.round(world / CELL_STRIDE);
  let bestDist = Infinity;
  for (let d = -3; d <= 3; d++) {
    const cand = best + d;
    const lines = Math.floor(Math.abs(cand) / BOULEVARD_EVERY);
    const shift = cand < 0 ? -lines : lines;
    const dist = Math.abs(cand * CELL_STRIDE + shift * BOULEVARD_EXTRA - world);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

export class CityEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly callbacks: CityEngineCallbacks;

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controller: CameraController;
  private readonly builder: MonolithBuilder;
  private readonly deck: UrbanDeck;
  private readonly audio: AmbientAudio;
  private readonly skyline: Skyline;
  private readonly post: PostProcessing;

  private readonly concreteTextures: ConcreteTextureSet;
  private readonly deckTextures: DeckTextureSet;

  private readonly sun: THREE.DirectionalLight;
  private readonly sunTarget: THREE.Object3D;
  private readonly hemi: THREE.HemisphereLight;

  // Atmosphere (mutated per-frame by the day/night cycle).
  private readonly bgColor = new THREE.Color(VOID_COLOR);
  private readonly fog: THREE.FogExp2;
  private readonly skySun = new THREE.Color(SUN_COLOR);
  private readonly skyFog = new THREE.Color(FOG_COLOR);
  private readonly skyBg = new THREE.Color(VOID_COLOR);
  private skySunIntensity = 2.1;
  private skyHemi = 0.85;
  private skyExposure = 1.05;
  private lastSkyUpdate = -10;

  // Timing + adaptive quality.
  private elapsed = 0;
  private reducedMotion = false;
  private pixelRatioCap = 2;
  private qualityTier = 2;
  private fpsAccum = 0;
  private fpsFrames = 0;

  // Progressive assembly sweep (O(1) build-front uniform).
  private buildFront = 1e9;
  private buildFrom = 1e9;
  private buildTo = 1e9;
  private buildStart = 0;
  private buildDuration = 1;
  private sweepDone = false;

  private readonly pulses: Array<{
    mesh: THREE.Mesh;
    mat: THREE.MeshBasicMaterial;
    geo: THREE.BufferGeometry;
    start: number;
  }> = [];

  private records = new Map<number, LedgerRecord>();
  private readonly sectors = new Map<string, THREE.Group>();
  private readonly parcelIndex = new Map<string, number>();
  private readonly liveGroups = new Map<number, LiveEntry>();

  private selectionFrame: THREE.LineSegments | null = null;
  private selectedId: number | null = null;
  private hoverFrame: THREE.LineSegments | null = null;
  private hoveredId: number | null = null;
  private myMonumentId: number | null = null;
  private surveyBeam: THREE.Group | null = null;

  private running = false;
  private started = false;
  private raf = 0;
  private lastTime = 0;
  private lastHover = 0;

  private resizeObserver: ResizeObserver | null = null;

  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private pointerDownX = 0;
  private pointerDownY = 0;

  private readonly scratch = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement, callbacks: CityEngineCallbacks = {}) {
    this.canvas = canvas;
    this.callbacks = callbacks;

    // ---- Renderer (spec §3) ----
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    // ---- Scene + atmosphere (spec §3) ----
    this.scene = new THREE.Scene();
    this.bgColor.setHex(VOID_COLOR);
    this.scene.background = this.bgColor;
    this.fog = new THREE.FogExp2(FOG_COLOR, 0.0021);
    this.scene.fog = this.fog;

    this.camera = new THREE.PerspectiveCamera(52, 1, 0.5, 6000);
    this.camera.position.set(180, 150, 220);

    // ---- Lighting (spec §3) ----
    this.sun = new THREE.DirectionalLight(SUN_COLOR, 2.1);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0004;
    const shadowCam = this.sun.shadow.camera;
    shadowCam.near = 1;
    shadowCam.far = 1600;
    shadowCam.left = -140;
    shadowCam.right = 140;
    shadowCam.top = 140;
    shadowCam.bottom = -140;
    shadowCam.updateProjectionMatrix();
    this.sunTarget = new THREE.Object3D();
    this.sun.target = this.sunTarget;
    this.scene.add(this.sunTarget);
    this.scene.add(this.sun);

    const hemi = new THREE.HemisphereLight(HEMI_SKY, HEMI_GROUND, 0.85);
    this.hemi = hemi;
    this.scene.add(hemi);

    const rim = new THREE.DirectionalLight(RIM_COLOR, 0.4);
    rim.position.set(-1, 0.6, -1);
    this.scene.add(rim);

    // ---- Procedural textures + architecture ----
    const anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.concreteTextures = createConcreteTextures(anisotropy);
    this.deckTextures = createDeckTextures(anisotropy);

    this.builder = new MonolithBuilder({ textures: this.concreteTextures });
    this.builder.setBuildWindow(3);
    this.builder.setBuildFront(this.buildFront);

    this.deck = new UrbanDeck(this.deckTextures);
    this.scene.add(this.deck.group);

    // ---- Distant skyline + post-processing chain ----
    this.skyline = new Skyline();
    this.scene.add(this.skyline.group);

    this.controller = new CameraController(this.camera, canvas, (mode) => {
      this.callbacks.onCameraModeChange?.(mode);
    });

    this.audio = new AmbientAudio();

    this.reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    this.post = new PostProcessing(
      this.renderer,
      this.scene,
      this.camera,
      canvas.clientWidth || window.innerWidth,
      canvas.clientHeight || window.innerHeight,
    );
    if (this.reducedMotion) this.post.haze.uniforms.uGrain.value = 0;

    // ---- Interaction ----
    canvas.addEventListener("pointerdown", this.handlePointerDown);
    canvas.addEventListener("pointerup", this.handlePointerUp);
    canvas.addEventListener("pointermove", this.handlePointerMove);
    window.addEventListener("resize", this.handleResize);
    document.addEventListener("visibilitychange", this.handleVisibility);

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(canvas);
    }

    this.resize();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.started = true;
    this.running = true;
    this.lastTime = performance.now();
    this.raf = requestAnimationFrame(this.animate);
  }

  dispose(): void {
    this.running = false;
    this.started = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;

    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener("resize", this.handleResize);
    document.removeEventListener("visibilitychange", this.handleVisibility);
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    this.canvas.removeEventListener("pointerup", this.handlePointerUp);
    this.canvas.removeEventListener("pointermove", this.handlePointerMove);

    for (const group of this.sectors.values()) this.removeObject(group);
    this.sectors.clear();
    for (const entry of this.liveGroups.values()) {
      this.removeObject(entry.group);
      if (entry.perimeter) this.removeAndDisposeMaterial(entry.perimeter);
    }
    this.liveGroups.clear();
    this.parcelIndex.clear();

    for (const pulse of this.pulses) {
      this.scene.remove(pulse.mesh);
      pulse.geo.dispose();
      pulse.mat.dispose();
    }
    this.pulses.length = 0;

    this.disposeSelectionFrame();
    this.disposeHoverFrame();
    this.disposeSurveyBeam();

    this.controller.dispose();
    this.audio.dispose();
    this.deck.dispose();
    this.builder.dispose();
    this.skyline.dispose();
    this.post.dispose();
    disposeTextureSet(this.concreteTextures);
    disposeTextureSet(this.deckTextures);
    this.renderer.dispose();
  }

  resize(): void {
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    const pr = Math.min(window.devicePixelRatio || 1, this.pixelRatioCap);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(width, height, false);
    this.post.setPixelRatio(pr);
    this.post.setSize(width, height);
    this.camera.aspect = height > 0 ? width / height : 1;
    this.camera.updateProjectionMatrix();
  }

  // -------------------------------------------------------------------------
  // Data
  // -------------------------------------------------------------------------

  setRecords(records: Map<number, LedgerRecord>): void {
    this.records = records;
    this.rebuild();
  }

  spawnLiveMonument(record: LedgerRecord): void {
    this.records.set(record.monumentId, record);
    const coords = getParcelCoords(record.monumentId);
    this.parcelIndex.set(`${coords.gx},${coords.gz}`, record.monumentId);

    if (this.liveGroups.has(record.monumentId)) return;

    const height = heightMetersFromClass(record.heightClass);
    const group = this.builder.buildLiveMonolith(record);
    group.position.set(coords.worldX, -height, coords.worldZ);
    this.scene.add(group);

    const perimeter = this.buildPerimeter(record.monumentId);
    this.scene.add(perimeter.group);

    this.liveGroups.set(record.monumentId, {
      group,
      perimeter: perimeter.group,
      perimeterMat: perimeter.mat,
      height,
      startTime: performance.now(),
    });

    // Crimson survey pulse + hydraulic thud shock when the monolith breaks ground.
    this.spawnPulse(coords.worldX, coords.worldZ);
    if (!this.reducedMotion) this.controller.shake(0.34);
    this.audio.triggerHydraulicThud();
  }

  setEraLimit(limit: number): void {
    this.builder.setEraLimit(limit);
    this.callbacks.onEraLimitChange?.(limit);
  }

  // -------------------------------------------------------------------------
  // Selection / focus
  // -------------------------------------------------------------------------

  setMyMonumentId(id: number | null): void {
    this.myMonumentId = id;
    this.applySurveyBeam();
  }

  selectMonument(id: number | null): void {
    this.selectedId = id;
    this.applySelectionFrame();
    this.callbacks.onSelect?.(this.recordOrNull(id));
  }

  flyToMonument(monumentId: number): void {
    this.frameTo(monumentId);
    this.selectMonument(monumentId);
  }

  focusMonument(monumentId: number): void {
    this.frameTo(monumentId);
    this.selectMonument(monumentId);
  }

  // -------------------------------------------------------------------------
  // Camera + audio
  // -------------------------------------------------------------------------

  setCameraMode(mode: CameraMode): void {
    if (mode === "CINEMA") this.ensureCinemaPath();
    this.controller.setMode(mode);
  }

  getCameraMode(): CameraMode {
    return this.controller.getMode();
  }

  setAudioEnabled(enabled: boolean): void {
    this.audio.setEnabled(enabled);
    this.callbacks.onAudioChange?.(enabled);
  }

  toggleAudio(): boolean {
    const enabled = this.audio.toggle();
    this.callbacks.onAudioChange?.(enabled);
    return enabled;
  }

  isAudioEnabled(): boolean {
    return this.audio.isEnabled();
  }

  // -------------------------------------------------------------------------
  // Render loop
  // -------------------------------------------------------------------------

  private animate = (): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.animate);

    const now = performance.now();
    const dt = clamp((now - this.lastTime) / 1000, 0.0001, 0.05);
    this.lastTime = now;
    this.elapsed += dt;

    this.updateRise(now);
    this.updatePulses(now);
    this.updateBuildFront(now);
    this.controller.update(dt);
    this.deck.updateTraffic(this.reducedMotion ? dt * 0.35 : dt);
    this.updateSun();
    this.updateQuality(dt);

    const motionTime = this.reducedMotion ? 0 : this.elapsed;
    this.builder.setTime(motionTime);
    this.post.setTime(motionTime);

    this.post.render(dt);
  };

  /** Pause the loop while the tab is hidden; resume it (with a fresh clock) on return. */
  private handleVisibility = (): void => {
    if (document.hidden) {
      if (!this.running) return;
      this.running = false;
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
    } else if (this.started && !this.running) {
      this.running = true;
      this.lastTime = performance.now();
      this.raf = requestAnimationFrame(this.animate);
    }
  };

  // -------------------------------------------------------------------------
  // Adaptive quality (FPS sampling)
  // -------------------------------------------------------------------------

  private updateQuality(dt: number): void {
    this.fpsAccum += dt;
    this.fpsFrames += 1;
    if (this.fpsAccum < 1.5) return;

    const fps = this.fpsFrames / this.fpsAccum;
    this.fpsAccum = 0;
    this.fpsFrames = 0;

    let tier = this.qualityTier;
    if (fps < 38 && tier > 0) tier -= 1;
    else if (fps > 56 && tier < 2) tier += 1;
    if (tier === this.qualityTier) return;

    this.qualityTier = tier;
    this.applyQuality();
  }

  private applyQuality(): void {
    const tier = this.qualityTier;
    const cap = tier >= 2 ? 2 : tier === 1 ? 1.5 : 1;
    if (cap !== this.pixelRatioCap) {
      this.pixelRatioCap = cap;
      this.resize();
    }
    const bloom = tier >= 1;
    if (bloom !== this.post.isBloomEnabled()) this.post.setBloomEnabled(bloom);

    const mapSize = tier === 0 ? 1024 : 2048;
    if (this.sun.shadow.mapSize.x !== mapSize) {
      this.sun.shadow.mapSize.set(mapSize, mapSize);
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
    }
  }

  // -------------------------------------------------------------------------
  // Sector assembly
  // -------------------------------------------------------------------------

  private rebuild(): void {
    for (const group of this.sectors.values()) this.removeObject(group);
    this.sectors.clear();
    this.parcelIndex.clear();
    for (const entry of this.liveGroups.values()) {
      this.removeObject(entry.group);
      if (entry.perimeter) this.removeAndDisposeMaterial(entry.perimeter);
    }
    this.liveGroups.clear();

    const bySector = new Map<string, LedgerRecord[]>();
    for (const record of this.records.values()) {
      const coords = getParcelCoords(record.monumentId);
      this.parcelIndex.set(`${coords.gx},${coords.gz}`, record.monumentId);
      const key = `${coords.sectorX},${coords.sectorZ}`;
      const bucket = bySector.get(key);
      if (bucket) bucket.push(record);
      else bySector.set(key, [record]);
    }

    for (const [key, records] of bySector) {
      const built = this.builder.buildSector(records);
      this.scene.add(built.group);
      this.sectors.set(key, built.group);
    }

    this.startAssemblySweep();

    this.applySelectionFrame();
    this.applySurveyBeam();
  }

  // -------------------------------------------------------------------------
  // Progressive assembly sweep (build-front ramp across monument ids)
  // -------------------------------------------------------------------------

  /** Sweep the build front from 0 → max monument id so the city self-assembles. */
  private startAssemblySweep(): void {
    let maxId = 0;
    for (const id of this.records.keys()) if (id > maxId) maxId = id;
    maxId += 1;

    // Only the first populated build sweeps; later rebuilds just snap to built.
    if (this.reducedMotion || this.sweepDone || this.records.size === 0) {
      this.buildFrom = maxId;
      this.buildTo = maxId;
      this.buildFront = maxId;
      this.builder.setBuildFront(maxId);
      return;
    }

    this.sweepDone = true;
    this.buildFrom = 0;
    this.buildTo = maxId;
    this.buildFront = 0;
    this.buildStart = performance.now();
    this.buildDuration = clamp(maxId * 14, 1600, 6400);
    this.builder.setBuildFront(0);
  }

  private updateBuildFront(now: number): void {
    if (this.buildFront >= this.buildTo) return;
    const t = clamp((now - this.buildStart) / this.buildDuration, 0, 1);
    const eased = 1 - Math.pow(1 - t, 2);
    this.buildFront = t >= 1 ? this.buildTo : this.buildFrom + (this.buildTo - this.buildFrom) * eased;
    this.builder.setBuildFront(this.buildFront);
  }

  // -------------------------------------------------------------------------
  // Crimson survey pulse (spawn shockwave)
  // -------------------------------------------------------------------------

  private spawnPulse(x: number, z: number): void {
    const geo = new THREE.RingGeometry(0.82, 1.0, 64).rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: CRIMSON,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, 0.3, z);
    mesh.scale.set(4, 1, 4);
    this.scene.add(mesh);
    this.pulses.push({ mesh, mat, geo, start: performance.now() });
  }

  private updatePulses(now: number): void {
    if (this.pulses.length === 0) return;
    for (let i = this.pulses.length - 1; i >= 0; i--) {
      const p = this.pulses[i];
      const t = clamp((now - p.start) / PULSE_DURATION_MS, 0, 1);
      const eased = 1 - Math.pow(1 - t, 2);
      const r = 4 + eased * (PARCEL_SIZE * 3.4);
      p.mesh.scale.set(r, 1, r);
      p.mat.opacity = (1 - t) * 0.85;
      if (t >= 1) {
        this.scene.remove(p.mesh);
        p.geo.dispose();
        p.mat.dispose();
        this.pulses.splice(i, 1);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Hydraulic rise
  // -------------------------------------------------------------------------

  private updateRise(now: number): void {
    for (const entry of this.liveGroups.values()) {
      const t = clamp((now - entry.startTime) / RISE_DURATION_MS, 0, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      entry.group.position.y = -entry.height * (1 - eased);
      entry.perimeterMat.opacity = 1 - eased;

      if (t >= 1 && entry.perimeter) {
        this.removeAndDisposeMaterial(entry.perimeter);
        entry.perimeter = null;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Shadow frustum tracking
  // -------------------------------------------------------------------------

  private updateSun(): void {
    this.controller.getTarget(this.scratch);
    this.sunTarget.position.copy(this.scratch);
    this.sunTarget.updateMatrixWorld();

    // Day/night phase in [0,1): drives sun azimuth/elevation + the atmosphere.
    const phase = (this.elapsed / DAY_CYCLE_SECONDS) % 1;

    const az = phase * Math.PI * 2;
    const elev = 0.55 + (0.5 + 0.5 * Math.cos(phase * Math.PI * 2)) * 0.75;
    const dist = 460;
    const horiz = Math.cos(elev) * dist;
    this.sun.position.set(
      this.scratch.x + Math.cos(az) * horiz,
      this.scratch.y + Math.sin(elev) * dist,
      this.scratch.z + Math.sin(az) * horiz,
    );

    // Interpolate the neutral, locked-palette atmosphere keyframes.
    const stops = SKY_STOPS;
    let i = 0;
    while (i < stops.length - 1 && phase > stops[i + 1].t) i++;
    const a = stops[i];
    const b = stops[Math.min(i + 1, stops.length - 1)];
    const span = Math.max(1e-4, b.t - a.t);
    const f = clamp((phase - a.t) / span, 0, 1);

    this.skySun.setHex(a.sun).lerp(SKY_SCRATCH.setHex(b.sun), f);
    this.skyFog.setHex(a.fog).lerp(SKY_SCRATCH.setHex(b.fog), f);
    this.skyBg.setHex(a.bg).lerp(SKY_SCRATCH.setHex(b.bg), f);
    this.skySunIntensity = a.sunIntensity + (b.sunIntensity - a.sunIntensity) * f;
    this.skyHemi = a.hemi + (b.hemi - a.hemi) * f;
    this.skyExposure = a.exposure + (b.exposure - a.exposure) * f;

    this.sun.color.copy(this.skySun);
    this.sun.intensity = this.skySunIntensity;
    this.hemi.intensity = this.skyHemi;
    this.renderer.toneMappingExposure = this.skyExposure;
    this.fog.color.copy(this.skyFog);
    this.bgColor.copy(this.skyBg);

    // Re-tone the distant silhouette occasionally (it tracks the fog colour).
    if (this.elapsed - this.lastSkyUpdate >= 0.6) {
      this.lastSkyUpdate = this.elapsed;
      this.skyline.setAtmosphere(this.skyFog.getHex());
    }
  }

  // -------------------------------------------------------------------------
  // Cinematic auto-tour path
  // -------------------------------------------------------------------------

  /** Build a closed, inward-looking tour loop around the newest monuments. */
  private ensureCinemaPath(): void {
    const ids = Array.from(this.records.keys());
    if (ids.length === 0) return;
    ids.sort((a, b) => b - a);
    const picks = ids.slice(0, 10);

    const center = new THREE.Vector3();
    for (const id of picks) {
      const c = getParcelCoords(id);
      center.add(this.scratch.set(c.worldX, 0, c.worldZ));
    }
    center.multiplyScalar(1 / picks.length);

    let maxDist = 0;
    for (const id of picks) {
      const c = getParcelCoords(id);
      maxDist = Math.max(maxDist, Math.hypot(c.worldX - center.x, c.worldZ - center.z));
    }
    const radius = clamp(maxDist + 240, 300, 700);

    const ring = 8;
    const points: THREE.Vector3[] = [];
    for (let i = 0; i < ring; i++) {
      const ang = (i / ring) * Math.PI * 2;
      points.push(
        new THREE.Vector3(
          center.x + Math.cos(ang) * radius,
          76 + Math.sin(ang * 2) * 24,
          center.z + Math.sin(ang) * radius,
        ),
      );
    }
    this.controller.setCinemaPath(points, new THREE.Vector3(center.x, 34, center.z));
  }

  // -------------------------------------------------------------------------
  // Instrumentation (selection / hover / survey)
  // -------------------------------------------------------------------------

  private recordOrNull(id: number | null): LedgerRecord | null {
    return id == null ? null : this.records.get(id) ?? null;
  }

  private applySelectionFrame(): void {
    this.disposeSelectionFrame();
    if (this.selectedId == null) return;
    const record = this.records.get(this.selectedId);
    if (!record) return;
    const coords = getParcelCoords(this.selectedId);
    const height = heightMetersFromClass(record.heightClass);
    this.selectionFrame = this.buildFrame(coords.worldX, coords.worldZ, height, CRIMSON, 0.95);
    this.scene.add(this.selectionFrame);
  }

  private applySurveyBeam(): void {
    this.disposeSurveyBeam();
    if (this.myMonumentId == null) return;
    const record = this.records.get(this.myMonumentId);
    if (!record) return;
    const coords = getParcelCoords(this.myMonumentId);
    this.surveyBeam = this.buildSurveyBeam(coords.worldX, coords.worldZ);
    this.scene.add(this.surveyBeam);
  }

  private frameTo(monumentId: number): void {
    const record = this.records.get(monumentId);
    if (!record) return;
    const coords = getParcelCoords(monumentId);
    const height = heightMetersFromClass(record.heightClass);

    const distance = clamp(height * 2.0, 60, 320);
    const azimuth = 0.72;
    const elevation = 0.52;
    const cosEl = Math.cos(elevation);
    const target = new THREE.Vector3(coords.worldX, height * 0.45, coords.worldZ);
    const position = new THREE.Vector3(
      coords.worldX + Math.sin(azimuth) * cosEl * distance,
      height * 0.45 + Math.sin(elevation) * distance,
      coords.worldZ + Math.cos(azimuth) * cosEl * distance,
    );
    this.controller.flyTo(position, target, 1.4);
  }

  private buildFrame(
    x: number,
    z: number,
    height: number,
    color: number,
    opacity: number,
  ): THREE.LineSegments {
    const w = PARCEL_SIZE * 1.04;
    const h = clamp(height * 0.4, 6, 40);
    const box = new THREE.BoxGeometry(w, h, w);
    const geo = new THREE.EdgesGeometry(box);
    box.dispose();
    const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity });
    const seg = new THREE.LineSegments(geo, mat);
    seg.position.set(x, h / 2, z);
    return seg;
  }

  private buildSurveyBeam(x: number, z: number): THREE.Group {
    const group = new THREE.Group();
    const height = 900;
    const mat = new THREE.MeshBasicMaterial({
      color: CRIMSON,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
    });
    const beamGeo = new THREE.CylinderGeometry(0.6, 0.6, height, 6, 1, true);
    const beam = new THREE.Mesh(beamGeo, mat);
    beam.position.set(x, height / 2, z);
    group.add(beam);

    const ringGeo = new THREE.TorusGeometry(PARCEL_SIZE * 0.6, 0.5, 4, 24).rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(ringGeo, mat);
    ring.position.set(x, 0.4, z);
    group.add(ring);
    return group;
  }

  private buildPerimeter(monumentId: number): { group: THREE.Group; mat: THREE.LineBasicMaterial } {
    const coords = getParcelCoords(monumentId);
    const s = PARCEL_SIZE * 0.56;
    const x = coords.worldX;
    const z = coords.worldZ;
    const y = 0.06;
    const corners = [
      new THREE.Vector3(x - s, y, z - s),
      new THREE.Vector3(x + s, y, z - s),
      new THREE.Vector3(x + s, y, z + s),
      new THREE.Vector3(x - s, y, z + s),
    ];
    const points = [
      corners[0],
      corners[1],
      corners[1],
      corners[2],
      corners[2],
      corners[3],
      corners[3],
      corners[0],
    ];
    const geo = new THREE.BufferGeometry().setFromPoints(points);
    const mat = new THREE.LineBasicMaterial({ color: CRIMSON, transparent: true, opacity: 1 });
    const group = new THREE.Group();
    group.add(new THREE.LineSegments(geo, mat));
    return { group, mat };
  }

  // -------------------------------------------------------------------------
  // Picking
  // -------------------------------------------------------------------------

  private handlePointerDown = (e: PointerEvent): void => {
    this.pointerDownX = e.clientX;
    this.pointerDownY = e.clientY;
  };

  private handlePointerUp = (e: PointerEvent): void => {
    const dx = e.clientX - this.pointerDownX;
    const dy = e.clientY - this.pointerDownY;
    if (dx * dx + dy * dy > 25) return; // treat as a drag, not a click
    this.selectMonument(this.raycastId(e));
  };

  private handlePointerMove = (e: PointerEvent): void => {
    const now = performance.now();
    if (now - this.lastHover < HOVER_THROTTLE_MS) return;
    this.lastHover = now;

    const id = this.raycastId(e);
    if (id === this.hoveredId) return;
    this.hoveredId = id;

    this.disposeHoverFrame();
    if (id != null) {
      const record = this.records.get(id);
      if (record) {
        const coords = getParcelCoords(id);
        const height = heightMetersFromClass(record.heightClass);
        this.hoverFrame = this.buildFrame(coords.worldX, coords.worldZ, height, CRIMSON, 0.45);
        this.scene.add(this.hoverFrame);
      }
    }
    this.callbacks.onHover?.(this.recordOrNull(id));
  };

  private handleResize = (): void => {
    this.resize();
  };

  private raycastId(e: PointerEvent): number | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);

    const targets: THREE.Object3D[] = [];
    for (const group of this.sectors.values()) targets.push(group);
    for (const entry of this.liveGroups.values()) targets.push(entry.group);

    const hits = this.raycaster.intersectObjects(targets, true);
    for (const hit of hits) {
      const id = this.idFromHit(hit);
      if (id != null) return id;
    }
    return null;
  }

  private idFromHit(hit: THREE.Intersection): number | null {
    let node: THREE.Object3D | null = hit.object;
    while (node) {
      const id = node.userData.monumentId;
      if (typeof id === "number") return id;
      node = node.parent;
    }

    const mesh = hit.object as THREE.Mesh;
    const geo = mesh.geometry;
    const attr = geo.getAttribute("aMonumentId");
    if (attr && hit.face) return attr.getX(hit.face.a);

    // Fallback: resolve via the spatial parcel hashmap.
    return this.monumentAtWorld(hit.point.x, hit.point.z);
  }

  private monumentAtWorld(x: number, z: number): number | null {
    const gx = gridFromAxis(x);
    const gz = gridFromAxis(z);
    return this.parcelIndex.get(`${gx},${gz}`) ?? null;
  }

  // -------------------------------------------------------------------------
  // Disposal helpers
  // -------------------------------------------------------------------------

  private removeObject(obj: THREE.Object3D): void {
    this.scene.remove(obj);
    obj.traverse((child) => {
      const geometry = (child as { geometry?: THREE.BufferGeometry }).geometry;
      if (geometry) geometry.dispose();
    });
  }

  private removeAndDisposeMaterial(obj: THREE.Object3D): void {
    this.scene.remove(obj);
    obj.traverse((child) => {
      const holder = child as {
        geometry?: THREE.BufferGeometry;
        material?: THREE.Material | THREE.Material[];
      };
      if (holder.geometry) holder.geometry.dispose();
      const material = holder.material;
      if (Array.isArray(material)) {
        for (const m of material) m.dispose();
      } else if (material) {
        material.dispose();
      }
    });
  }

  private disposeSelectionFrame(): void {
    if (this.selectionFrame) {
      this.removeAndDisposeMaterial(this.selectionFrame);
      this.selectionFrame = null;
    }
  }

  private disposeHoverFrame(): void {
    if (this.hoverFrame) {
      this.removeAndDisposeMaterial(this.hoverFrame);
      this.hoverFrame = null;
    }
  }

  private disposeSurveyBeam(): void {
    if (this.surveyBeam) {
      this.removeAndDisposeMaterial(this.surveyBeam);
      this.surveyBeam = null;
    }
  }
}
