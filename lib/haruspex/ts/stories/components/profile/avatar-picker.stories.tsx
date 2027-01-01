import { AvatarPicker, canvasResize, checkAvatarFile, type AvatarPickerProps } from "@freqhole/haruspex/solid/ui";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { nancyAvatar, people } from "../../_data/cast";
import { statesStory } from "../../_support/states";

const meta = {
  title: "Components/Profile/Avatar picker",
  component: AvatarPicker,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "pick and preview a profile picture: click the picture (or choose file while empty) to pick one; it is saved with the rest of the form. the host checks the file and passes the state; the picker only shows it. falls back to colored initials while empty." } },
    haruspex: { flow: "F5" },
  },
  args: {
    name: people.nancy.name,
    initials: people.nancy.initials,
    tone: people.nancy.tone,
    state: "empty",
    maxBytes: 256 * 1024,
    onPick: fn(),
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
          onClear={() => { args.onClear(); updateArgs({ state: "empty", value: undefined }); }}
        />
      </main>
    );
  },
} satisfies Meta<typeof AvatarPicker>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "no picture yet, so the colored initials stand in." } } },
};

const states = {
  preview: { caption: "a picked picture is previewed until the form is saved; hover it to see the pencil.", args: { state: "preview", value: nancyAvatar, accent: "#d94f8a" } },
  "too-big": { caption: "the host found the file over the size limit; the message mentions the limit.", args: { state: "too-big" } },
  "wrong-type": { caption: "the file is not png, webp or jpeg.", args: { state: "wrong-type" } },
  resized: {
    caption: "the host passed the canvas resize helper, so a large picture was scaled to 256 px and encoded as webp.",
    args: { state: "resized", value: nancyAvatar, resize: canvasResize },
  },
  saving: { caption: "controls are disabled while the picture is stored.", args: { state: "saving", value: nancyAvatar } },
  saved: { caption: "the picture is stored and shown.", args: { state: "saved", value: nancyAvatar } },
} satisfies Record<string, { caption: string; args: Partial<AvatarPickerProps> }>;

export const States: Story = statesStory(states, (args: AvatarPickerProps) => <AvatarPicker {...args} />);
