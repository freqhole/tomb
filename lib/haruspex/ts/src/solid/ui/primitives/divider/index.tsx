export interface DividerProps {
  orientation?: "horizontal" | "vertical";
  decorative?: boolean;
}

export function Divider(props: DividerProps) {
  return <hr data-hxp="divider" data-orientation={props.orientation ?? "horizontal"}
    aria-orientation={props.orientation} aria-hidden={props.decorative || undefined} />;
}
