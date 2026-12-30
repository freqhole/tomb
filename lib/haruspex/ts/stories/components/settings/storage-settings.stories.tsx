import { StorageSettings, StorageUsageBar, type StorageReport, type StorageUsageBarProps } from "@freqhole/haruspex/solid/ui";
import { createSignal, For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState } from "../../_support/states";

const mib = 1024 ** 2;
const gib = 1024 ** 3;
const bars = {
  "in use": {},
  empty: { used: 0 },
  "over limit": { used: 5 * gib },
  "no class limit": { allowed: undefined },
  "custom label": { label: "storage for messages" },
} satisfies Record<string, Partial<StorageUsageBarProps>>;
const report: StorageReport = {
  totalBytes: 1520 * mib,
  capacityBytes: 4096 * mib,
  kinds: [
    { kind: "profile", bytes: 16 * mib, chunks: [{ id: "avatars", kind: "cached-avatars", bytes: 8 * mib }] },
    { kind: "chat", bytes: 1024 * mib, chunks: [{ id: "chat", kind: "old-chat", bytes: 512 * mib }] },
    { kind: "apps", bytes: 256 * mib, chunks: [] },
    { kind: "relay", bytes: 64 * mib, chunks: [{ id: "relay", kind: "held-items", bytes: 64 * mib }] },
    { kind: "backup", bytes: 128 * mib, chunks: [{ id: "backup", kind: "backup-bundle", bytes: 128 * mib }] },
    { kind: "cache", bytes: 32 * mib, chunks: [{ id: "cache", kind: "caches", bytes: 32 * mib }] },
  ],
};

function Demo() {
  const [current, setCurrent] = createSignal(report);
  const remove = async (id: string) => {
    const chunk = current().kinds.flatMap(entry => entry.chunks ?? []).find(item => item.id === id);
    if (!chunk) throw new Error("storage chunk not found");
    const bytes = id === "avatars" ? 6 * mib : chunk.bytes;
    setCurrent(previous => ({
      ...previous,
      totalBytes: previous.totalBytes - bytes,
      kinds: previous.kinds.map(entry => ({
        ...entry,
        bytes: entry.bytes - (entry.chunks?.some(chunk => chunk.id === id) ? bytes : 0),
        chunks: entry.chunks?.filter(chunk => chunk.id !== id),
      })),
    }));
    return bytes;
  };
  // the usage bar alone, as relay and app screens use it: in use, empty, over limit, no class limit, custom label.
  return <div style={{ display: "grid", gap: "2rem" }}>
    <div data-storage-demo><StorageSettings report={current()} onDelete={remove} /></div>
    <div style={{ display: "grid", gap: "1rem", width: "360px", "max-width": "100%" }}>
      <For each={Object.entries(bars)}>{([name, args]) =>
        <div data-state={name}><StorageUsageBar {...{ used: 1.5 * gib, allowed: 4 * gib, ...args }} /></div>}</For>
    </div>
  </div>;
}

const meta = {
  title: "Components/Settings/Storage",
  parameters: { haruspex: { flow: "settings", needs: ["peer.storage"] } },
} satisfies Meta;
export default meta;
type Story = StoryObj;

export const Overview: Story = {
  render: () => <Demo />,
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const host = canvasElement.querySelector<HTMLElement>("[data-storage-demo]")!;
    const gibs = (value: number) => t("storage-size-gib", { value });
    const bar = inState(canvasElement, "in use").getByRole("progressbar", { name: t("storage-usage", { used: gibs(1.5), allowed: gibs(4) }) });
    await expect(bar).toHaveAttribute("value", String(1.5 * gib));
    await expect(bar).toHaveAttribute("max", String(4 * gib));
    await expect(inState(canvasElement, "empty").getByRole("progressbar")).toHaveAttribute("value", "0");
    const over = t("storage-usage", { used: gibs(5), allowed: gibs(4) });
    await expect(inState(canvasElement, "over limit").getByRole("progressbar", { name: over })).toHaveAttribute("value", String(4 * gib));
    const unlimited = inState(canvasElement, "no class limit");
    await expect(unlimited.getByText(t("storage-usage-unlimited", { used: gibs(1.5) }))).toBeVisible();
    await expect(unlimited.queryByRole("progressbar")).toBeNull();
    await expect(inState(canvasElement, "custom label").getByRole("progressbar", { name: "storage for messages" })).toBeVisible();
    const canvas = within(host);
    await expect(canvas.getByRole("list", { name: t("storage-breakdown") })).toBeVisible();
    await expect(canvas.getAllByRole("list")).toHaveLength(1);
    for (const kind of ["profile", "chat", "apps", "relay", "backup", "cache"] as const) {
      await expect(canvas.getAllByText(t(`storage-kind-${kind}`)).length).toBeGreaterThan(0);
    }
    await expect(canvas.getByRole("progressbar")).toHaveAttribute("value", String(report.totalBytes));
    await expect(canvas.queryByRole("group")).toBeNull();
    try {
      await userEvent.click(canvas.getByRole("button", { name: t("storage-delete-label", { name: t("storage-chunk-old-chat") }) }));
      await expect(canvas.getByRole("group", { name: t("storage-confirm-title", { name: t("storage-chunk-old-chat") }) })).toBeVisible();
      for (const width of [360, 720]) {
        host.style.width = `${width}px`;
        await expect(host.getBoundingClientRect().width).toBe(width);
        await expect(host.scrollWidth).toBeLessThanOrEqual(host.clientWidth);
      }
      await userEvent.click(canvas.getByRole("button", { name: t("storage-cancel") }));
      await expect(canvas.queryByRole("group")).toBeNull();
    } finally {
      host.style.removeProperty("width");
    }
    const name = t("storage-chunk-cached-avatars");
    await userEvent.click(canvas.getByRole("button", { name: t("storage-delete-label", { name }) }));
    await userEvent.click(canvas.getByRole("button", { name: t("storage-cancel") }));
    await expect(canvas.queryByRole("group")).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: t("storage-delete-label", { name }) }));
    await userEvent.click(canvas.getByRole("button", { name: t("storage-confirm") }));
    await expect(await canvas.findByRole("status")).toHaveTextContent(t("storage-freed", { size: t("storage-size-mib", { value: 6 }) }));
    await expect(canvas.getByRole("progressbar")).toHaveAttribute("value", String(report.totalBytes - 6 * mib));
    await expect(canvas.queryByRole("button", { name: t("storage-delete-label", { name }) })).toBeNull();
  }),
};
