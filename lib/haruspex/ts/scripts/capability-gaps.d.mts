export function capabilityReport(cwd?: string): {
  annotated: Record<string, string[]>;
  implemented: string[];
  gaps: { capability: string; milestone: string | null; files: string[] }[];
};
