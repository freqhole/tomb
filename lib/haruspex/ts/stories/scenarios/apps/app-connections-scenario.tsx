import { AppConsent, ConnectedApps } from "@freqhole/haruspex/solid/ui";
import { appConsentRequest, createAppConsentExample } from "../../_stage/app-consent-example";
import "../../_stage/scenario-surface.css";

export function AppConnectionsScenario(props: { onStatus: (message: string) => void }) {
  const example = createAppConsentExample(() => appConsentRequest, [],
    decision => props.onStatus(`sample app access: ${decision}.`),
    () => props.onStatus("sample app access was revoked."));
  return (
    <div class="sb-scenario-surface sb-scenario-surface--padded">
      <AppConsent request={example.request()} onDecision={example.decide} />
      <ConnectedApps apps={example.apps()} onRevoke={example.revoke} />
    </div>
  );
}
