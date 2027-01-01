import type { StoryContext } from "storybook-solidjs-vite";

// a play runs only when the toolbar's autoplay is on, so a story opens untouched for a person;
// test-storybook sets autoplay on for every story.
export const autoplay = <Context extends Pick<StoryContext, "globals">>(play: (context: Context) => Promise<void>) =>
  async (context: Context) => {
    if (context.globals.autoplay === "on") await play(context);
  };
