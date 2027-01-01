/**
 * compile-time drift checks between a hand-written facade type and the type a
 * schema infers. one line per type, type-only, no runtime cost:
 *
 *   type _AppEntry = Expect<Equal<AppEntry, z.infer<typeof appSchema>>>;
 *
 * the line fails to compile when the two types differ in any direction.
 */
export type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

export type Expect<T extends true> = T;
