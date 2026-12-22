/**
 * Cost display rules for the Desktop plugin.
 *
 * OpenCode Desktop records per-step cost in USD but its plugin API only
 * exposes a model's `paid` flag, not per-token prices. So we show the recorded
 * value when there is one, "free" for models marked free, and a dash otherwise
 * instead of inventing an estimate.
 */

import { formatUsd } from "./format.ts"

export type CostKind = "recorded" | "free" | "unknown"

export interface CostLabels {
  free: string
  unknown: string
}

export function costKind(cost: number, paid: boolean | undefined): CostKind {
  if (Number.isFinite(cost) && cost > 0) return "recorded"
  if (paid === false) return "free"
  return "unknown"
}

export function costText(cost: number, paid: boolean | undefined, labels: CostLabels): string {
  const kind = costKind(cost, paid)
  if (kind === "recorded") return formatUsd(cost)
  if (kind === "free") return labels.free
  return labels.unknown
}
