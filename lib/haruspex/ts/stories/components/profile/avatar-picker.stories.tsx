import { AvatarPicker, canvasResize, checkAvatarFile } from "@freqhole/haruspex/solid/ui";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { avatarImageUrl, translateAvatarPicker } from "./fixtures";

const meta = {
  title: "Components/Profile/Avatar picker",
  component: AvatarPicker,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "pick, preview and save a profile picture. the host checks the file and passes the state; the picker only shows it. falls back to colored initials while empty." } },
    haruspex: { flow: "F5", previewOnly: true, needs: ["peer.avatarBlob"] },
  },
  args: {
    name: people.nancy.name,
    initials: people.nancy.initials,
    tone: people.nancy.tone,
    state: "empty",
    maxBytes: 256 * 1024,
    translate: translateAvatarPicker,
    onPick: fn(),
    onSave: fn(),
    onClear: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    let objectUrl: string | undefined;
    const show = (blob: Blob) => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(blob);
      return objectUrl;
    };
    onCleanup(() => objectUrl && URL.revokeObjectURL(objectUrl));
    return (
      <main>
        <AvatarPicker
          {...args}
          onPick={(file, resized) => {
            args.onPick(file, resized);
            const check = checkAvatarFile(file, { maxBytes: args.maxBytes, accept: args.accept });
            if (check === "wrong-type") return updateArgs({ state: "wrong-type", value: undefined });
            if (resized) return updateArgs({ state: "resized", value: show(resized) });
            if (check === "too-big") return updateArgs({ state: "too-big", value: undefined });
            updateArgs({ state: "preview", value: show(file) });
          }}
          onSave={() => { args.onSave(); updateArgs({ state: "saved" }); }}
          onClear={() => { args.onClear(); updateArgs({ state: "empty", value: undefined }); }}
        />
      </main>
    );
  },
} satisfies Meta<typeof AvatarPicker>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {
  parameters: { docs: { description: { story: "no picture yet, so the colored initials stand in." } } },
};
export const Preview: Story = {
  args: { state: "preview", value: avatarImageUrl },
  parameters: { docs: { description: { story: "a picked picture is previewed before it is saved." } } },
};
export const TooBig: Story = {
  args: { state: "too-big" },
  parameters: { docs: { description: { story: "the host found the file over the size limit; the message mentions the limit." } } },
};
export const WrongType: Story = {
  args: { state: "wrong-type" },
  parameters: { docs: { description: { story: "the file is not png, webp or jpeg." } } },
};
export const Resized: Story = {
  args: { state: "resized", value: avatarImageUrl, resize: canvasResize },
  parameters: { docs: { description: { story: "the host passed the canvas resize helper, so a large picture was scaled to 256 px and encoded as webp." } } },
};
export const Saving: Story = {
  args: { state: "saving", value: avatarImageUrl },
  parameters: { docs: { description: { story: "controls are disabled while the picture is stored." } } },
};
export const Saved: Story = {
  args: { state: "saved", value: avatarImageUrl },
  parameters: { docs: { description: { story: "the picture is stored and shown." } } },
};
