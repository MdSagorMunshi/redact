/**
 * REDACT — web/src/net/clientSignals.ts
 *
 * Lightweight, non-intrusive browser signal collector. No permission prompts,
 * no audio fingerprinting, no canvas readback. Raw signals NEVER leave the
 * browser as-is: the Worker hashes them irreversibly and discards them.
 */

import type { ClientSignals } from "@shared/protocol";

const USER_AGENT_CAP = 300;
const WEBGL_RENDERER_CAP = 200;

/** Read the unmasked WebGL renderer string, then immediately release the GPU context. */
function readWebglRenderer(): string {
  let gl: WebGLRenderingContext | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    gl =
      (canvas.getContext("webgl") as WebGLRenderingContext | null) ??
      (canvas.getContext("experimental-webgl") as WebGLRenderingContext | null);
    if (!gl) return "unknown";

    let renderer = "";
    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
    if (debugInfo) {
      renderer = String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) ?? "");
    } else {
      renderer = String(gl.getParameter(gl.RENDERER) ?? "");
    }
    return (renderer || "unknown").slice(0, WEBGL_RENDERER_CAP);
  } catch {
    return "unknown";
  } finally {
    // Never leak a GPU context: explicitly lose it and drop the reference.
    try {
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      /* ignore */
    }
    gl = null;
    canvas = null;
  }
}

/** Collect the canonical signal bundle that the Worker will hash. */
export function collectClientSignals(): ClientSignals {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;

  const width = typeof window !== "undefined" ? window.screen?.width ?? 0 : 0;
  const height = typeof window !== "undefined" ? window.screen?.height ?? 0 : 0;
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

  let timezone = "UTC";
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    timezone = "UTC";
  }

  return {
    userAgent: String(nav?.userAgent ?? "").slice(0, USER_AGENT_CAP),
    platform: String(nav?.platform ?? ""),
    language: String(nav?.language ?? ""),
    timezone,
    screen: `${width}x${height}x${dpr}`,
    cores: Number(nav?.hardwareConcurrency ?? 0),
    webglRenderer: readWebglRenderer(),
  };
}
