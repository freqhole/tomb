interface PreviewParameters {
  haruspex?: { previewOnly?: boolean; needs?: readonly string[] };
}

interface StoryEntry {
  name?: string;
  parameters?: PreviewParameters;
}

const modules = import.meta.glob<Record<string, StoryEntry | (StoryEntry & { title: string })>>(
  "../{components,scenarios}/**/*.stories.tsx",
  { eager: true },
);

export const previewGaps = new Map<string, Set<string>>();
for (const { default: meta, ...stories } of Object.values(modules)) {
  if (!("title" in meta) || !meta.parameters?.haruspex?.previewOnly) continue;
  for (const [name, story] of Object.entries(stories)) {
    if (name === "__namedExportsOrder") continue;
    const needs = story.parameters?.haruspex?.needs ?? meta.parameters.haruspex.needs ?? [];
    for (const capability of needs) {
      const entries = previewGaps.get(capability) ?? new Set();
      entries.add(`${meta.title} / ${story.name ?? name}`);
      previewGaps.set(capability, entries);
    }
  }
}
