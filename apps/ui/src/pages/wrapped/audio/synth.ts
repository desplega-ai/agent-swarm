/**
 * Pure sample renderers for the sound effects, ported from the audio lab. No
 * Web Audio in here, so the same code runs in the browser and under Bun.
 * Output is mono Float32.
 */
import type { SfxName } from "./index";

export const SFX_SAMPLE_RATE = 44100;

const TAU = Math.PI * 2;
const hz = (m: number) => 440 * 2 ** ((m - 69) / 12);

const SFX_KIND: Record<SfxName, string> = {
  tick: "tick",
  print: "receipt",
  reveal: "flip",
  fanfare: "fanfare",
};

/** Renders one sound effect (a few thousand to ~100k samples). `step` raises the tick pitch (0 to 3). */
export function renderSfx(name: SfxName, step = 0, SR = SFX_SAMPLE_RATE): Float32Array {
  const kind = SFX_KIND[name];
  let ns = 777;
  const noise = () => {
    ns = (Math.imul(ns, 1103515245) + 12345) >>> 0;
    return ns / 2147483648 - 1;
  };
  const buf = (sec: number) => new Float32Array(Math.ceil(sec * SR));
  const bp = (fc: number, q: number) => ({
    a: 0,
    b: 0,
    w: 2 * Math.sin((Math.PI * Math.min(fc, SR * 0.2)) / SR),
    q,
  });
  const bpStep = (s: { a: number; b: number; w: number; q: number }, x: number) => {
    s.a += s.w * (x - s.a - s.b / s.q);
    s.b += s.w * s.a;
    return s.a;
  };
  const finish = (out: Float32Array, peakTo: number) => {
    let p = 1e-9;
    for (let i = 0; i < out.length; i++) p = Math.max(p, Math.abs(out[i]));
    const g = peakTo / p;
    const fo = Math.min(out.length, Math.round(0.01 * SR));
    for (let j = 0; j < out.length; j++) {
      out[j] *= g;
      if (j >= out.length - fo) out[j] *= (out.length - 1 - j) / fo;
    }
    return out;
  };

  if (kind === "tick") {
    const f = [1175, 1397, 1760, 2093][Math.max(0, Math.min(3, step))];
    const out = buf(0.12);
    for (let i = 0; i < out.length; i++) {
      const t = i / SR;
      const e = Math.min(1, i / 30) * Math.exp(-t / 0.022);
      out[i] =
        (Math.sin(TAU * f * t) + 0.35 * Math.sin(TAU * f * 2 * t) * Math.exp(-t / 0.008)) * e;
      if (i < 60) out[i] += noise() * 0.3 * (1 - i / 60);
    }
    return finish(out, 0.7);
  }
  if (kind === "receipt") {
    const o = buf(1.15);
    const f1 = bp(3200, 2.5);
    const f2 = bp(900, 1.2);
    let motor = 0;
    for (let r = 0; r < o.length; r++) {
      const tt = r / SR;
      let v = 0;
      if (tt < 0.95 && tt % 0.16 < 0.12) {
        const pin = (tt * 62) % 1;
        if (pin < 0.22) v += bpStep(f1, noise()) * (1 - pin / 0.22) * 1.2;
        else bpStep(f1, 0);
        motor += (TAU * (190 + 30 * Math.sin(tt * 9))) / SR;
        v +=
          (Math.sin(motor) * 0.5 + Math.sin(motor * 2) * 0.25 + Math.sin(motor * 3) * 0.12) * 0.12;
      } else bpStep(f1, 0);
      if (tt > 0.97 && tt < 1.12)
        v += bpStep(f2, noise()) * Math.sin((Math.PI * (tt - 0.97)) / 0.15) * 0.9;
      else bpStep(f2, 0);
      o[r] = v;
    }
    return finish(o, 0.75);
  }
  if (kind === "flip") {
    const o = buf(0.42);
    const sw = bp(800, 1.5);
    let th = 0;
    for (let q = 0; q < o.length; q++) {
      const t = q / SR;
      let v = 0;
      if (t < 0.2) {
        sw.w = 2 * Math.sin((Math.PI * (700 + 3200 * (t / 0.2))) / SR);
        v += bpStep(sw, noise()) * Math.sin((Math.PI * t) / 0.2) * 0.8;
      }
      if (t >= 0.19) {
        const u = t - 0.19;
        th += (TAU * (150 * Math.exp(-u / 0.05) + 70)) / SR;
        v += Math.sin(th) * Math.exp(-u / 0.05) * 0.9;
        if (u < 0.012) v += noise() * 0.5 * (1 - u / 0.012);
      }
      o[q] = v;
    }
    return finish(o, 0.75);
  }
  // fanfare
  const fan = buf(2.6);
  const starts = [0, 0, 0.08, 0.16, 0.24, 0.32];
  [50, 62, 66, 69, 74, 78].forEach((m, n) => {
    const fr = hz(m);
    const s0 = Math.round(starts[n] * SR);
    let ph = 0;
    for (let i = s0; i < fan.length; i++) {
      const t = (i - s0) / SR;
      const amp =
        Math.min(1, t / 0.03) *
        (t < 1.4 ? 1 - 0.25 * Math.min(1, t / 0.4) : 0.75 * Math.exp(-(t - 1.4) / 0.3));
      const bright = 0.25 + 0.6 * Math.exp(-t / 0.12);
      ph += (TAU * fr * (1 + 0.004 * Math.sin(TAU * 5.2 * t) * Math.min(1, t / 0.4))) / SR;
      let v = 0;
      for (let k = 1; k <= 14; k++) {
        if (fr * k > SR * 0.42) break;
        v += (Math.sin(ph * k) / k) * Math.exp(-(k - 1) * (1 - bright) * 0.9);
      }
      fan[i] += v * amp * (n === 0 ? 0.6 : 0.35);
    }
  });
  const cym = bp(7000, 0.8);
  for (let c = 0; c < fan.length; c++)
    fan[c] += bpStep(cym, noise()) * 0.12 * Math.exp(-c / SR / 0.6);
  // Small comb reverb.
  const lens = [1557, 1617, 1491, 1422].map((l) => Math.round((l * SR) / 44100));
  const bs = lens.map((l) => new Float32Array(l));
  const ps = [0, 0, 0, 0];
  const wet = new Float32Array(fan.length);
  for (let i = 0; i < fan.length; i++) {
    let acc = 0;
    for (let k = 0; k < 4; k++) {
      const o = bs[k][ps[k]];
      bs[k][ps[k]] = fan[i] * 0.3 + o * 0.78;
      ps[k] = (ps[k] + 1) % lens[k];
      acc += o;
    }
    wet[i] = acc * 0.25;
  }
  for (let j = 0; j < fan.length; j++) fan[j] += wet[j] * 0.5;
  return finish(fan, 0.8);
}
