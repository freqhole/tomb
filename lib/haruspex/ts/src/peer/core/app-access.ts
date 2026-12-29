import type { PeerKey } from "../../identity/index.js";
import type { CoreContext } from "./context.js";

/** the shared knock/invite acceptance path; registry metadata is not an access grant. */
export async function acceptAppAccess(ctx: CoreContext, app: string, authority: PeerKey): Promise<void> {
  const registered = await ctx.inbox.registerApp({ app, name: app, version: 1, kinds: [] }, { ifAbsent: true });
  if (!registered.ok) throw new Error("app registration failed");
  ctx.track(ctx.relay.refreshAppProvider(app, authority));
  ctx.options.onChange?.();
}
