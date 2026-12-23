import { accentToHex } from "../../../state/accent-color.js";

export function avatarAccent(value: number | string | null | undefined): string | undefined {
  if (typeof value === "number") return value && Number.isSafeInteger(value) ? accentToHex(value) : undefined;
  return value && /^#[\da-f]{6}$/iu.test(value) ? value : undefined;
}

export function avatarAccentStyle(accent: string | undefined): Record<string, string> {
  if (!accent || !/^#[\da-f]{6}$/iu.test(accent)) return {};
  const channels = [1, 3, 5].map(offset => {
    const channel = parseInt(accent.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  const blackContrast = (luminance + 0.05) / 0.05;
  const whiteContrast = 1.05 / (luminance + 0.05);
  return {
    "--hx-avatar-accent": accent,
    "--hx-avatar-accent-text": blackContrast >= 4.5 && blackContrast >= whiteContrast
      ? "var(--hx-avatar-accent-dark-text)"
      : "var(--hx-avatar-accent-light-text)",
  };
}
