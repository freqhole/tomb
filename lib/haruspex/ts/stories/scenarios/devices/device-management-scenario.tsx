import { DeviceLink, DeviceList, type DeviceListView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import { devices, linkWords } from "../../components/devices/fixtures";
import "../../_stage/scenario-surface.css";

export function DeviceManagementScenario(props: { onStatus: (message: string) => void; initialModel?: DeviceListView }) {
  const [model, setModel] = createSignal<DeviceListView>(props.initialModel ?? devices);
  const [linking, setLinking] = createSignal(false);
  return (
    <div class="sb-scenario-surface sb-scenario-surface--padded">
      <Show when={linking()} fallback={
        <DeviceList model={model()} onLink={() => setLinking(true)} onRemove={(action, id) => {
          setModel(current => ({
            ...current, removingId: action === "ask" ? id : undefined,
            devices: action === "confirm" ? current.devices.filter(device => device.id !== id) : current.devices,
          }));
          if (action === "confirm") props.onStatus("the sample device was removed.");
        }} />
      }>
        <DeviceLink model={{ status: "compare", words: linkWords }} onRetry={() => setLinking(false)} onConfirm={matches => {
          setLinking(false);
          props.onStatus(matches ? "the sample linking words match." : "the sample link was stopped.");
        }} />
      </Show>
    </div>
  );
}
