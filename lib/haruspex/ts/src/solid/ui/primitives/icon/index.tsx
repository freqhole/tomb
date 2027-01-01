import { Show } from "solid-js";

// the close, plus and more silhouettes match the existing sheet and chat controls.
const paths = {
  "chevron-left": "m15 6-6 6 6 6",
  "chevron-right": "m9 5 7 7-7 7",
  "chevron-up": "m5 15 7-7 7 7",
  "chevron-down": "m5 9 7 7 7-7",
  search: "M15.5 15.5 21 21M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z",
  close: "m6 6 12 12M18 6 6 18",
  plus: "M12 5v14M5 12h14",
  head: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a8 5 0 0 1 16 0v2",
  "three-heads": "M15 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM6 21v-2a6 4 0 0 1 12 0v2M2 18v-2a4 3 0 0 1 4-3M22 18v-2a4 3 0 0 0-4-3M7 6a2.5 2.5 0 1 0-2 5M17 6a2.5 2.5 0 1 1 2 5",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  copy: "M8 8h12v12H8zM4 16V4h12",
  cog: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM12 19a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1",
  bell: "M4 17h16l-2-3V9a6 6 0 0 0-12 0v5l-2 3Zm6 3a2 2 0 0 0 4 0",
  expand: "M14 4h6v6m0-6-6 6M4 14v6h6m-6 0 6-6",
  contract: "M14 4v6h6m-6 0 6-6M4 14h6v6m-6 0 6-6",
  send: "M12 19.5v-15M5.25 11.25 12 4.5l6.75 6.75",
  "check-all": "m2 12.5 4.5 4.5L17 6.5M11.5 16.5l.5.5L22.5 6.5",
  reply: "M9 14 4 9l5-5M4 9h10a6 6 0 0 1 6 6v5",
  edit: "M4 20h4L19 9l-4-4L4 16v4ZM13.5 6.5l4 4",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  eraser: "M7 20h13M4.6 13.4l8.8-8.8a2 2 0 0 1 2.8 0l3.2 3.2a2 2 0 0 1 0 2.8L11 19a2 2 0 0 1-1.4.6h-.8a2 2 0 0 1-1.4-.6l-2.8-2.8a2 2 0 0 1 0-2.8ZM9 9l6 6",
  restore: "M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5",
  laptop: "M5 5h14a1 1 0 0 1 1 1v10H4V6a1 1 0 0 1 1-1ZM2 19h20",
  desktop: "M4 4h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM8 20h8M12 16v4",
  phone: "M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM11 18h2",
  tablet: "M6 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM11 18h2",
  key: "M12 15a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM10.8 12.2 20 3M16 7l3 3M13.5 9.5l2 2",
  qr: "M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h2M4 12h4m12 0h.01M5 8h2a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1Zm12 0h2a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1ZM5 20h2a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1Z",
  question: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.7M12 17h.01",
  smile: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01",
};

export type IconName = keyof typeof paths;

export interface IconProps {
  name: IconName;
  label?: string;
  class?: string;
}

export function Icon(props: IconProps) {
  return (
    <svg data-hxp="icon" class={props.class} viewBox="0 0 24 24" role={props.label ? "img" : undefined}
      aria-label={props.label} aria-hidden={props.label ? undefined : "true"}
      fill="none" stroke="currentColor" stroke-width={props.name === "more" ? 3.5 : 2}
      stroke-linecap="round" stroke-linejoin="round">
      <Show when={props.label}>{label => <title>{label()}</title>}</Show>
      <path d={paths[props.name]} />
    </svg>
  );
}
