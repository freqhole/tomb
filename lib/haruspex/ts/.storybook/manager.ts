import { addons } from "storybook/manager-api";
import { themes } from "storybook/theming";

addons.setConfig({
  theme: themes.dark,
  sidebar: {
    showRoots: false,
    renderLabel: (item) => {
      switch (item.id) {
        case "components": return "componentz";
        case "scenarios": return "scenarioz";
        case "welcome--docs": return "welcome";
        case "tour--docs": return "tour";
        case "gaps--docs": return "gaps";
        default: return item.name;
      }
    },
  },
});
