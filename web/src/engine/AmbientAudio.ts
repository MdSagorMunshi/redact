/**
 * REDACT — web/src/engine/AmbientAudio.ts
 *
 * Optional procedural brutalist ambience synthesized entirely with the native
 * Web Audio API. ZERO external MP3/WAV files, muted by default.
 *
 *   - Filtered pink/brown noise through a slow LFO-modulated bandpass filter
 *     (distant concrete-canyon wind).
 *   - Subtle sub-bass industrial resonance (48 Hz + 72 Hz low-pass filtered
 *     oscillators at very low gain).
 *   - A deep, damped hydraulic thud (55 Hz -> 28 Hz pitch envelope) fired
 *     whenever a new monolith rises live.
 *
 * The AudioContext is created lazily on the first user enable so the browser
 * autoplay policy is never violated. It is deliberately NOT closed on disable
 * so re-enabling is instantaneous.
 */

type WebkitWindow = Window & { webkitAudioContext?: typeof AudioContext };

export class AmbientAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private enabled = false;
  private graphReady = false;

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) {
      this.ensureGraph();
      this.rampUp();
    } else {
      this.rampDown();
    }
  }

  toggle(): boolean {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  /** 55 Hz -> 28 Hz damped hydraulic thud for a live monolith rise. */
  triggerHydraulicThud(): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!this.enabled || !ctx || !master) return;

    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(55, t);
    osc.frequency.exponentialRampToValueAtTime(28, t + 1.2);

    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 160;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(0.6, t + 0.12);
    env.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);

    osc.connect(lp);
    lp.connect(env);
    env.connect(master);
    osc.start(t);
    osc.stop(t + 1.8);
  }

  dispose(): void {
    const ctx = this.ctx;
    if (ctx) void ctx.close();
    this.ctx = null;
    this.master = null;
    this.graphReady = false;
    this.enabled = false;
  }

  // -------------------------------------------------------------------------
  // Internal graph
  // -------------------------------------------------------------------------

  private ensureGraph(): void {
    if (this.graphReady || typeof window === "undefined") return;

    const ctor: typeof AudioContext | undefined =
      (window as WebkitWindow).webkitAudioContext ?? window.AudioContext;
    if (!ctor) return;

    const ctx = new ctor();
    this.ctx = ctx;

    const master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    this.master = master;

    this.buildWind(ctx, master);
    this.buildSubBass(ctx, master);
    this.graphReady = true;
  }

  private rampUp(): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;
    void ctx.resume();
    const t = ctx.currentTime;
    master.gain.cancelScheduledValues(t);
    master.gain.setTargetAtTime(0.5, t, 0.6);
  }

  private rampDown(): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;
    const t = ctx.currentTime;
    master.gain.cancelScheduledValues(t);
    master.gain.setTargetAtTime(0.0001, t, 0.4);
  }

  private buildWind(ctx: AudioContext, out: GainNode): void {
    const src = ctx.createBufferSource();
    src.buffer = this.makeBrownNoise(ctx, 4);
    src.loop = true;

    const band = ctx.createBiquadFilter();
    band.type = "bandpass";
    band.frequency.value = 420;
    band.Q.value = 0.7;

    const windGain = ctx.createGain();
    windGain.gain.value = 0.4;

    // Slow gust LFO modulating the bandpass centre frequency.
    const lfo = ctx.createOscillator();
    lfo.type = "sine";
    lfo.frequency.value = 0.05;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 240;
    lfo.connect(lfoGain);
    lfoGain.connect(band.frequency);

    src.connect(band);
    band.connect(windGain);
    windGain.connect(out);

    src.start();
    lfo.start();
  }

  private buildSubBass(ctx: AudioContext, out: GainNode): void {
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 200;

    const bus = ctx.createGain();
    bus.gain.value = 0.06;
    lp.connect(bus);
    bus.connect(out);

    for (const freq of [48, 72]) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = freq;
      const g = ctx.createGain();
      g.gain.value = 0.5;
      osc.connect(g);
      g.connect(lp);
      osc.start();
    }
  }

  private makeBrownNoise(ctx: AudioContext, seconds: number): AudioBuffer {
    const length = Math.floor(ctx.sampleRate * seconds);
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.5;
    }
    return buffer;
  }
}
