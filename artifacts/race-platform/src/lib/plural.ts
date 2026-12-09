/** "1 rider", "3 riders", "0 riders". Pass the plural form when adding "s" is wrong. */
export function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
