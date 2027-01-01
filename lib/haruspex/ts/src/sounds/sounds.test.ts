import { describe, expect, it, vi } from "vitest";
import type { FriendView } from "../panel/view-models/friend-list.js";
import { createNotificationControls, type SoundNotification } from "./sounds.js";
import { notificationPreferenceStorage } from "./preferences.js";
import { createWebAudioSoundPort } from "./web-audio.js";

const notification: SoundNotification = {
  id: "one", entryId: "entry", kind: "friend-request", urgency: "normal",
  title: { key: "inbox-notification-system" }, body: { key: "inbox-notification-system" },
  groupKey: "friend", createdAt: 0, target: { kind: "friend-request", id: "entry" },
};
const friend = (presence: FriendView["presence"]) => ({
  person: { id: "friend", name: "nancy", initials: "n", tone: "pink", description: "" }, presence, addedAt: 0, tags: [],
}) satisfies FriendView;

describe("notification controls", () => {
  it("previews a sound when it is turned on, while notifications are on", () => {
    const play = vi.fn();
    const controls = createNotificationControls({ sound: { play } });
    controls.update({ chatMessage: false, friendOnline: false });
    expect(play).not.toHaveBeenCalled();
    controls.update({ chatMessage: true });
    expect(play).toHaveBeenCalledExactlyOnceWith("chatMessage");
    controls.update({ enabled: false, friendOnline: true });
    expect(play).toHaveBeenCalledOnce();
  });

  it("gates the host sink and every sound by the master, preserving individual choices", () => {
    const play = vi.fn(), show = vi.fn(), changed = vi.fn();
    const controls = createNotificationControls({ sound: { play }, show });
    const off = controls.subscribe(changed);
    controls.update({ notification: false });
    controls.notify(notification);
    expect(show).toHaveBeenCalledOnce();
    expect(play).not.toHaveBeenCalled();
    controls.notify({ ...notification, kind: "chat-message" });
    expect(play).toHaveBeenLastCalledWith("chatMessage");
    controls.update({ enabled: false });
    controls.presence([friend("offline")]);
    controls.presence([friend("online")]);
    controls.notify(notification);
    controls.notify({ ...notification, kind: "chat-message" });
    expect(play).toHaveBeenCalledOnce();
    expect(show).toHaveBeenCalledTimes(2);
    controls.update({ enabled: true, chatMessage: false, friendOnline: false });
    controls.notify({ ...notification, kind: "chat-message" });
    controls.presence([friend("offline")]);
    controls.presence([friend("online")]);
    expect(play).toHaveBeenCalledOnce();
    off();
    controls.update({ notification: true });
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it("only alerts on a presence transition, not initial state, repeated snapshots or new friends", () => {
    const play = vi.fn();
    const controls = createNotificationControls({ sound: { play } });
    controls.presence([friend("online")]);
    controls.presence([friend("online")]);
    controls.presence([]);
    controls.presence([friend("online")]);
    expect(play).not.toHaveBeenCalled();
    controls.presence([friend("unknown")]);
    controls.presence([friend("online")]);
    controls.presence([friend("online")]);
    expect(play).toHaveBeenCalledExactlyOnceWith("friendOnline");
  });

  it("focused chat sounds but does not call the host os sink", () => {
    const play = vi.fn(), show = vi.fn();
    const controls = createNotificationControls({ sound: { play }, show, focused: () => true });
    controls.notify({ ...notification, kind: "chat-message" });
    expect(play).toHaveBeenCalledExactlyOnceWith("chatMessage");
    expect(show).not.toHaveBeenCalled();
    controls.notify(notification);
    expect(show).not.toHaveBeenCalled();
  });

  it("gates only chat display with the chats switch, leaving chat sound independent", () => {
    const play = vi.fn(), show = vi.fn();
    const controls = createNotificationControls({ sound: { play }, show });
    controls.update({ chats: false });
    controls.notify({ ...notification, kind: "chat-message" });
    controls.chatSound();
    expect(play.mock.calls).toEqual([["chatMessage"], ["chatMessage"]]);
    expect(show).not.toHaveBeenCalled();
    controls.notify(notification);
    expect(show).toHaveBeenCalledExactlyOnceWith(notification);
    controls.update({ chatMessage: false });
    controls.chatSound();
    expect(play).toHaveBeenCalledTimes(3);
    controls.update({ enabled: false, chats: true });
    controls.chatSound();
    controls.notify({ ...notification, kind: "chat-message" });
    expect(show).toHaveBeenCalledOnce();
    controls.update({ enabled: true });
    controls.notify({ ...notification, kind: "chat-message" });
    expect(show).toHaveBeenCalledTimes(2);
    expect(play).toHaveBeenCalledTimes(3);
  });

  it("persists per identity and does not report success when storage fails", () => {
    const rows = new Map<string, string>();
    const storage = {
      getItem: (key: string) => rows.get(key) ?? null,
      setItem: (key: string, value: string) => { rows.set(key, value); },
    };
    const preferences = notificationPreferenceStorage(storage, "nancy");
    const controls = createNotificationControls({ initial: preferences.load(), save: preferences.save });
    controls.update({ enabled: false, notification: false });
    expect(preferences.load()).toEqual(controls.read());
    expect(notificationPreferenceStorage(storage, "sluggo").load().enabled).toBe(true);
    const broken = createNotificationControls({ save: () => { throw new Error("quota"); } });
    expect(() => broken.update({ enabled: false })).toThrow("quota");
    expect(broken.read().enabled).toBe(true);
    storage.setItem("haruspex.notifications.nancy", '{"enabled":"yes"}');
    expect(() => preferences.load()).toThrow("invalid notification preferences");
    storage.setItem("haruspex.notifications.nancy", '{"enabled":false,"friendOnline":true,"notification":false,"chatMessage":true}');
    expect(preferences.load()).toMatchObject({ enabled: false, chats: true, notification: false });
    controls.update({ chats: false });
    expect(preferences.load().chats).toBe(false);
  });
});

describe("web audio port", () => {
  it("resumes on unlock, schedules the extracted notes and disconnects finished nodes", async () => {
    const oscillators: {
      type: string; frequency: { value: number }; onended?: () => void;
      connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>;
      start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>;
    }[] = [];
    const gains: { gain: { setValueAtTime: ReturnType<typeof vi.fn>; linearRampToValueAtTime: ReturnType<typeof vi.fn> };
      connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = [];
    let state = "suspended";
    const resume = vi.fn(async () => { state = "running"; });
    const context = {
      get state() { return state; }, currentTime: 1, destination: {},
      resume, close: vi.fn(async () => { state = "closed"; }),
      createOscillator: () => {
        const oscillator = { type: "", frequency: { value: 0 }, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() };
        oscillators.push(oscillator);
        return oscillator;
      },
      createGain: () => {
        const gain = { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
        gains.push(gain);
        return gain;
      },
    };
    const createContext = vi.fn(function () { return context; });
    vi.stubGlobal("AudioContext", createContext);
    const port = createWebAudioSoundPort();
    try {
      await port.unlock();
      await port.unlock();
      expect(createContext).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledOnce();
      port.play("friendOnline");
      port.play("chatMessage");
      port.play("notification");
      expect(oscillators.map(oscillator => oscillator.frequency.value)).toEqual([520, 660, 880, 440, 550, 660]);
      expect(oscillators[2].start).toHaveBeenCalledWith(1.08);
      for (const oscillator of oscillators) oscillator.onended?.();
      expect(oscillators.every(oscillator => oscillator.disconnect.mock.calls.length === 1)).toBe(true);
      expect(gains.every(gain => gain.disconnect.mock.calls.length === 1)).toBe(true);
      await port.dispose();
      expect(context.close).toHaveBeenCalledOnce();
      port.play("notification");
      expect(oscillators).toHaveLength(6);
    } finally { vi.unstubAllGlobals(); }
  });

  it("stays silent without audio, including before the first gesture", async () => {
    const createContext = vi.fn(() => undefined);
    const port = createWebAudioSoundPort({ createContext });
    port.play("notification");
    expect(createContext).not.toHaveBeenCalled();
    await port.unlock();
    port.play("chatMessage");
    await port.dispose();
    await port.unlock();
    expect(createContext).toHaveBeenCalledOnce();
  });

  it("closes during an in-flight unlock without reporting its cancellation", async () => {
    let cancelResume!: (error: Error) => void;
    let state = "suspended";
    const resume = vi.fn(() => new Promise<void>((_, reject) => { cancelResume = reject; }));
    const close = vi.fn(async () => {
      state = "closed";
      cancelResume(new DOMException("audio context is closed", "InvalidStateError"));
    });
    const onError = vi.fn();
    vi.stubGlobal("AudioContext", vi.fn(function () { return { get state() { return state; }, resume, close }; }));
    try {
      const port = createWebAudioSoundPort({ onError });
      const unlocking = port.unlock();
      await Promise.all([unlocking, port.dispose(), port.dispose()]);
      expect(close).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("reports unlock errors without affecting the event source", async () => {
    const onError = vi.fn(), error = new Error("audio refused");
    const port = createWebAudioSoundPort({ createContext: () => { throw error; }, onError });
    await port.unlock();
    port.play("friendOnline");
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  });
});
