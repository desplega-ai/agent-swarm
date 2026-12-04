import { useCallback, useEffect, useRef, useState } from "react";
import { renderSfx, SFX_SAMPLE_RATE } from "./synth";
// The Wrapped song (3:26, made with Suno). Vite emits it as its own file: the
// browser fetches it only on Start, and streams it through an audio element.
import trackUrl from "./track.mp3";

export type SfxName = "tick" | "print" | "reveal" | "fanfare";

export interface WrappedAudio {
  /** Persisted across visits. Starts unmuted. Muted, the song stops where it is. */
  muted: boolean;
  toggleMuted(): void;
  /** Call from a click handler (autoplay policy). Loads the track and loops it. */
  start(): void;
  stop(): void;
  /** Where the song is, in seconds. Null until the browser knows its length. */
  tuneTime(): { time: number; duration: number } | null;
  /** Jump to a point of the song, 0 (the start) to 1. Call from a click or key handler. */
  seek(fraction: number): void;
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

const TRACK_GAIN = 0.7;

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
  const tuneRef = useRef<{ el: HTMLAudioElement; gain: GainNode } | null>(null);
  /** The pause that follows a fade out. A new start cancels it. */
  const pauseTimer = useRef<number | undefined>(undefined);
  /** The pause that follows the mute ramp: the song holds its place. */
  const muteTimer = useRef<number | undefined>(undefined);
  const sfxCache = useRef(new Map<SfxName, AudioBuffer>());
  /** True from `start` to `stop`: the tune plays or is loading. */
  const wantTuneRef = useRef(false);

  const fadeOutTune = useCallback(() => {
    const ctx = ctxRef.current;
    const tune = tuneRef.current;
    if (!ctx || !tune) return;
    const t = ctx.currentTime;
    tune.gain.gain.cancelScheduledValues(t);
    tune.gain.gain.setValueAtTime(tune.gain.gain.value, t);
    tune.gain.gain.linearRampToValueAtTime(0, t + 0.25);
    window.clearTimeout(pauseTimer.current);
    pauseTimer.current = window.setTimeout(() => {
      tune.el.pause();
      tune.el.currentTime = 0;
    }, 300);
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
    // Mute stops the song, it does not let it run on in silence.
    const el = tuneRef.current?.el;
    window.clearTimeout(muteTimer.current);
    if (!el) return;
    if (next) {
      muteTimer.current = window.setTimeout(() => el.pause(), RAMP * 1000 + 20);
    } else if (wantTuneRef.current) {
      el.play().catch(() => {
        wantTuneRef.current = false;
      });
    }
  }, []);

  const start = useCallback(() => {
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
    // Already playing or loading: a second start must not restart the tune.
    if (wantTuneRef.current) return;
    const master = masterRef.current;
    if (!master) return;
    wantTuneRef.current = true;
    window.clearTimeout(pauseTimer.current);
    let tune = tuneRef.current;
    if (!tune) {
      const el = new Audio(trackUrl);
      el.loop = true;
      el.preload = "auto";
      const gain = ctx.createGain();
      gain.gain.value = 0;
      ctx.createMediaElementSource(el).connect(gain).connect(master);
      tune = { el, gain };
      tuneRef.current = tune;
    }
    const t = ctx.currentTime;
    tune.gain.gain.cancelScheduledValues(t);
    tune.gain.gain.setValueAtTime(tune.gain.gain.value, t);
    tune.gain.gain.linearRampToValueAtTime(TRACK_GAIN, t + 0.4);
    // Muted: the song waits for the unmute.
    if (mutedRef.current) return;
    // No track (offline, blocked) or no gesture yet: the next tap tries again.
    tune.el.play().catch(() => {
      wantTuneRef.current = false;
    });
  }, []);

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

  const stop = useCallback(() => {
    wantTuneRef.current = false;
    fadeOutTune();
  }, [fadeOutTune]);

  const tuneTime = useCallback(() => {
    const el = tuneRef.current?.el;
    if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return null;
    return { time: el.currentTime, duration: el.duration };
  }, []);

  const seek = useCallback(
    (fraction: number) => {
      start();
      const el = tuneRef.current?.el;
      if (!el) return;
      const jump = () => {
        el.currentTime = Math.max(0, Math.min(1, fraction)) * el.duration;
      };
      // Before the length is known there is nothing to jump to yet.
      if (el.readyState >= 1) jump();
      else el.addEventListener("loadedmetadata", jump, { once: true });
    },
    [start],
  );

  // A reload in the middle of the story skips the Start click, and a browser
  // plays no sound before a gesture. So the first tap or key anywhere starts
  // the tune (silent when muted). `stop` runs only when the story unmounts.
  useEffect(() => {
    const onGesture = () => {
      if (!wantTuneRef.current) start();
      else void ctxRef.current?.resume();
    };
    window.addEventListener("pointerdown", onGesture, true);
    window.addEventListener("keydown", onGesture, true);
    return () => {
      window.removeEventListener("pointerdown", onGesture, true);
      window.removeEventListener("keydown", onGesture, true);
    };
  }, [start]);

  useEffect(() => {
    const cache = sfxCache.current;
    return () => {
      wantTuneRef.current = false;
      window.clearTimeout(pauseTimer.current);
      window.clearTimeout(muteTimer.current);
      tuneRef.current?.el.pause();
      tuneRef.current?.el.removeAttribute("src");
      tuneRef.current = null;
      cache.clear();
      void ctxRef.current?.close();
      ctxRef.current = null;
      masterRef.current = null;
    };
  }, []);

  return { muted, toggleMuted, start, stop, sfx, tuneTime, seek };
}
