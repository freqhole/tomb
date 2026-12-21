import { PeerServerSummary, type PeerServerSummaryProps } from "../../peers/peer-server-summary.jsx";
import { joinClasses } from "../join-classes.js";

export type HxPeerServerSummaryProps = PeerServerSummaryProps;

export function HxPeerServerSummary(props: HxPeerServerSummaryProps) {
  return (
    <PeerServerSummary
      info={props.info}
      p2p={props.p2p}
      image={props.image}
      translate={props.translate}
      classes={{
        container: joinClasses("hx-peer-summary", props.classes?.container),
        row: joinClasses("hx-peer-summary__row", props.classes?.row),
        image: joinClasses("hx-peer-summary__image", props.classes?.image),
        body: joinClasses("hx-peer-summary__body", props.classes?.body),
        name: joinClasses("hx-peer-summary__name", props.classes?.name),
        description: joinClasses("hx-peer-summary__description", props.classes?.description),
        version: joinClasses("hx-peer-summary__version", props.classes?.version),
      }}
    />
  );
}
