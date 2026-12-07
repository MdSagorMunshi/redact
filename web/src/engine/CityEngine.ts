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

  private readonly concreteTextures: ConcreteTextureSet;
  private readonly deckTextures: DeckTextureSet;

  private readonly sun: THREE.DirectionalLight;
  private readonly sunTarget: THREE.Object3D;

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
    this.scene.background = new THREE.Color(VOID_COLOR);
    this.scene.fog = new THREE.FogExp2(FOG_COLOR, 0.0021);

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
    this.scene.add(hemi);

    const rim = new THREE.DirectionalLight(RIM_COLOR, 0.4);
    rim.position.set(-1, 0.6, -1);
    this.scene.add(rim);

    // ---- Procedural textures + architecture ----
    const anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.concreteTextures = createConcreteTextures(anisotropy);
    this.deckTextures = createDeckTextures(anisotropy);

    this.builder = new MonolithBuilder({ textures: this.concreteTextures });

    this.deck = new UrbanDeck(this.deckTextures);
    this.scene.add(this.deck.group);

    this.controller = new CameraController(this.camera, canvas, (mode) => {
      this.callbacks.onCameraModeChange?.(mode);
    });

    this.audio = new AmbientAudio();

    // ---- Interaction ----
    canvas.addEventListener("pointerdown", this.handlePointerDown);
    canvas.addEventListener("pointerup", this.handlePointerUp);
    canvas.addEventListener("pointermove", this.handlePointerMove);
    window.addEventListener("resize", this.handleResize);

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
    this.running = true;
    this.lastTime = performance.now();
    this.raf = requestAnimationFrame(this.animate);
  }

  dispose(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;

    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener("resize", this.handleResize);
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

    this.disposeSelectionFrame();
    this.disposeHoverFrame();
    this.disposeSurveyBeam();

    this.controller.dispose();
    this.audio.dispose();
    this.deck.dispose();
    this.builder.dispose();
    disposeTextureSet(this.concreteTextures);
    disposeTextureSet(this.deckTextures);
    this.renderer.dispose();
  }

  resize(): void {
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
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

    this.updateRise(now);
    this.controller.update(dt);
    this.updateSun();
    this.renderer.render(this.scene, this.camera);
  };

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

    this.applySelectionFrame();
    this.applySurveyBeam();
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
    this.sun.position.set(this.scratch.x - 220, this.scratch.y + 360, this.scratch.z - 140);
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
