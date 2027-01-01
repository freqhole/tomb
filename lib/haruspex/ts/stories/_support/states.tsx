import { For, type JSX } from "solid-js";
import { within } from "storybook/test";

type State<Args> = { caption: string; args: Partial<Args> };

/**
 * the states story for a component: one state at a time, picked in the "story" tab or with the `state` control.
 * with autoplay on (always in test-storybook) every state is stacked, so axe checks each one and a play can reach any of them with `inState`.
 * `show` renders one state: the story's args with the state's args on top.
 */
export function statesStory<Args, Name extends string>(states: Record<Name, State<NoInfer<Args>>>, show: (args: Args) => JSX.Element) {
  const names = Object.keys(states) as Name[];
  return {
    args: { state: names[0] },
    tags: ["!autodocs"],
    argTypes: { state: { control: "select" as const, options: names } },
    parameters: {
      castFrame: false,
      controls: { include: ["state"] },
      haruspex: { states: Object.fromEntries(names.map(name => [name, states[name].caption])) },
      docs: {
        description: {
          story: "one state at a time; pick it here or with the `state` control. with autoplay on (always in test-storybook) every state is stacked so each one is checked.",
        },
      },
    },
    render: (args: Args & { state?: Name }, { globals }: { globals: Record<string, unknown> }) => (
      <div style={{ display: "grid", gap: "2rem", "font-family": "var(--hx-font)" }}>
        <For each={names.filter(name => globals.autoplay === "on" || (args.state ?? names[0]) === name)}>
          {name => <div data-state={name}>{show({ ...args, ...states[name].args })}</div>}
        </For>
      </div>
    ),
  };
}

export const inState = (canvasElement: HTMLElement, name: string) =>
  within(canvasElement.querySelector<HTMLElement>(`[data-state="${CSS.escape(name)}"]`)!);
