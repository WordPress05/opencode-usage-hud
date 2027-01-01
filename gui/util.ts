/** Coerce an unknown value to a finite number, defaulting to 0. */
export function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}