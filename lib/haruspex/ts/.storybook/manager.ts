import { createElement as h } from "react";
import { AddonPanel } from "storybook/internal/components";
import { addons, types, useArgs, useParameter } from "storybook/manager-api";
import { themes, useTheme } from "storybook/theming";

type StoryPanel = { states?: Record<string, string> };

// the story tab: the story's own description, then (for state sheets) every state with what it shows; picking one sets the `state` arg.
function StoryTab() {
  const panel = useParameter<StoryPanel>("haruspex", {});
  const docs = useParameter<{ description?: { story?: string } }>("docs", {});
  const [args, updateArgs] = useArgs();
  const theme = useTheme();
  const states = Object.entries(panel.states ?? {});
  return h(
    "div",
    { style: { padding: "12px 16px", display: "grid", gap: "8px", maxWidth: "48rem" } },
    docs.description?.story && h("p", { style: { margin: 0 } }, docs.description.story),
    states.map(([name, caption]) =>
      h(
        "button",
        {
          key: name,
          type: "button",
          "aria-pressed": args.state === name,
          onClick: () => updateArgs({ state: name }),
          style: {
            all: "unset",
            cursor: "pointer",
            padding: "6px 10px",
            borderRadius: "4px",
            background: args.state === name ? `${theme.color.secondary}33` : "transparent",
            boxShadow: args.state === name ? `inset 3px 0 0 ${theme.color.secondary}` : "none",
          },
        },
        h("strong", null, name),
        ` ${caption}`,
      ),
    ),
  );
}

addons.register("haruspex/story", () => {
  addons.add("haruspex/story/panel", {
    type: types.PANEL,
    title: "story",
    disabled: (parameters) => !parameters?.haruspex?.states && !parameters?.docs?.description?.story,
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
