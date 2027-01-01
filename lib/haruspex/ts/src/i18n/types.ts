import type { MessageKey, MessageParameters } from "./generated.js";

export type UiTranslator = <Key extends MessageKey>(
  key: Key,
  ...args: keyof MessageParameters[Key] extends never
    ? [parameters?: never]
    : [parameters: MessageParameters[Key]]
) => string;

export interface UiLocalization {
  locale: string;
  fallbackLocale?: string;
  /** later fragments override earlier messages in the same locale. */
  catalogs: Record<string, readonly string[]>;
}
