import { Show } from "solid-js";
import type { AccessApprovalView } from "../../../panel/view-models/groups.js";
import { PersonRow } from "../people/person-row.jsx";
import { SegmentedChoice } from "../settings/segmented-choice.jsx";

export function AccessApproval(props: {
  request: AccessApprovalView;
  onRoleChange: (role: AccessApprovalView["role"]) => void;
  onDecision: (decision: "approved" | "denied", role: AccessApprovalView["role"]) => void;
}) {
  const outcome = () => {
    switch (props.request.decision) {
      case "approved": return `approved as ${props.request.role}`;
      case "denied": return "request denied";
      case "expired": return "request expired";
    }
  };
  return (
    <article class="hx-flow" aria-label="access approval">
      <h3>request for {props.request.resource}</h3>
      <PersonRow person={props.request.person} />
      <p>{props.request.message}</p>
      <Show when={props.request.decision === "pending"} fallback={<p role="status">{outcome()}</p>}>
        <SegmentedChoice label="grant role" options={props.request.roles.map(value => ({ value, label: value }))} value={props.request.role} onChange={props.onRoleChange} />
        <div class="hx-flow__actions">
          <button type="button" class="hx-button hx-button--primary" disabled={!props.request.roles.includes(props.request.role)} onClick={() => props.onDecision("approved", props.request.role)}>approve</button>
          <button type="button" class="hx-button hx-button--secondary" onClick={() => props.onDecision("denied", props.request.role)}>deny</button>
        </div>
      </Show>
    </article>
  );
}
