import { parse, Visitor, type Message, type Pattern, type VariableReference } from "@fluent/syntax";

export function parseCatalog(source: string): Message[] {
  const messages: Message[] = [];
  const ids = new Set<string>();
  for (const entry of parse(source, {}).body) {
    if (entry.type === "Junk") {
      throw new Error(
        `invalid Fluent catalog: ${entry.annotations.map((item) => item.message).join("; ")}`,
      );
    }
    if (entry.type !== "Message" && entry.type !== "Term") continue;
    const id = entry.type === "Term" ? `-${entry.id.name}` : entry.id.name;
    if (ids.has(id)) throw new Error(`duplicate Fluent message: ${id}`);
    ids.add(id);
    if (entry.type === "Message") messages.push(entry);
  }
  return messages;
}

export function messageParameters(pattern: Pattern): string[] {
  class Parameters extends Visitor {
    names = new Set<string>();
    override visitVariableReference(node: VariableReference) {
      this.names.add(node.id.name);
    }
    override visitMessageReference() {
      throw new Error("generated message parameters do not yet support message references");
    }
    override visitTermReference() {
      throw new Error("generated message parameters do not yet support term references");
    }
  }
  const visitor = new Parameters();
  visitor.visit(pattern);
  return [...visitor.names].sort();
}
