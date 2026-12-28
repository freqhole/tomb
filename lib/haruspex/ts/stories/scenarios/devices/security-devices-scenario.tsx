import { DeviceLink, SecurityDevicesSection, type SecurityDeviceIcon, type SecurityDeviceItem } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import { linkWords, removedSecurityDevices, securityDevices } from "../../components/devices/fixtures";

// the security and devices section on sample state, shared by its story, the welcome panel and the tour.
export function SecurityDevicesScenario(props: { onStatus?: (message: string) => void }) {
  const [devices, setDevices] = createSignal<SecurityDeviceItem[]>(securityDevices);
  const [hasSecurityKey, setHasSecurityKey] = createSignal(true);
  const [linking, setLinking] = createSignal(false);
  const edit = (id: string, change: { name?: string; icon?: SecurityDeviceIcon }) => setDevices(current => current.map(device => device.id !== id ? device : {
    ...device, icon: change.icon ?? device.icon,
    name: change.name === undefined ? device.name : change.name || securityDevices.find(sample => sample.id === id)!.name,
  }));
  return <Show when={linking()} fallback={
    <SecurityDevicesSection devices={devices()} removed={removedSecurityDevices}
      protection={{ hasSecondDevice: devices().length > 1, hasSecurityKey: hasSecurityKey() }}
      onLinkDevice={() => setLinking(true)} onEdit={edit} onReplaceKey={() => undefined} onLostOrStolen={() => undefined}
      onAddSecurityKey={() => setHasSecurityKey(true)}
      onRemove={id => { setDevices(current => current.filter(device => device.id !== id)); props.onStatus?.("the sample device was removed."); }} />
  }>
    <DeviceLink model={{ status: "compare", words: linkWords }} onRetry={() => setLinking(false)} onConfirm={matches => {
      setLinking(false);
      props.onStatus?.(matches ? "the sample linking words match." : "the sample link was stopped.");
    }} />
  </Show>;
}
