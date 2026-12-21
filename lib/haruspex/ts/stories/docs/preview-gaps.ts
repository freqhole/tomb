interface PreviewParameters {
  haruspex?: { previewOnly?: boolean; needs?: readonly string[]; milestone?: string };
}

interface StoryEntry {
  name?: string;
  parameters?: PreviewParameters;
}

const modules = import.meta.glob<Record<string, StoryEntry | (StoryEntry & { title: string })>>(
  "../{components,scenarios}/**/*.stories.tsx",
  { eager: true },
);

export const previewGaps = new Map<string, { stories: Set<string>; milestones: Set<string> }>();
for (const { default: meta, ...stories } of Object.values(modules)) {
  if (!("title" in meta) || !meta.parameters?.haruspex?.previewOnly) continue;
  for (const [name, story] of Object.entries(stories)) {
    if (name === "__namedExportsOrder") continue;
    const needs = story.parameters?.haruspex?.needs ?? meta.parameters.haruspex.needs ?? [];
    const milestone = story.parameters?.haruspex?.milestone ?? meta.parameters.haruspex.milestone;
    for (const capability of needs) {
      const entry = previewGaps.get(capability) ?? { stories: new Set<string>(), milestones: new Set<string>() };
      entry.stories.add(`${meta.title} / ${story.name ?? name}`);
      if (milestone) entry.milestones.add(milestone);
      previewGaps.set(capability, entry);
    }
  }
}
