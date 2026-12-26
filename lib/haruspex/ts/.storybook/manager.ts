import { addons } from "storybook/manager-api";
import { themes } from "storybook/theming";

addons.setConfig({
  theme: {
    ...themes.dark,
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
