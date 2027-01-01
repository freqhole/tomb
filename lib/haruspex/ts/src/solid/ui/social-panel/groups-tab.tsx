import { createMemo, createSignal, useContext } from "solid-js";
import type { PeopleRows } from "../friends/people-rows.js";
import { GroupPanel, type GroupPanelProps } from "../groups/group-panel.jsx";
import { GroupRow, matchingGroups } from "../groups/group-row.jsx";
import { useT } from "../i18n/context.jsx";
import { DEFAULT_LIST_CHUNK, memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { SearchField } from "../patterns/search-field/index.jsx";
import { IconButton } from "../primitives/index.js";
import { EmptyState } from "../shared/empty-state.jsx";
import { activateRow } from "../patterns/row/activate-row.js";
import { WorkspaceLayout } from "./workspace-layout.jsx";

export function GroupsTab(props: Omit<GroupPanelProps, "children"> & { rows?: PeopleRows }) {
  const t = useT();
  const layout = useContext(WorkspaceLayout);
  const [query, setQuery] = createSignal("");
  return <GroupPanel {...props}>{model => {
    const groups = createMemo(() => matchingGroups(model.list,
      (layout?.wide() ? layout.query?.() ?? "" : query()).trim().toLocaleLowerCase(), props.rows));
    const source = memorySource(groups);
    return <section class="hx-groups-tab" aria-label={t("groups-list")}>
      <div class="hx-friend-list__tools" hidden={layout?.wide()}>
        <SearchField value={query()} onValueChange={setQuery} label={t("groups-search")}
          action={<IconButton variant="primary" icon="plus" label={t("groups-new")} onClick={model.create} />} />
      </div>
      <div onKeyDown={activateRow}>
        <VirtualList source={source} key={({ group }) => group.id} label={t("groups-list")} estimateSize={52} windowFrom={DEFAULT_LIST_CHUNK}
          empty={<EmptyState title={t(model.list.length ? "groups-no-match" : "groups-empty")}
            detail={model.list.length ? undefined : t("groups-empty-detail")} />}>
          {row => <GroupRow {...row()} selected={model.selectedId === row().group.id}
            menu={model.menu(row())}
            metadata={props.rows?.metadata("group", row().group.id)}
            onOpen={id => {
              layout?.activate?.();
              if (layout?.wide()) props.onSelectedIdChange(undefined);
              const activate = props.rows?.openGroup ?? ((_group, detail) => detail());
              activate(row().group, () => model.open(id));
            }} />}
        </VirtualList>
      </div>
    </section>;
  }}</GroupPanel>;
}
