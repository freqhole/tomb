import { ConversationsScenario, friendSamples, groupSample } from "../chat/conversations-scenario";

export function WelcomeConversations(props: { onUnreadChange: (count: number) => void; request?: { id: string }; personIds?: Record<string, string> }) {
  return (
    <section class="sb-welcome__conversations" aria-label="sample conversations">
      <ConversationsScenario samples={[...friendSamples, groupSample]} onUnreadChange={props.onUnreadChange} request={props.request} personIds={props.personIds} />
    </section>
  );
}
