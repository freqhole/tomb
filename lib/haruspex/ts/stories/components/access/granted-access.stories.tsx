import { GrantedAccess } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const meta = {
  title: "Components/Access/Granted access",
  component: GrantedAccess,
  parameters: { haruspex: { flow: "F9", previewOnly: true, needs: ["peer.grantLifetime"], milestone: "FED1" } },
  args: {
    grants: [
      { resource: "record club", role: "admin", lifetime: { kind: "never" } },
      { resource: "listening room", role: "member", lifetime: { kind: "until", at: "2030-06-15" } },
      { resource: "record shelf", role: "viewer", lifetime: { kind: "inactive", days: 90 } },
    ],
  },
} satisfies Meta<typeof GrantedAccess>;

export default meta;
export const GrantLifetimes: StoryObj<typeof meta> = {};
