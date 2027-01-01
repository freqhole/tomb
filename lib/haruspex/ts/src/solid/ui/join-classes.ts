export function joinClasses(...values: Array<string | undefined>): string {
  return values.filter(Boolean).join(" ");
}
