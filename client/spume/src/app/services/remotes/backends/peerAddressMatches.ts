// lookup compatibility for older address formats; this does not prove identity.
export function peerAddressMatches(a: string, b: string): boolean {
  const nodeId = /^[a-f0-9]{64}$/i;
  return a === b || (nodeId.test(a) && b.includes(a)) || (nodeId.test(b) && a.includes(b));
}
