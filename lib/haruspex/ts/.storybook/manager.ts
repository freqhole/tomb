import { createElement as h, type ReactNode, useEffect, useState } from "react";
import { AddonPanel } from "storybook/internal/components";
import { addons, types, useArgs, useChannel, useParameter, useStorybookState } from "storybook/manager-api";
import { themes, useTheme } from "storybook/theming";

type StoryPanel = { states?: Record<string, string>; scenario?: unknown };
// published by `stories/_stage/stage-steps.tsx` from inside the story.
type Steps = { storyId: string; busy: boolean; error?: string; steps: { label: string; done: boolean }[] };

// the story tab: the story's own description, then (for state sheets) every state with what it shows, picking one sets the `state` arg;
// (for scenario stories) every named step as a row: picking a later one runs on to it; picking an earlier one, the current one,
// or any after an error remounts the story (a fresh world from its loader) and replays up to it.
function StoryTab() {
  const panel = useParameter<StoryPanel>("haruspex", {});
  const docs = useParameter<{ description?: { story?: string } }>("docs", {});
  const [args, updateArgs] = useArgs();
  const { storyId } = useStorybookState();
  const [published, setPublished] = useState<Steps>();
  const [replay, setReplay] = useState<number>();
  const emit = useChannel({ "haruspex/steps": setPublished });
  useEffect(() => { if (panel.scenario) emit("haruspex/steps-request"); }, [storyId, panel.scenario]);
  const theme = useTheme();
  const states = Object.entries(panel.states ?? {});
  const scenario = panel.scenario && published?.storyId === storyId ? published : undefined;
  const current = (scenario?.steps.filter(({ done }) => done).length ?? 0) - 1;
  // a remounted story publishes untouched steps; that is when the pending replay runs.
  useEffect(() => {
    if (replay === undefined || !scenario || scenario.busy || scenario.error || current !== -1) return;
    setReplay(undefined);
    emit("haruspex/run-step", { storyId, step: replay });
  }, [published, replay]);
  const pick = (step: number) => {
    if (step > current && !scenario?.error) return emit("haruspex/run-step", { storyId, step });
    setReplay(step);
    emit("forceRemount", { storyId });
  };
  // one row style for states and steps: the current one (picked state, next step) is marked like a selection.
  const row = (key: string, current: boolean, onClick: () => void, children: ReactNode[], disabled = false) => h(
    "button",
    {
      key,
      type: "button",
      "aria-pressed": current,
      disabled,
      onClick,
      style: {
        all: "unset",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled && !current ? 0.6 : 1,
        padding: "6px 10px",
        borderRadius: "4px",
        background: current ? `${theme.color.secondary}33` : "transparent",
        boxShadow: current ? `inset 3px 0 0 ${theme.color.secondary}` : "none",
      },
    },
    ...children,
  );
  return h(
    "div",
    { style: { padding: "12px 16px", display: "grid", gap: "8px", maxWidth: "48rem" } },
    docs.description?.story && h("p", { style: { margin: 0 } }, docs.description.story),
    scenario?.steps.map(({ label }, step) => row(`${step}`, step === current, () => pick(step), [label], scenario.busy || replay !== undefined)),
    scenario?.error && h("p", { role: "alert", style: { margin: 0, color: theme.color.negative } }, scenario.error),
    states.map(([name, caption]) => row(name, args.state === name, () => updateArgs({ state: name }), [h("strong", null, name), ` ${caption}`])),
  );
}

addons.register("haruspex/story", () => {
  addons.add("haruspex/story/panel", {
    type: types.PANEL,
    title: "story",
    disabled: (parameters) => !parameters?.haruspex?.states && !parameters?.haruspex?.scenario && !parameters?.docs?.description?.story,
    render: ({ active }) => h(AddonPanel, { active: !!active, children: h(StoryTab) }),
  });
  // tabs render in insertion order and this file loads after the built-in addons: move the others behind the story tab.
  const panels = addons.getElements(types.PANEL);
  for (const [id, panel] of Object.entries(panels)) {
    if (id === "haruspex/story/panel") continue;
    delete panels[id];
    panels[id] = panel;
  }
});

addons.setConfig({
  selectedPanel: "haruspex/story/panel",
  theme: {
    ...themes.dark,
    // the haruspex dark accent (--hx-accent) and its text tint (--hx-accent-text) from theme.css.
    colorSecondary: "#b00082",
    barSelectedColor: "#ec59bc",
    barHoverColor: "#ec59bc",
    brandTitle: '<img src="./haruspex-icons/favicon-48.png" alt="" width="24" height="24" style="margin-right: 8px" /><strong>haruspex storybook</strong>',
  },
  sidebar: {
    showRoots: false,
    renderLabel: (item) => {
      switch (item.id) {
        case "components": return "componentz";
        case "scenarios": return "scenarioz";
        case "welcome--docs": return "welcome";
        case "tour--docs": return "tour";
        default: return item.name;
      }
    },
  },
});
