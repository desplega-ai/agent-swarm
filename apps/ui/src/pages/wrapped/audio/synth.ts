/**
 * Pure sample renderers, ported from the audio lab. No Web Audio in here, so
 * the same code runs in the browser and under Bun. Output is mono Float32.
 */
import type { SfxName, TuneInput } from "./index";

export const TUNE_SAMPLE_RATE = 22050;
export const SFX_SAMPLE_RATE = 44100;

const TAU = Math.PI * 2;
const BPM = 108;
const BEAT = 60 / BPM;
const BAR = BEAT * 4;
const STEP = BEAT / 4;
const BARS = 12;
const T0 = 0.12;
const TAIL = 2.2;

/** Pad or cut to `n` finite, non-negative values. */
function fit(arr: readonly number[] | null | undefined, n: number): number[] {
  return Array.from({ length: n }, (_, i) => {
    const v = arr?.[i];
    return typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;
  });
}

/** Half relative (own min to max, log), half absolute (log against `ref`). */
function norm(arr: number[], ref: number): number[] {
  const lg = arr.map((v) => Math.log10(1 + v));
  const mn = Math.min(...lg);
  const mx = Math.max(...lg);
  const ar = Math.log10(1 + ref);
  return lg.map((v) => 0.5 * (mx > mn ? (v - mn) / (mx - mn) : 0.5) + 0.5 * Math.min(1, v / ar));
}

const CHORDS = [
  { bass: 47, pad: [59, 62, 66], pcs: [11, 2, 6] },
  { bass: 43, pad: [55, 59, 62], pcs: [7, 11, 2] },
  { bass: 50, pad: [57, 62, 66], pcs: [2, 6, 9] },
  { bass: 45, pad: [57, 61, 64], pcs: [9, 1, 4] },
];
const PENT = [0, 2, 4, 7, 9];
const SCALE = Array.from({ length: 15 }, (_, i) => 62 + 12 * Math.floor(i / 5) + PENT[i % 5]);
const hz = (m: number) => 440 * 2 ** ((m - 69) / 12);

/**
 * Renders a seamless loop of exactly 12 bars. The closing chord and the reverb
 * tail are folded onto the start of the loop (overlap-add), so the loop point
 * has no cut and no click.
 */
export function renderTune(input: TuneInput, sampleRate = TUNE_SAMPLE_RATE): Float32Array {
  const SR = sampleRate;
  const tasks = fit(input.tasksByMonth, BARS);
  const cost = fit(input.valueByMonth ?? input.tasksByMonth, BARS);
  const hours = fit(input.tasksByHour, 24);

  const LOOP = Math.round(BARS * BAR * SR);
  const S0 = Math.round(T0 * SR);
  const END = T0 + BARS * BAR;
  const N = Math.ceil((END + TAIL) * SR);

  // Deterministic PRNG seeded from the data, so each swarm gets its own tune.
  let seed = 2166136261;
  for (const v of [...tasks, ...cost, ...hours]) {
    seed ^= Math.round(v);
    seed = Math.imul(seed, 16777619) >>> 0;
  }
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let noiseSeed = 12345;
  const noise = () => {
    noiseSeed = (Math.imul(noiseSeed, 1103515245) + 12345) >>> 0;
    return noiseSeed / 2147483648 - 1;
  };

  const tN = norm(tasks, 30000);
  const cN = norm(cost, 30000);
  const hMin = Math.min(...hours);
  const hMax = Math.max(...hours);
  const hN = hours.map((v) => (hMax > hMin ? (v - hMin) / (hMax - hMin) : 0.5));
  const hourAt = (x: number) => {
    const i = Math.floor(x) % 24;
    const f = x - Math.floor(x);
    return hN[i] * (1 - f) + hN[(i + 1) % 24] * f;
  };

  // Chords ordered by cost rank: cheapest quartile vi, then IV, I, costliest V.
  const order = cost.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const chordOf: (typeof CHORDS)[number][] = [];
  order.forEach(([, bar], rank) => {
    chordOf[bar] = CHORDS[Math.min(3, Math.floor((rank * 4) / BARS))];
  });

  const mel = new Float32Array(N);
  const bass = new Float32Array(N);
  const pad = new Float32Array(N);
  const dr = new Float32Array(N);
  const send = new Float32Array(N);
  const duck = new Float32Array(N).fill(1);

  // Additive voice: phasor partials with their own decays, linear attack, hold, exponential release.
  function voice(
    buf: Float32Array,
    t0: number,
    f: number,
    amp: number,
    ratios: number[],
    weights: number[],
    taus: number[],
    attack: number,
    hold: number,
    release: number,
    sendAmt: number,
  ) {
    const s0 = Math.max(0, Math.round(t0 * SR));
    const len = Math.min(N - s0, Math.ceil((hold + release * 7) * SR));
    if (len <= 0) return;
    const K = ratios.length;
    const xs = new Float64Array(K).fill(1);
    const ys = new Float64Array(K);
    const cs = new Float64Array(K);
    const sn = new Float64Array(K);
    const g = new Float64Array(K);
    const dk = new Float64Array(K);
    for (let k = 0; k < K; k++) {
      const fk = f * ratios[k];
      const w = (TAU * fk) / SR;
      cs[k] = Math.cos(w);
      sn[k] = Math.sin(w);
      g[k] = fk < SR * 0.42 ? weights[k] : 0;
      dk[k] = taus[k] > 0 ? Math.exp(-1 / (taus[k] * SR)) : 1;
    }
    const aS = Math.max(1, attack * SR);
    const hS = hold * SR;
    const rel = Math.exp(-1 / (release * SR));
    let re = 1;
    for (let i = 0; i < len; i++) {
      let env = i < aS ? i / aS : 1;
      if (i > hS) re *= rel;
      env *= re;
      let v = 0;
      for (let j = 0; j < K; j++) {
        const x = xs[j];
        const y = ys[j];
        xs[j] = x * cs[j] - y * sn[j];
        ys[j] = x * sn[j] + y * cs[j];
        v += ys[j] * g[j];
        g[j] *= dk[j];
      }
      v *= amp * env;
      buf[s0 + i] += v;
      if (sendAmt) send[s0 + i] += v * sendAmt;
    }
  }
  function lowpassWeights(f: number, fc: number, K: number, oddOnly: boolean) {
    const r: number[] = [];
    const w: number[] = [];
    const t: number[] = [];
    for (let k = 1; k <= K; k++) {
      r.push(k);
      const base = oddOnly ? (k % 2 ? 1 / (k * k) : 0.18 / (k * k)) : 1 / k;
      w.push(base / Math.sqrt(1 + ((k * f) / fc) ** 4));
      t.push(0);
    }
    return { r, w, t };
  }
  const mallet = (t0: number, m: number, amp: number, bright: number, decay: number) =>
    voice(
      mel,
      t0,
      hz(m),
      amp,
      [1, 2, 3, 4.2],
      [1, 0.5 * bright, 0.22 * bright, 0.12 * bright],
      [0, decay * 0.35, decay * 0.2, 0.04],
      0.003,
      0,
      decay,
      0.55,
    );
  function bassNote(t0: number, m: number, dur: number, amp: number, fc: number) {
    const f = hz(m);
    const lw = lowpassWeights(f, fc, 18, false);
    for (let k = 0; k < lw.t.length; k++) lw.t[k] = 0.09 + 0.5 / (k + 1);
    lw.w[0] *= 1.4;
    voice(bass, t0, f, amp, lw.r, lw.w, lw.t, 0.006, dur, 0.06, 0);
  }
  function padChord(t0: number, notes: number[], dur: number, amp: number, fc: number) {
    for (const m of notes) {
      const f = hz(m);
      // Two detuned copies (the lab spread them left and right; here they beat in mono).
      for (const d of [1.0023, 1 / 1.0023]) {
        const a = lowpassWeights(f * d, fc, 9, true);
        voice(pad, t0, f * d, amp * 0.5, a.r, a.w, a.t, 0.35, dur, 0.45, 0.12);
      }
    }
  }
  function kick(t0: number, amp: number) {
    const s0 = Math.round(t0 * SR);
    const len = Math.min(N - s0, Math.round(0.4 * SR));
    let ph = 0;
    for (let i = 0; i < len; i++) {
      const t = i / SR;
      ph += (TAU * (46 + 80 * Math.exp(-t / 0.028))) / SR;
      const env = Math.min(1, i / ((40 * SR) / 44100)) * Math.exp(-t / 0.17);
      dr[s0 + i] += Math.sin(ph) * env * amp;
      const d = 1 - 0.5 * Math.exp(-t / 0.11);
      if (d < duck[s0 + i]) duck[s0 + i] = d;
    }
    const click = Math.round((70 * SR) / 44100);
    for (let q = 0; q < click && s0 + q < N; q++)
      dr[s0 + q] += noise() * amp * 0.25 * (1 - q / click);
  }
  function hat(t0: number, amp: number, decay: number) {
    const s0 = Math.round(t0 * SR);
    const len = Math.min(N - s0, Math.round(decay * 7 * SR));
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const x = noise();
      lp += 0.35 * (x - lp);
      dr[s0 + i] += (x - lp) * Math.exp(-i / SR / decay) * amp;
    }
  }
  function clap(t0: number, amp: number) {
    const s0 = Math.round(t0 * SR);
    const len = Math.min(N - s0, Math.round(0.3 * SR));
    const q = 1.8;
    const w = 2 * Math.sin((Math.PI * 1300) / SR);
    let b1 = 0;
    let b2 = 0;
    for (let i = 0; i < len; i++) {
      const t = i / SR;
      const env = t < 0.03 ? (t % 0.01 < 0.004 ? 1 : 0.35) : Math.exp(-(t - 0.03) / 0.07);
      b1 += w * (noise() - b1 - b2 / q);
      b2 += w * b1;
      const v = b1 * env * amp;
      dr[s0 + i] += v;
      send[s0 + i] += v * 0.4;
    }
  }

  let idx = 4;
  for (let bar = 0; bar < BARS; bar++) {
    const tb = T0 + bar * BAR;
    const t = tN[bar];
    const c = cN[bar];
    const ch = chordOf[bar];
    const fc = 220 + c * c * 1500;

    padChord(tb, ch.pad, BAR - 0.05, 0.05 + 0.03 * c, 500 + c * 2200);

    // Bass: cost decides the root (via the chord) and how busy the line is.
    const pat =
      c < 0.4
        ? [
            [0, 6, 0],
            [8, 6, 0],
          ]
        : c < 0.7
          ? [
              [0, 5, 0],
              [6, 2, 0],
              [8, 5, 0],
              [14, 2, 12],
            ]
          : [
              [0, 3, 0],
              [3, 2, 12],
              [6, 2, 0],
              [8, 3, 0],
              [11, 2, 7],
              [14, 2, 12],
            ];
    for (const [at, len, off] of pat) {
      bassNote(tb + at * STEP, ch.bass + off, len * STEP * 0.9, 0.55 + 0.2 * c, fc);
    }

    for (let b = 0; b < 4; b++) {
      kick(tb + b * BEAT, b === 0 ? 0.95 : 0.8);
      if (t > 0.7 && (b === 1 || b === 3)) clap(tb + b * BEAT, 0.5);
    }
    // Hats: 16 steps across 24 hours of the day curve.
    for (let s = 0; s < 16; s++) {
      const hv = hourAt(s * 1.5);
      let play = false;
      if (s % 4 === 2) play = true;
      else if (s % 2 === 0 && hv > 0.35) play = true;
      else if (s % 2 === 1 && hv > 0.75 && t > 0.45) play = true;
      if (play) {
        hat(
          tb + s * STEP + (s % 2 ? STEP * 0.08 : 0),
          (0.18 + 0.5 * hv) * (0.6 + 0.4 * t),
          s % 4 === 2 ? 0.045 : 0.022,
        );
      }
    }
    // Melody: Euclidean rhythm, density and register from the task count.
    const hits = 3 + Math.round(t * 9);
    const lo = Math.round(t * 7);
    const hi = lo + 6;
    for (let st = 0; st < 16; st++) {
      if ((st * hits) % 16 >= hits) continue;
      const move = [-2, -1, -1, 0, 1, 1, 2][Math.floor(rnd() * 7)];
      idx = Math.max(lo, Math.min(hi, idx + move));
      if (st === 0 || st === 8) {
        let best = idx;
        let bd = 99;
        for (let cand = lo; cand <= hi; cand++) {
          if (ch.pcs.includes(SCALE[cand] % 12) && Math.abs(cand - idx) < bd) {
            bd = Math.abs(cand - idx);
            best = cand;
          }
        }
        idx = best;
      }
      const accent = st === 0 ? 1.15 : st % 4 === 0 ? 1 : 0.8;
      mallet(
        tb + st * STEP,
        SCALE[idx],
        0.2 * accent * (0.75 + 0.25 * t),
        0.5 + 0.5 * cN[bar],
        0.16 + (1 - t) * 0.3,
      );
    }
  }
  // Ending: resolve home on D.
  padChord(END, [62, 66, 69, 74], 0.9, 0.07, 1800);
  bassNote(END, 38, 1.0, 0.7, 700);
  kick(END, 0.9);
  for (const [i, m] of [74, 78, 81, 86].entries()) mallet(END + i * 0.07, m, 0.17, 0.8, 0.9);

  // FX: dotted-eighth delay and a small Schroeder reverb on the send bus.
  const out = new Float32Array(N);
  const D = Math.round(BEAT * 0.75 * SR);
  const dl = new Float32Array(N);
  let lpD = 0;
  for (let i = 0; i < N; i++) {
    const y = i >= D ? dl[i - D] : 0;
    lpD += 0.45 * (y - lpD);
    dl[i] = send[i] + 0.38 * lpD;
    out[i] += 0.3 * y;
  }
  const sc = SR / 44100;
  const combs = [1116, 1188, 1277, 1356].map((l) => ({
    b: new Float32Array(Math.round(l * sc)),
    p: 0,
    s: 0,
  }));
  const aps = [556, 579].map((l) => ({ b: new Float32Array(Math.round(l * sc)), p: 0 }));
  for (let n = 0; n < N; n++) {
    const inp = send[n] * 0.35;
    let acc = 0;
    for (const cb of combs) {
      const o = cb.b[cb.p];
      cb.s = o * 0.7 + cb.s * 0.3;
      cb.b[cb.p] = inp + cb.s * 0.8;
      cb.p = (cb.p + 1) % cb.b.length;
      acc += o;
    }
    let v = acc;
    for (const A of aps) {
      const oa = A.b[A.p];
      A.b[A.p] = v + oa * 0.5;
      v = oa - v;
      A.p = (A.p + 1) % A.b.length;
    }
    out[n] += v * 0.6;
  }

  // Mix, then fold the part after the loop end onto the start (tail fades out first).
  for (let m = 0; m < N; m++) {
    const dk = duck[m];
    out[m] += mel[m] * 0.96 + pad[m] * dk + bass[m] * 0.42 * dk + dr[m] * 0.5;
  }
  const fadeOut = Math.round(0.3 * SR);
  const loop = new Float32Array(LOOP);
  for (let n = S0; n < N; n++) {
    const v = out[n] * Math.min(1, (N - 1 - n) / fadeOut);
    loop[(n - S0) % LOOP] += v;
  }

  // Normalize and soft-knee limit.
  let peak = 1e-9;
  for (let i = 0; i < LOOP; i++) peak = Math.max(peak, Math.abs(loop[i]));
  const gain = 1 / peak;
  for (let i = 0; i < LOOP; i++) {
    const x = loop[i] * gain;
    const a = Math.abs(x);
    loop[i] = a < 0.7 ? x : Math.sign(x) * (0.7 + 0.25 * Math.tanh((a - 0.7) / 0.25));
  }
  return loop;
}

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
