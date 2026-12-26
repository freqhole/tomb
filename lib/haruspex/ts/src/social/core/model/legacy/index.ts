// remove when support for shipped flat social records is retired.
const suffixes = ["node_id", "username", "bio", "avatar_data_url", "accent_color"] as const;

export function normalizeLegacyParties(
  input: Record<string, unknown>,
  parties: readonly string[],
): Record<string, unknown> {
  const record = { ...input };
  for (const party of parties) {
    const keys = suffixes.map(suffix => `${party}_${suffix}`);
    if (Object.hasOwn(record, party)) {
      for (const key of keys) delete record[key];
      continue;
    }
    if (!Object.hasOwn(record, keys[0])) continue;
    const key = record[keys[0]];
    const card: Record<string, unknown> = {};
    const name = record[keys[1]];
    if (typeof name === "string" && name.length > 0) card.display_name = name;
    if (Object.hasOwn(record, keys[2])) card.bio = record[keys[2]];
    const avatar = record[keys[3]];
    if (typeof avatar === "string" && avatar.length > 0) {
      const hash = avatar.startsWith("blake3:") ? avatar.slice("blake3:".length) : undefined;
      card.avatar = hash === undefined
        ? { kind: "data_url", value: avatar }
        : { kind: "blake3", value: hash };
    }
    if (Object.hasOwn(record, keys[4])) {
      card.ext = { presentation: { v: 1, accent: record[keys[4]] } };
    }
    for (const field of keys) delete record[field];
    Object.defineProperty(record, party, {
      value: Object.keys(card).length ? { key, card } : { key },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return record;
}
