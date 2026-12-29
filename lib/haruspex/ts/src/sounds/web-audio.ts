import { logger } from "../log.js";
import type { NotificationSound, SoundPort } from "./sounds.js";

const log = logger("sound.web-audio");
const notes: Record<NotificationSound, readonly { freq: number; duration: number }[]> = {
  friendOnline: [{ freq: 520, duration: 0.09 }],
  notification: [{ freq: 440, duration: 0.08 }, { freq: 550, duration: 0.08 }, { freq: 660, duration: 0.12 }],
  chatMessage: [{ freq: 660, duration: 0.08 }, { freq: 880, duration: 0.1 }],
};

/** skein's short sine tones, unlocked by a host user gesture rather than an incoming event. */
export function createWebAudioSoundPort(options: {
  createContext?: () => AudioContext | undefined;
  onError?: (error: unknown) => void;
} = {}): SoundPort & { unlock(): Promise<void>; dispose(): Promise<void> } {
  let context: AudioContext | undefined;
  let disposed = false;
  let closing: Promise<void> | undefined;
  const report = options.onError ?? (() => log.error("notification-audio", "notification audio failed"));
  return {
    async unlock() {
      if (disposed) return;
      try {
        context ??= options.createContext ? options.createContext()
          : typeof AudioContext === "undefined" ? undefined : new AudioContext();
        if (context?.state === "suspended") await context.resume();
      } catch (error) {
        // closing a panel can reject its pending resume; other failures still surface.
        if (!(disposed && context?.state === "closed" && error instanceof DOMException && error.name === "InvalidStateError")) report(error);
      }
    },
    play(sound) {
      if (disposed || context?.state !== "running") return;
      try {
        let at = context.currentTime;
        for (const note of notes[sound]) {
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          oscillator.type = "sine";
          oscillator.frequency.value = note.freq;
          gain.gain.setValueAtTime(0, at);
          gain.gain.linearRampToValueAtTime(0.15, at + 0.01);
          gain.gain.setValueAtTime(0.15, Math.max(at + 0.01, at + note.duration - Math.min(0.05, note.duration / 2)));
          gain.gain.linearRampToValueAtTime(0, at + note.duration);
          oscillator.connect(gain);
          gain.connect(context.destination);
          oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
          oscillator.start(at);
          oscillator.stop(at + note.duration + 0.02);
          at += note.duration;
        }
      } catch (error) { report(error); }
    },
    async dispose() {
      if (closing) return closing;
      disposed = true;
      closing = (async () => {
        if (context && context.state !== "closed") {
          try { await context.close(); } catch (error) { report(error); }
        }
      })();
      return closing;
    },
  };
}
