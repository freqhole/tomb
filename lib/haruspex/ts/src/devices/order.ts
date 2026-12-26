/** the smallest id currently ready, not the smallest id in a batch of siblings. */
export class ReadyIds {
  private readonly ids: string[] = [];

  push(id: string): void {
    const ids = this.ids;
    let child = ids.length;
    while (child > 0) {
      const parent = Math.floor((child - 1) / 2);
      if (ids[parent] <= id) break;
      ids[child] = ids[parent];
      child = parent;
    }
    ids[child] = id;
  }

  pop(): string | undefined {
    const ids = this.ids;
    const first = ids[0];
    const last = ids.pop();
    if (last === undefined || ids.length === 0) return first;
    let parent = 0;
    for (let child = 1; child < ids.length; child = 2 * parent + 1) {
      if (child + 1 < ids.length && ids[child + 1] < ids[child]) child++;
      if (last <= ids[child]) break;
      ids[parent] = ids[child];
      parent = child;
    }
    ids[parent] = last;
    return first;
  }
}
