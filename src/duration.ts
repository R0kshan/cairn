/** How long something took, for a person to read: `110 ms`, `1.7 s`, `31 s`. */
export function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(ms < 9950 ? 1 : 0)} s`;
}
