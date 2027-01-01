const MARK = "\u0000";

/** a translated line with one value set off in bold accent, wherever the translation puts it. */
export function Emphasis(props: { text: (marker: string) => string; value: string }) {
  const parts = () => props.text(MARK).split(MARK);
  return <>{parts()[0]}<strong class="hx-emphasis">{props.value}</strong>{parts().slice(1).join(props.value)}</>;
}
