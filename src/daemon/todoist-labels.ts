/** Label marking a to-do only the human can do: never dispatched, claimed, probed or redriven. */
export const OPERATOR_LABEL = "operator";

/** True when the labels mark an operator-only to-do (case-insensitive). */
export function isOperatorOwned(labels: readonly unknown[] | undefined | null): boolean {
  return Array.isArray(labels) && labels.some((l) => String(l).trim().toLowerCase() === OPERATOR_LABEL);
}
