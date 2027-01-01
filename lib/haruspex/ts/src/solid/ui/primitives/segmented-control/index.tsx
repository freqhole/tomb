import { RadioList, type RadioListProps } from "../radio-list/index.jsx";

export type SegmentedControlProps = RadioListProps;

export function SegmentedControl(props: SegmentedControlProps) {
  return <RadioList {...props} layout="segmented" />;
}
