import { decodeShareToken, routeShareDeepLink } from "../../../utils/permalink";
import { takePendingDeepLinks } from "./commands";
import { onEvent } from "./events";

interface ShareDeepLinkSink {
  open(token: string): void;
  record(token: string): void;
}

/**
 * subscribe before draining so links received during startup are not lost.
 * the host queues and emits each runtime link, so overlap is removed once.
 */
export function startShareDeepLinks(sink: ShareDeepLinkSink): () => void {
  let stopped = false;
  let unlisten: (() => void) | undefined;
  let draining = true;
  const buffered: string[] = [];

  const receive = (url: string) => {
    routeShareDeepLink(url, {
      onShare: (token) => {
        try {
          decodeShareToken(token);
          sink.record(token);
        } catch {
          // the resolver reports the invalid or unsupported token.
        }
        sink.open(token);
      },
      onMalformed: () => sink.open("!"),
    });
  };

  void (async () => {
    try {
      const stop = await onEvent((event) => {
        if (stopped || event.type !== "share-link-received") return;
        if (draining) buffered.push(event.data.url);
        else receive(event.data.url);
      });
      if (stopped) {
        stop();
        return;
      }
      unlisten = stop;
    } catch (error) {
      console.error("failed to subscribe to app deep links:", error);
    }

    if (stopped) return;
    const pending = await takePendingDeepLinks();
    if (stopped) return;
    let handledPending: string | undefined;
    for (const url of pending) {
      let handled = false;
      routeShareDeepLink(url, {
        onShare: () => { handled = true; },
        onMalformed: () => { handled = true; },
      });
      if (handled) {
        receive(url);
        handledPending = url;
        break;
      }
    }
    draining = false;
    for (const url of buffered) {
      if (url === handledPending) handledPending = undefined;
      else receive(url);
    }
  })();

  return () => {
    stopped = true;
    unlisten?.();
  };
}
