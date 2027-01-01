export const APP_OPEN_TIMEOUT_MS = 1500;
export const AUTO_LAUNCH_ON_IOS = false;

export interface TryOpenAppEnv {
  navigate: (url: string) => void;
  listen: (onOpened: () => void) => () => void;
}

export interface TryOpenAppOptions {
  timeoutMs?: number;
  onOpened?: () => void;
  onFallback?: () => void;
  env?: TryOpenAppEnv;
}

export function isIosUserAgent(ua: string, platform: string, maxTouchPoints: number): boolean {
  return /iPhone|iPad|iPod/i.test(ua) || (platform === "MacIntel" && maxTouchPoints > 0);
}

export const browserEnv: TryOpenAppEnv = {
  navigate(url) {
    if (isIosUserAgent(navigator.userAgent, navigator.platform, navigator.maxTouchPoints)) {
      window.location.href = url;
      return;
    }
    const iframe = document.createElement("iframe");
    iframe.style.display = "none";
    iframe.src = url;
    document.body.appendChild(iframe);
    setTimeout(() => iframe.remove(), 3000);
  },
  listen(onOpened) {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") onOpened();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onOpened);
    window.addEventListener("blur", onOpened);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onOpened);
      window.removeEventListener("blur", onOpened);
    };
  },
};

export function tryOpenApp(url: string, options: TryOpenAppOptions = {}): () => void {
  const env = options.env ?? browserEnv;
  let settled = false;
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = (callback?: () => void) => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    unsubscribe();
    callback?.();
  };

  const stopListening = env.listen(() => settle(options.onOpened));
  unsubscribe = stopListening;
  if (settled) {
    stopListening();
  } else {
    timer = setTimeout(() => settle(options.onFallback), options.timeoutMs ?? APP_OPEN_TIMEOUT_MS);
    try {
      env.navigate(url);
    } catch {
      settle(options.onFallback);
    }
  }
  return () => settle();
}
