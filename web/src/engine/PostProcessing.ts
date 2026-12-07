/**
 * REDACT — web/src/engine/PostProcessing.ts
 *
 * The bloom / atmosphere post chain. Runs the whole scene through an HDR
 * EffectComposer so the sodium-amber emissive slots, bollards and traffic
 * headlights actually GLOW instead of reading as flat orange boxes:
 *
 *   RenderPass (linear HDR)  ->  UnrealBloomPass  ->  HazeShader  ->  OutputPass
 *
 *   - UnrealBloomPass: high threshold so only genuinely emissive surfaces bloom.
 *   - HazeShader: gentle desaturate + concrete-haze tint + vignette + film grain.
 *   - OutputPass: applies `renderer.toneMapping` (ACES) + exposure + sRGB. MUST
 *     be the final pass — it is the only place tone mapping / colour space
 *     conversion happens once the scene is rendered to an offscreen target.
 *
 * Adaptive quality can disable the bloom + haze passes at runtime without
 * tearing the pipeline down. LOCKED PALETTE ONLY — the haze tint is a neutral
 * concrete gray-green, never a saturated hue.
 */

import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";

/** Concrete-haze + vignette + grain composite, evaluated in linear HDR space. */
const HazeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uTime: { value: 0 },
    uVignette: { value: 0.92 },
    uDesaturate: { value: 0.14 },
    uGrain: { value: 0.02 },
    uTint: { value: new THREE.Color(0x9aa096) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uTime;
    uniform float uVignette;
    uniform float uDesaturate;
    uniform float uGrain;
    uniform vec3 uTint;
    varying vec2 vUv;

    float hash(vec2 p) {
      return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
    }

    void main() {
      vec4 color = texture2D(tDiffuse, vUv);

      // Faint concrete haze: pull toward luminance, then bleed the gray-green tint.
      float lum = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
      color.rgb = mix(color.rgb, vec3(lum), uDesaturate);
      color.rgb = mix(color.rgb, color.rgb * uTint, 0.12);

      // Square-ish vignette so the frame edges fall into the void.
      vec2 d = vUv - 0.5;
      float vig = smoothstep(0.95, 0.28, length(d) * uVignette);
      color.rgb *= mix(1.0, vig, 0.5);

      // Subtle animated film grain.
      float g = hash(vUv * vec2(1024.0, 1024.0) + uTime) - 0.5;
      color.rgb += g * uGrain;

      gl_FragColor = color;
    }
  `,
};

export class PostProcessing {
  readonly composer: EffectComposer;
  readonly bloom: UnrealBloomPass;
  readonly haze: ShaderPass;

  private bloomEnabled = true;

  constructor(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    width: number,
    height: number,
  ) {
    // Multisampled half-float target restores the AA lost by rendering offscreen.
    const target = new THREE.WebGLRenderTarget(Math.max(1, width), Math.max(1, height), {
      type: THREE.HalfFloatType,
      samples: 4,
    });
    this.composer = new EffectComposer(renderer, target);

    this.composer.addPass(new RenderPass(scene, camera));

    this.bloom = new UnrealBloomPass(
      new THREE.Vector2(Math.max(1, width), Math.max(1, height)),
      0.62, // strength
      0.7, // radius
      0.82, // threshold — tuned so only emissive sodium/crimson blooms
    );
    this.composer.addPass(this.bloom);

    this.haze = new ShaderPass(HazeShader);
    this.composer.addPass(this.haze);

    // OutputPass MUST be last: it is the sole tone-map + sRGB conversion stage.
    this.composer.addPass(new OutputPass());

    this.composer.setPixelRatio(renderer.getPixelRatio());
    this.composer.setSize(width, height);
  }

  setSize(width: number, height: number): void {
    this.composer.setSize(width, height);
  }

  setPixelRatio(pixelRatio: number): void {
    this.composer.setPixelRatio(pixelRatio);
  }

  setBloomEnabled(enabled: boolean): void {
    this.bloomEnabled = enabled;
    this.bloom.enabled = enabled;
  }

  isBloomEnabled(): boolean {
    return this.bloomEnabled;
  }

  setHazeEnabled(enabled: boolean): void {
    this.haze.enabled = enabled;
  }

  setTime(seconds: number): void {
    this.haze.uniforms.uTime.value = seconds;
  }

  render(deltaSeconds: number): void {
    this.composer.render(deltaSeconds);
  }

  dispose(): void {
    this.bloom.dispose();
    this.haze.dispose();
    this.composer.dispose();
  }
}
