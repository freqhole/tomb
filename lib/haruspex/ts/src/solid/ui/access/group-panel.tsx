import { GroupPanel, type GroupPanelProps } from "../../admin/group-panel.jsx";
import { joinClasses } from "../join-classes.js";

export interface HxGroupPanelProps extends GroupPanelProps {
  /** extra class for the wrapper. */
  class?: string;
}

export function HxGroupPanel(props: HxGroupPanelProps) {
  return (
    <div class={joinClasses("hx-group-panel", props.class)}>
      <GroupPanel
        state={props.state}
        translate={props.translate}
        showError={props.showError}
        classes={{
          section: joinClasses("hx-group-panel__section", props.classes?.section),
          title: joinClasses("hx-group-panel__title", props.classes?.title),
          error: joinClasses("hx-group-panel__error", props.classes?.error),
          form: joinClasses("hx-group-panel__form", props.classes?.form),
          label: joinClasses("hx-group-panel__label", props.classes?.label),
          input: joinClasses("hx-group-panel__input", props.classes?.input),
          submit: joinClasses("hx-group-panel__submit", props.classes?.submit),
          list: joinClasses("hx-group-panel__list", props.classes?.list),
          row: joinClasses("hx-group-panel__row", props.classes?.row),
          name: joinClasses("hx-group-panel__name", props.classes?.name),
          status: joinClasses("hx-group-panel__status", props.classes?.status),
          action: joinClasses("hx-group-panel__action", props.classes?.action),
          members: joinClasses("hx-group-panel__members", props.classes?.members),
          membersTitle: joinClasses("hx-group-panel__members-title", props.classes?.membersTitle),
          memberCount: joinClasses("hx-group-panel__member-count", props.classes?.memberCount),
        }}
      />
    </div>
  );
}
