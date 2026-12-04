import { useCallback, useEffect, useRef, useState } from "react";
import { renderSfx, SFX_SAMPLE_RATE } from "./synth";
// A 64 s instrumental made with ElevenLabs Music. Vite emits it as its own
// file: the browser fetches it only on Start.
import trackUrl from "./track.mp3";

export type SfxName = "tick" | "print" | "reveal" | "fanfare";

export interface WrappedAudio {
  /** Persisted across visits. Starts unmuted. */
  muted: boolean;
  toggleMuted(): void;
  /** Call from a click handler (autoplay policy). Loads the track and loops it. */
  start(): void;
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

/** The track fades over its last seconds, so the loop point is not a hard cut. */
const LOOP_FADE_S = 1.5;
const TRACK_GAIN = 0.7;

function toBuffer(ctx: AudioContext, data: Float32Array, rate: number): AudioBuffer {
  const buf = ctx.createBuffer(1, data.length, rate);
  buf.getChannelData(0).set(data);
  return buf;
}

async function loadTrack(ctx: AudioContext): Promise<AudioBuffer> {
  const res = await fetch(trackUrl);
  if (!res.ok) throw new Error(`Wrapped track: ${res.status}`);
  const buf = await ctx.decodeAudioData(await res.arrayBuffer());
  const fade = Math.min(buf.length, Math.round(LOOP_FADE_S * buf.sampleRate));
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const data = buf.getChannelData(c);
    for (let i = 0; i < fade; i++) data[data.length - 1 - i] *= i / fade;
  }
  return buf;
}

export function useWrappedAudio(): WrappedAudio {
  const [muted, setMuted] = useState(readMuted);
  const mutedRef = useRef(muted);
  const ctxRef = useRef<AudioContext | null>(null);
  const masterRef = useRef<GainNode | null>(null);
  const tuneRef = useRef<{ src: AudioBufferSourceNode; gain: GainNode } | null>(null);
  const trackRef = useRef<Promise<AudioBuffer> | null>(null);
  /** Rises on every start and stop: a track that loads late for an old start stays silent. */
  const playRef = useRef(0);
  const sfxCache = useRef(new Map<SfxName, AudioBuffer>());
  /** True from `start` to `stop`: the tune plays or is loading. */
  const wantTuneRef = useRef(false);

  const fadeOutTune = useCallback(() => {
    playRef.current++;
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
    wantTuneRef.current = true;
    fadeOutTune();
    const play = playRef.current;
    const live = ctx;
    trackRef.current ??= loadTrack(live);
    trackRef.current
      .then((buffer) => {
        const master = masterRef.current;
        if (play !== playRef.current || ctxRef.current !== live || !master) return;
        const src = live.createBufferSource();
        src.buffer = buffer;
        src.loop = true;
        const gain = live.createGain();
        gain.gain.value = 0;
        gain.gain.linearRampToValueAtTime(TRACK_GAIN, live.currentTime + 0.4);
        src.connect(gain).connect(master);
        src.start();
        tuneRef.current = { src, gain };
      })
      .catch(() => {
        // No track (offline, blocked): the story runs with the sound effects only.
        trackRef.current = null;
        wantTuneRef.current = false;
      });
  }, [fadeOutTune]);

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
      playRef.current++;
      tuneRef.current?.src.stop();
      tuneRef.current = null;
      trackRef.current = null;
      cache.clear();
      void ctxRef.current?.close();
      ctxRef.current = null;
      masterRef.current = null;
    };
  }, []);

  return { muted, toggleMuted, start, stop, sfx };
}
