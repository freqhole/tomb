import { expandScenario, parseScenario, type DeclaredScenario } from "@freqhole/haruspex/testing";
import type { StoryContext } from "storybook-solidjs-vite";
import { expect, waitFor } from "storybook/test";
import { autoplay } from "../../_support/autoplay";

const blocks = import.meta.glob<unknown>("../../../../rust/fixtures/scenarios/blocks/*.json", { eager: true, import: "default" });

/** a shared fixture's raw json, with its `use` blocks spelled out, as a scenario for `ReplayStage`. */
export function fixtureScenario(raw: string): DeclaredScenario {
  return parseScenario(expandScenario(JSON.parse(raw), name => {
    const block = blocks[`../../../../rust/fixtures/scenarios/blocks/${name}.json`];
    if (block === undefined) throw new Error(`unknown block ${name}`);
    return block;
  }));
}

/**
 * a `ReplayStage` story: the play steps the whole fixture (each step's own expectations must hold),
 * runs `check` on the stage, then resets for exploration.
 */
export function replayStory(scenario: DeclaredScenario, check: (root: HTMLElement) => void = () => {}) {
  return {
    args: { scenario },
    play: autoplay(async ({ canvasElement, userEvent }: Pick<StoryContext, "canvasElement" | "userEvent" | "globals">) => {
      const progress = canvasElement.querySelector("[data-step]")!;
      const step = canvasElement.querySelector<HTMLButtonElement>('[name="step"]')!;
      for (let index = 1; index <= scenario.steps.length; index++) {
        await waitFor(() => expect(step).toBeEnabled());
        await userEvent.click(step);
        await waitFor(() => expect(progress).toHaveAttribute("data-step", String(index)));
        await expect(canvasElement.querySelector(".hx-network__error")).toBeNull();
      }
      check(canvasElement);
      await userEvent.click(canvasElement.querySelector<HTMLButtonElement>('[name="reset"]')!);
      await waitFor(() => expect(progress).toHaveAttribute("data-step", "0"));
    }),
  };
}

/** the stage timeline's events of one kind, optionally narrowed by attribute selectors. */
export const trace = (root: HTMLElement, kind: string, attrs = "") =>
  root.querySelectorAll(`.hx-network__timeline [data-kind="${kind}"]${attrs}`);
