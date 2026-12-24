import { ConversationsScenario, friendSamples, groupSample } from "../chat/conversations-scenario";

export function WelcomeConversations() {
  return (
    <section class="sb-welcome__conversations" aria-label="sample conversations">
      <ConversationsScenario samples={[...friendSamples, groupSample]} />
    </section>
  );
}
