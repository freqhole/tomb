import type { NotificationSound, SoundPort } from "./sounds.js";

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
  const report = options.onError ?? ((error: unknown) => console.error("notification audio failed", error));
  return {
    async unlock() {
      if (disposed) return;
      try {
        context ??= options.createContext ? options.createContext()
          : typeof AudioContext === "undefined" ? undefined : new AudioContext();
        if (context?.state === "suspended") await context.resume();
      } catch (error) { report(error); }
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
      disposed = true;
      if (context && context.state !== "closed") {
        try { await context.close(); } catch (error) { report(error); }
      }
    },
  };
}
