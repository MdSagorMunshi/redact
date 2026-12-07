/**
 * REDACT — web/src/engine/ConcreteTextures.ts
 *
 * Procedural, tileable 512x512 offscreen HTML5 CanvasTexture maps generated at
 * startup. ZERO external image downloads. All maps use RepeatWrapping and the
 * renderer's anisotropic filtering so raw béton brut reads as matte, tactile,
 * board-formed concrete.
 *
 * Exposes standalone generators (no global state) so the engine can own and
 * deterministically dispose the textures it builds.
 */

import * as THREE from "three";
import { mulberry32 } from "@shared/binary-schema";

const TEX_SIZE = 512;

export interface ConcreteTextureSet {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
}

export interface DeckTextureSet {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
}

interface Surface {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

function createSurface(): Surface {
  const canvas = document.createElement("canvas");
  canvas.width = TEX_SIZE;
  canvas.height = TEX_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("REDACT: 2D canvas context unavailable for concrete textures");
  }
  return { canvas, ctx };
}

/** Draw a feature 9 times (wrapped) so strokes never break across tile seams. */
function wrapDraw(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  draw: (c: CanvasRenderingContext2D) => void,
): void {
  for (let ox = -1; ox <= 1; ox++) {
    for (let oy = -1; oy <= 1; oy++) {
      ctx.save();
      ctx.translate(x + ox * TEX_SIZE, y + oy * TEX_SIZE);
      draw(ctx);
      ctx.restore();
    }
  }
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

/** Apply per-pixel multiplicative/offset grain to the current canvas contents. */
function applyGrain(ctx: CanvasRenderingContext2D, rng: () => number, amount: number): void {
  const img = ctx.getImageData(0, 0, TEX_SIZE, TEX_SIZE);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (rng() - 0.5) * 2 * amount;
    d[i] = clampByte(d[i] + n);
    d[i + 1] = clampByte(d[i + 1] + n);
    d[i + 2] = clampByte(d[i + 2] + n);
  }
  ctx.putImageData(img, 0, 0);
}

/** Write a single-channel value (0..255) into the RGB channels of a canvas. */
function writeValueMap(
  ctx: CanvasRenderingContext2D,
  valueAt: (x: number, y: number) => number,
): void {
  const img = ctx.createImageData(TEX_SIZE, TEX_SIZE);
  const d = img.data;
  for (let y = 0; y < TEX_SIZE; y++) {
    for (let x = 0; x < TEX_SIZE; x++) {
      const v = clampByte(valueAt(x, y));
      const i = (y * TEX_SIZE + x) * 4;
      d[i] = v;
      d[i + 1] = v;
      d[i + 2] = v;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
}

function toTexture(
  canvas: HTMLCanvasElement,
  srgb: boolean,
  anisotropy: number,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = Math.max(1, anisotropy);
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------------------
// Board-formed concrete
// ---------------------------------------------------------------------------

/** Horizontal timber shuttering grain + pour drift + panel seams + tie holes. */
function drawConcreteAlbedo(rng: () => number): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();

  // Base poured concrete value (neutral so the material tint dominates).
  ctx.fillStyle = "#bdbab3";
  ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);

  // Soft value drift between concrete pours.
  for (let i = 0; i < 14; i++) {
    const x = rng() * TEX_SIZE;
    const y = rng() * TEX_SIZE;
    const r = 70 + rng() * 150;
    const light = rng() > 0.5;
    wrapDraw(ctx, x, y, (c) => {
      const g = c.createRadialGradient(0, 0, 0, 0, 0, r);
      g.addColorStop(0, light ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.10)");
      g.addColorStop(1, "rgba(0,0,0,0)");
      c.fillStyle = g;
      c.beginPath();
      c.arc(0, 0, r, 0, Math.PI * 2);
      c.fill();
    });
  }

  // Horizontal timber shuttering boards (16 boards tile perfectly).
  const boardH = TEX_SIZE / 16;
  for (let b = 0; b < 16; b++) {
    const y = b * boardH;
    const shade = 6 + rng() * 12;
    ctx.fillStyle = `rgba(0,0,0,${shade / 255})`;
    ctx.fillRect(0, y + boardH - 2, TEX_SIZE, 2);
    // subtle within-board grain streak
    for (let s = 0; s < 4; s++) {
      const sy = y + rng() * boardH;
      ctx.strokeStyle = `rgba(0,0,0,${(3 + rng() * 6) / 255})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, sy);
      ctx.lineTo(TEX_SIZE, sy + (rng() - 0.5) * 3);
      ctx.stroke();
    }
  }

  // Precast panel seams — 4x4 grid of panels.
  const panel = TEX_SIZE / 4;
  ctx.strokeStyle = "rgba(30,29,27,0.55)";
  ctx.lineWidth = 2;
  for (let i = 0; i <= 4; i++) {
    const p = i * panel;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, TEX_SIZE);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, p);
    ctx.lineTo(TEX_SIZE, p);
    ctx.stroke();
  }

  // Rhythmic tie-rod form holes recessed within each panel.
  for (let px = 0; px < 4; px++) {
    for (let py = 0; py < 4; py++) {
      for (let hx = 0; hx < 2; hx++) {
        for (let hy = 0; hy < 2; hy++) {
          const x = px * panel + panel * (0.32 + hx * 0.36);
          const y = py * panel + panel * (0.32 + hy * 0.36);
          wrapDraw(ctx, x, y, (c) => {
            const g = c.createRadialGradient(0, 0, 0, 0, 0, 4.5);
            g.addColorStop(0, "rgba(20,19,18,0.65)");
            g.addColorStop(0.6, "rgba(60,58,54,0.25)");
            g.addColorStop(1, "rgba(0,0,0,0)");
            c.fillStyle = g;
            c.beginPath();
            c.arc(0, 0, 4.5, 0, Math.PI * 2);
            c.fill();
          });
        }
      }
    }
  }

  // Vertical dark rain-streak weathering descending from panel joints.
  for (let i = 0; i < 40; i++) {
    const x = Math.floor(rng() * 4) * panel + (rng() - 0.5) * 6;
    const len = 80 + rng() * 320;
    const w = 1 + rng() * 3;
    const alpha = 0.05 + rng() * 0.12;
    wrapDraw(ctx, x, 0, (c) => {
      const g = c.createLinearGradient(0, 0, 0, len);
      g.addColorStop(0, `rgba(24,23,22,${alpha})`);
      g.addColorStop(1, "rgba(24,23,22,0)");
      c.fillStyle = g;
      c.fillRect(-w / 2, 0, w, len);
    });
  }

  applyGrain(ctx, rng, 12);
  return canvas;
}

/** Grayscale bump: seam grooves, tie-rod dimples, fine aggregate noise. */
function drawConcreteBump(rng: () => number): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();

  const noise = rng;
  writeValueMap(ctx, (x, y) => {
    let v = 128 + (noise() - 0.5) * 40;
    const panel = TEX_SIZE / 4;
    const inSeamX = Math.abs(((x + panel / 2) % panel) - panel / 2) > panel / 2 - 2.5;
    const inSeamY = Math.abs(((y + panel / 2) % panel) - panel / 2) > panel / 2 - 2.5;
    if (inSeamX || inSeamY) v -= 70;
    const boardH = TEX_SIZE / 16;
    if (Math.abs(((y + boardH / 2) % boardH) - boardH / 2) > boardH / 2 - 1.5) v -= 20;
    return v;
  });

  // Tie-rod dimples.
  const panel = TEX_SIZE / 4;
  for (let px = 0; px < 4; px++) {
    for (let py = 0; py < 4; py++) {
      for (let hx = 0; hx < 2; hx++) {
        for (let hy = 0; hy < 2; hy++) {
          const x = px * panel + panel * (0.32 + hx * 0.36);
          const y = py * panel + panel * (0.32 + hy * 0.36);
          wrapDraw(ctx, x, y, (c) => {
            const g = c.createRadialGradient(0, 0, 0, 0, 0, 5);
            g.addColorStop(0, "rgba(0,0,0,0.85)");
            g.addColorStop(0.5, "rgba(0,0,0,0.35)");
            g.addColorStop(1, "rgba(0,0,0,0)");
            c.fillStyle = g;
            c.beginPath();
            c.arc(0, 0, 5, 0, Math.PI * 2);
            c.fill();
          });
        }
      }
    }
  }

  applyGrain(ctx, rng, 14);
  return canvas;
}

/** Matte mineral roughness map held in the 0.84..0.96 band. */
function drawConcreteRoughness(rng: () => number): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  writeValueMap(ctx, () => {
    const t = rng();
    const value = 0.84 + t * 0.12; // 0.84 .. 0.96
    return value * 255;
  });
  return canvas;
}

// ---------------------------------------------------------------------------
// Urban deck
// ---------------------------------------------------------------------------

/** Large precast paving slabs + dark expansion seams + weathered tarmac grain. */
function drawDeckAlbedo(rng: () => number): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();

  ctx.fillStyle = "#6f6d66";
  ctx.fillRect(0, 0, TEX_SIZE, TEX_SIZE);

  const slabs = 4;
  const s = TEX_SIZE / slabs;
  for (let sx = 0; sx < slabs; sx++) {
    for (let sy = 0; sy < slabs; sy++) {
      const v = 96 + Math.floor(rng() * 26);
      ctx.fillStyle = `rgb(${v},${v - 1},${v - 4})`;
      ctx.fillRect(sx * s + 2, sy * s + 2, s - 4, s - 4);
      // occasional weathering blotch inside the slab
      wrapDraw(ctx, sx * s + s * 0.5, sy * s + s * 0.5, (c) => {
        const g = c.createRadialGradient(0, 0, 0, 0, 0, s * 0.45);
        g.addColorStop(0, "rgba(0,0,0,0.06)");
        g.addColorStop(1, "rgba(0,0,0,0)");
        c.fillStyle = g;
        c.beginPath();
        c.arc(0, 0, s * 0.45, 0, Math.PI * 2);
        c.fill();
      });
    }
  }

  // Dark expansion seams.
  ctx.strokeStyle = "rgba(14,14,13,0.9)";
  ctx.lineWidth = 4;
  for (let i = 0; i <= slabs; i++) {
    const p = i * s;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, TEX_SIZE);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, p);
    ctx.lineTo(TEX_SIZE, p);
    ctx.stroke();
  }

  applyGrain(ctx, rng, 20);
  return canvas;
}

function drawDeckBump(rng: () => number): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  const s = TEX_SIZE / 4;
  writeValueMap(ctx, (x, y) => {
    let v = 140 + (rng() - 0.5) * 50;
    const inSeamX = Math.abs(((x + s / 2) % s) - s / 2) > s / 2 - 3;
    const inSeamY = Math.abs(((y + s / 2) % s) - s / 2) > s / 2 - 3;
    if (inSeamX || inSeamY) v -= 90;
    return v;
  });
  applyGrain(ctx, rng, 12);
  return canvas;
}

function drawDeckRoughness(rng: () => number): HTMLCanvasElement {
  const { canvas, ctx } = createSurface();
  writeValueMap(ctx, () => (0.86 + rng() * 0.1) * 255);
  return canvas;
}

// ---------------------------------------------------------------------------
// Public generators
// ---------------------------------------------------------------------------

export function createConcreteTextures(anisotropy: number, seed = 0x1d17c0de): ConcreteTextureSet {
  const albedoRng = mulberry32(seed);
  const bumpRng = mulberry32(seed ^ 0x5bd1e995);
  const roughRng = mulberry32(seed ^ 0x27d4eb2f);

  return {
    map: toTexture(drawConcreteAlbedo(albedoRng), true, anisotropy),
    bumpMap: toTexture(drawConcreteBump(bumpRng), false, anisotropy),
    roughnessMap: toTexture(drawConcreteRoughness(roughRng), false, anisotropy),
  };
}

export function createDeckTextures(anisotropy: number, seed = 0x2a1b0f77): DeckTextureSet {
  const albedoRng = mulberry32(seed);
  const bumpRng = mulberry32(seed ^ 0x5bd1e995);
  const roughRng = mulberry32(seed ^ 0x27d4eb2f);

  return {
    map: toTexture(drawDeckAlbedo(albedoRng), true, anisotropy),
    bumpMap: toTexture(drawDeckBump(bumpRng), false, anisotropy),
    roughnessMap: toTexture(drawDeckRoughness(roughRng), false, anisotropy),
  };
}

/** Dispose every CanvasTexture in a texture set. */
export function disposeTextureSet(set: ConcreteTextureSet | DeckTextureSet): void {
  set.map.dispose();
  set.bumpMap.dispose();
  set.roughnessMap.dispose();
}
