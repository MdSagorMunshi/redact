/**
 * REDACT — web/src/engine/CameraController.ts
 *
 * Imperative camera rig with three navigation modes and a smooth fly-to:
 *   - ORBIT: damped spherical orbit, zoom 18m..650m, ground clamp y >= 3m.
 *   - FLY:   WASD free drone + Q/E up/down, Shift 2.5x boost, drag mouse look.
 *   - WALK:  street-level perspective locked to y = 1.7m eye height.
 *   - flyTo: easeInOutCubic interpolation over 1.4s to a 3/4 architectural angle.
 *
 * No React, no OrbitControls dependency — fully deterministic and disposable.
 */

import * as THREE from "three";

export type CameraMode = "ORBIT" | "FLY" | "WALK";

const MIN_DISTANCE = 18;
const MAX_DISTANCE = 650;
const ORBIT_GROUND_MIN = 3;
const WALK_EYE_HEIGHT = 1.7;
const FLY_GROUND_MIN = 1.5;
const FLY_SPEED = 42;
const WALK_SPEED = 13;
const BOOST = 2.5;
const DAMP = 8;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

const MOVE_KEYS = new Set([
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "KeyQ",
  "KeyE",
  "ShiftLeft",
  "ShiftRight",
]);

export class CameraController {
  readonly camera: THREE.PerspectiveCamera;

  private readonly dom: HTMLElement;
  private readonly onModeChange?: (mode: CameraMode) => void;

  private mode: CameraMode = "ORBIT";

  // Orbit state.
  private readonly target = new THREE.Vector3(0, 18, 0);
  private theta = 0;
  private phi = 1.05;
  private distance = 220;
  private desiredTheta = 0;
  private desiredPhi = 1.05;
  private desiredDistance = 220;

  // Free-look state (FLY / WALK).
  private yaw = 0;
  private pitch = -0.15;

  // Input state.
  private readonly keys = new Set<string>();
  private dragging = false;
  private dragButton = 0;
  private lastX = 0;
  private lastY = 0;

  // Fly-to state.
  private flying = false;
  private flyT = 0;
  private flyDuration = 1.4;
  private readonly flyFromPos = new THREE.Vector3();
  private readonly flyToPos = new THREE.Vector3();
  private readonly flyFromTarget = new THREE.Vector3();
  private readonly flyToTarget = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3(0, 18, 0);

  // Scratch.
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, "YXZ");

  constructor(
    camera: THREE.PerspectiveCamera,
    domElement: HTMLElement,
    onModeChange?: (mode: CameraMode) => void,
  ) {
    this.camera = camera;
    this.dom = domElement;
    this.onModeChange = onModeChange;

    this.syncOrbitFromCamera();
    this.dom.addEventListener("pointerdown", this.handlePointerDown);
    this.dom.addEventListener("pointermove", this.handlePointerMove);
    this.dom.addEventListener("pointerup", this.handlePointerUp);
    this.dom.addEventListener("pointercancel", this.handlePointerUp);
    this.dom.addEventListener("wheel", this.handleWheel, { passive: false });
    this.dom.addEventListener("contextmenu", this.handleContextMenu);
    window.addEventListener("keydown", this.handleKeyDown);
    window.addEventListener("keyup", this.handleKeyUp);
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  setMode(mode: CameraMode): void {
    if (mode === this.mode) return;
    if (mode === "ORBIT") {
      this.syncOrbitFromCamera();
    } else {
      this.syncFreeLookFromCamera();
    }
    this.mode = mode;
    this.onModeChange?.(mode);
  }

  getMode(): CameraMode {
    return this.mode;
  }

  isFlying(): boolean {
    return this.flying;
  }

  getTarget(out: THREE.Vector3): THREE.Vector3 {
    if (this.flying) return out.copy(this.lookTarget);
    if (this.mode === "ORBIT") return out.copy(this.target);
    this.camera.getWorldDirection(this.tmpA);
    return out.copy(this.camera.position).addScaledVector(this.tmpA, 40);
  }

  /** Smoothly interpolate camera position + look target to a new framing. */
  flyTo(position: THREE.Vector3, target: THREE.Vector3, duration = 1.4): void {
    this.flying = true;
    this.flyT = 0;
    this.flyDuration = Math.max(0.001, duration);
    this.flyFromPos.copy(this.camera.position);
    this.flyToPos.copy(position);
    this.getTarget(this.flyFromTarget);
    this.flyToTarget.copy(target);
  }

  update(dt: number): void {
    if (this.flying) {
      this.updateFlyTo(dt);
      return;
    }

    if (this.mode === "ORBIT") {
      this.updateOrbit(dt);
    } else {
      this.updateFreeMove(dt);
    }
  }

  dispose(): void {
    this.dom.removeEventListener("pointerdown", this.handlePointerDown);
    this.dom.removeEventListener("pointermove", this.handlePointerMove);
    this.dom.removeEventListener("pointerup", this.handlePointerUp);
    this.dom.removeEventListener("pointercancel", this.handlePointerUp);
    this.dom.removeEventListener("wheel", this.handleWheel);
    this.dom.removeEventListener("contextmenu", this.handleContextMenu);
    window.removeEventListener("keydown", this.handleKeyDown);
    window.removeEventListener("keyup", this.handleKeyUp);
    this.keys.clear();
  }

  // -------------------------------------------------------------------------
  // Internal update
  // -------------------------------------------------------------------------

  private updateOrbit(dt: number): void {
    const k = Math.min(1, dt * DAMP);
    this.theta += (this.desiredTheta - this.theta) * k;
    this.phi += (this.desiredPhi - this.phi) * k;
    this.distance += (this.desiredDistance - this.distance) * k;

    const sinPhi = Math.sin(this.phi);
    const px = this.target.x + this.distance * sinPhi * Math.sin(this.theta);
    const py = this.target.y + this.distance * Math.cos(this.phi);
    const pz = this.target.z + this.distance * sinPhi * Math.cos(this.theta);
    this.camera.position.set(px, Math.max(py, ORBIT_GROUND_MIN), pz);
    this.camera.lookAt(this.target);
    this.lookTarget.copy(this.target);
  }

  private updateFreeMove(dt: number): void {
    this.tmpEuler.set(this.pitch, this.yaw, 0);
    this.camera.quaternion.setFromEuler(this.tmpEuler);

    const boosted = this.keys.has("ShiftLeft") || this.keys.has("ShiftRight");
    const base = this.mode === "WALK" ? WALK_SPEED : FLY_SPEED;
    const step = base * (boosted ? BOOST : 1) * dt;

    this.camera.getWorldDirection(this.tmpA); // forward
    this.tmpB.setFromMatrixColumn(this.camera.matrix, 0); // right

    const fwd = (this.keys.has("KeyW") ? 1 : 0) - (this.keys.has("KeyS") ? 1 : 0);
    const strafe = (this.keys.has("KeyD") ? 1 : 0) - (this.keys.has("KeyA") ? 1 : 0);

    if (this.mode === "WALK") {
      this.tmpA.y = 0;
      this.tmpA.normalize();
      this.tmpB.y = 0;
      this.tmpB.normalize();
      this.camera.position.addScaledVector(this.tmpA, fwd * step);
      this.camera.position.addScaledVector(this.tmpB, strafe * step);
      this.camera.position.y = WALK_EYE_HEIGHT;
    } else {
      const vert = (this.keys.has("KeyE") ? 1 : 0) - (this.keys.has("KeyQ") ? 1 : 0);
      this.camera.position.addScaledVector(this.tmpA, fwd * step);
      this.camera.position.addScaledVector(this.tmpB, strafe * step);
      this.camera.position.y += vert * step;
      if (this.camera.position.y < FLY_GROUND_MIN) this.camera.position.y = FLY_GROUND_MIN;
    }
  }

  private updateFlyTo(dt: number): void {
    this.flyT += dt / this.flyDuration;
    const t = Math.min(1, this.flyT);
    const e = easeInOutCubic(t);
    this.camera.position.lerpVectors(this.flyFromPos, this.flyToPos, e);
    this.lookTarget.lerpVectors(this.flyFromTarget, this.flyToTarget, e);
    this.camera.lookAt(this.lookTarget);

    if (t >= 1) {
      this.flying = false;
      this.target.copy(this.flyToTarget);
      if (this.mode === "ORBIT") {
        this.syncOrbitFromCamera();
      } else {
        this.syncFreeLookFromCamera();
      }
    }
  }

  private syncOrbitFromCamera(): void {
    this.tmpA.copy(this.camera.position).sub(this.target);
    const dist = Math.max(MIN_DISTANCE, this.tmpA.length());
    this.distance = dist;
    this.desiredDistance = dist;
    const theta = Math.atan2(this.tmpA.x, this.tmpA.z);
    const phi = Math.acos(clamp(this.tmpA.y / dist, -1, 1));
    this.theta = theta;
    this.desiredTheta = theta;
    this.phi = clamp(phi, 0.12, 1.52);
    this.desiredPhi = this.phi;
  }

  private syncFreeLookFromCamera(): void {
    this.camera.getWorldDirection(this.tmpA);
    this.yaw = Math.atan2(-this.tmpA.x, -this.tmpA.z);
    this.pitch = Math.asin(clamp(this.tmpA.y, -1, 1));
  }

  private panTarget(dx: number, dy: number): void {
    this.camera.getWorldDirection(this.tmpA);
    this.tmpA.y = 0;
    if (this.tmpA.lengthSq() < 1e-6) this.tmpA.set(0, 0, -1);
    this.tmpA.normalize();
    this.tmpB.setFromMatrixColumn(this.camera.matrix, 0);
    const scale = this.distance * 0.0016;
    this.target.addScaledVector(this.tmpB, -dx * scale);
    this.target.addScaledVector(this.tmpA, dy * scale);
    this.desiredTheta = Math.atan2(
      this.camera.position.x - this.target.x,
      this.camera.position.z - this.target.z,
    );
  }

  // -------------------------------------------------------------------------
  // Event handlers
  // -------------------------------------------------------------------------

  private handlePointerDown = (e: PointerEvent): void => {
    this.dragging = true;
    this.dragButton = e.button;
    this.lastX = e.clientX;
    this.lastY = e.clientY;
    try {
      this.dom.setPointerCapture(e.pointerId);
    } catch {
      /* pointer capture is best-effort */
    }
  };

  private handlePointerMove = (e: PointerEvent): void => {
    if (!this.dragging || this.flying) return;
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX;
    this.lastY = e.clientY;

    if (this.mode === "ORBIT") {
      if (this.dragButton === 0) {
        this.desiredTheta -= dx * 0.005;
        this.desiredPhi = clamp(this.desiredPhi - dy * 0.005, 0.12, 1.52);
      } else {
        this.panTarget(dx, dy);
      }
    } else {
      this.yaw -= dx * 0.0035;
      this.pitch = clamp(this.pitch - dy * 0.0035, -1.5, 1.5);
    }
  };

  private handlePointerUp = (e: PointerEvent): void => {
    this.dragging = false;
    try {
      this.dom.releasePointerCapture(e.pointerId);
    } catch {
      /* best-effort */
    }
  };

  private handleWheel = (e: WheelEvent): void => {
    if (this.flying || this.mode !== "ORBIT") return;
    e.preventDefault();
    this.desiredDistance = clamp(
      this.desiredDistance * Math.pow(1.0015, e.deltaY),
      MIN_DISTANCE,
      MAX_DISTANCE,
    );
  };

  private handleContextMenu = (e: Event): void => {
    e.preventDefault();
  };

  private handleKeyDown = (e: KeyboardEvent): void => {
    const el = e.target as HTMLElement | null;
    const tag = el?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;

    if (e.code === "KeyF") {
      this.setMode("FLY");
      return;
    }
    if (e.code === "KeyG") {
      this.setMode("WALK");
      return;
    }
    if (MOVE_KEYS.has(e.code)) {
      this.keys.add(e.code);
    }
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };
}
