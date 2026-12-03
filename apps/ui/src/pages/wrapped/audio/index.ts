import { useCallback, useEffect, useRef, useState } from "react";
import { renderSfx, renderTune, SFX_SAMPLE_RATE, TUNE_SAMPLE_RATE } from "./synth";

/** The data the tune is made from. Arrays may hold zeros. */
export interface TuneInput {
  /** 12 values. */
  tasksByMonth: number[];
  /** 12 values, or null: the bass then follows `tasksByMonth`. */
  valueByMonth: number[] | null;
  /** 24 values. */
  tasksByHour: number[];
}

export type SfxName = "tick" | "print" | "reveal" | "fanfare";

export interface WrappedAudio {
  /** Persisted across visits. Starts unmuted. */
  muted: boolean;
  toggleMuted(): void;
  /** Call from a click handler (autoplay policy). Renders the tune and loops it. */
  start(input: TuneInput): void;
  stop(): void;
  /** No-op when muted or before `start`. */
  sfx(name: SfxName): void;
}

const STORAGE_KEY = "swarm:v1:wrapped-audio-muted";
const RAMP = 0.03;

function readMuted(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeMuted(muted: boolean) {
  try {
    localStorage.setItem(STORAGE_KEY, muted ? "1" : "0");
  } catch {
    // Storage unavailable: the choice lasts for this page only.
  }
}

function toBuffer(ctx: AudioContext, data: Float32Array, rate: number): AudioBuffer {
  const buf = ctx.createBuffer(1, data.length, rate);
  buf.getChannelData(0).set(data);
  return buf;
}

export function useWrappedAudio(): WrappedAudio {
  const [muted, setMuted] = useState(readMuted);
  const mutedRef = useRef(muted);
  const ctxRef = useRef<AudioContext | null>(null);
  const masterRef = useRef<GainNode | null>(null);
  const tuneRef = useRef<{ src: AudioBufferSourceNode; gain: GainNode } | null>(null);
  const sfxCache = useRef(new Map<SfxName, AudioBuffer>());

  const fadeOutTune = useCallback(() => {
    const ctx = ctxRef.current;
    const tune = tuneRef.current;
    tuneRef.current = null;
    if (!ctx || !tune) return;
    const t = ctx.currentTime;
    tune.gain.gain.cancelScheduledValues(t);
    tune.gain.gain.setValueAtTime(tune.gain.gain.value, t);
    tune.gain.gain.linearRampToValueAtTime(0, t + 0.25);
    tune.src.stop(t + 0.3);
    tune.src.onended = () => {
      tune.src.disconnect();
      tune.gain.disconnect();
    };
  }, []);

  const toggleMuted = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    writeMuted(next);
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (ctx && master) {
      const t = ctx.currentTime;
      master.gain.cancelScheduledValues(t);
      master.gain.setValueAtTime(master.gain.value, t);
      master.gain.linearRampToValueAtTime(next ? 0 : 1, t + RAMP);
    }
  }, []);

  const start = useCallback(
    (input: TuneInput) => {
      if (typeof AudioContext === "undefined") return;
      let ctx = ctxRef.current;
      if (!ctx) {
        ctx = new AudioContext();
        const master = ctx.createGain();
        master.gain.value = mutedRef.current ? 0 : 1;
        master.connect(ctx.destination);
        ctxRef.current = ctx;
        masterRef.current = master;
      }
      void ctx.resume();
      const master = masterRef.current;
      if (!master) return;
      fadeOutTune();
      const src = ctx.createBufferSource();
      src.buffer = toBuffer(ctx, renderTune(input), TUNE_SAMPLE_RATE);
      src.loop = true;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      gain.gain.linearRampToValueAtTime(0.8, ctx.currentTime + 0.4);
      src.connect(gain).connect(master);
      src.start();
      tuneRef.current = { src, gain };
    },
    [fadeOutTune],
  );

  const sfx = useCallback((name: SfxName) => {
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (!ctx || !master || mutedRef.current) return;
    let buf = sfxCache.current.get(name);
    if (!buf) {
      buf = toBuffer(ctx, renderSfx(name), SFX_SAMPLE_RATE);
      sfxCache.current.set(name, buf);
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(master);
    src.start();
  }, []);

  useEffect(() => {
    const cache = sfxCache.current;
    return () => {
      tuneRef.current?.src.stop();
      tuneRef.current = null;
      cache.clear();
      void ctxRef.current?.close();
      ctxRef.current = null;
      masterRef.current = null;
    };
  }, []);

  return { muted, toggleMuted, start, stop: fadeOutTune, sfx };
}
