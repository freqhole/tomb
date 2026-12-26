import { For, Show } from "solid-js";
import { joinClasses } from "../join-classes.js";
import type { AccentSwatchTone } from "../profile/accent-swatch-row.jsx";

export type MemberAvatarTone = AccentSwatchTone;

export interface MemberAvatarItem {
  id: string;
  name: string;
  accent?: MemberAvatarTone;
}

export type MemberAvatarStackSize = "xs" | "sm" | "md" | "lg";

export interface MemberAvatarStackProps {
  members: readonly MemberAvatarItem[];
  // avatars shown before the "+n" overflow circle; defaults to 3.
  max?: number;
  // xs 0.75rem, sm 1rem, md 1.25rem (default), lg 1.5rem.
  size?: MemberAvatarStackSize;
  // a ring in the surface color separates overlapping circles; on by default.
  ring?: boolean;
  // tooltip and accessible name for the whole stack; defaults to the member names.
  title?: string;
  onClick?(): void;
  class?: string;
}

export function memberInitial(name: string): string {
  return (Array.from(name.trim())[0] ?? "?").toUpperCase();
}

export function splitAvatarStack<T>(members: readonly T[], max: number): { visible: T[]; overflow: number } {
  const limit = Math.max(0, Math.floor(max));
  return { visible: members.slice(0, limit), overflow: Math.max(0, members.length - limit) };
}

export function MemberAvatarStack(props: MemberAvatarStackProps) {
  const split = () => splitAvatarStack(props.members, props.max ?? 3);
  const label = () => props.title ?? props.members.map(member => member.name).join(", ");
  const circles = () => (
    <>
      <For each={split().visible}>
        {member => (
          <span
            class={joinClasses("hx-avatar", "hx-avatar-stack__member", member.accent && `hx-avatar--${member.accent}`)}
            title={member.name}
            aria-hidden="true"
            data-glyph={memberInitial(member.name)}
          />
        )}
      </For>
      <Show when={split().overflow > 0}>
        <span class="hx-avatar hx-avatar-stack__member hx-avatar-stack__overflow" aria-hidden="true" data-glyph={`+${split().overflow}`} />
      </Show>
    </>
  );
  const classes = () => joinClasses("hx-avatar-stack", props.class);
  const size = () => props.size ?? "md";
  const ring = () => (props.ring === false ? undefined : "true");
  return (
    <Show
      when={props.onClick}
      fallback={
        <span role="img" class={classes()} data-size={size()} data-ring={ring()} title={label()} aria-label={label()}>
          {circles()}
        </span>
      }
    >
      {onClick => (
        <button
          type="button"
          class={classes()}
          data-size={size()}
          data-ring={ring()}
          title={label()}
          aria-label={label()}
          onClick={() => onClick()()}
        >
          {circles()}
        </button>
      )}
    </Show>
  );
}
