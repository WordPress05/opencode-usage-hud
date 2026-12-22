import test from "node:test"
import assert from "node:assert/strict"
import { formatDurationMs, formatElapsed, formatPercent, formatTokens, formatTps, formatUsd } from "../gui/format.ts"
import { costKind, costText } from "../gui/pricing.ts"

test("formatTokens compacts large numbers", () => {
  assert.equal(formatTokens(0), "0")
  assert.equal(formatTokens(639), "639")
  assert.equal(formatTokens(1000), "1K")
  assert.equal(formatTokens(1500), "1.5K")
  assert.equal(formatTokens(18200), "18.2K")
  assert.equal(formatTokens(1_250_000), "1.25M")
})

test("formatElapsed switches units", () => {
  assert.equal(formatElapsed(500), "500ms")
  assert.equal(formatElapsed(12_340), "12.3s")
  assert.equal(formatElapsed(65_000), "1m 05s")
  assert.equal(formatElapsed(3_665_000), "1h 01m")
})

test("formatDurationMs and formatTps and formatPercent", () => {
  assert.equal(formatDurationMs(undefined), "—")
  assert.equal(formatDurationMs(312), "312ms")
  assert.equal(formatDurationMs(1234), "1.23s")
  assert.equal(formatTps(0), "0")
  assert.equal(formatTps(42.53), "42.5")
  assert.equal(formatTps(150), "150")
  assert.equal(formatPercent(undefined), "—")
  assert.equal(formatPercent(0.876), "88%")
})

test("formatUsd picks precision", () => {
  assert.equal(formatUsd(0), "$0")
  assert.equal(formatUsd(0.0004), "$0.0004")
  assert.equal(formatUsd(0.0123), "$0.012")
  assert.equal(formatUsd(1.234), "$1.23")
})

test("cost rules: recorded, free, unknown", () => {
  assert.equal(costKind(0.01, true), "recorded")
  assert.equal(costKind(0.01, undefined), "recorded")
  assert.equal(costKind(0, false), "free")
  assert.equal(costKind(0, true), "unknown")
  assert.equal(costKind(0, undefined), "unknown")

  const labels = { free: "free", unknown: "—" }
  assert.equal(costText(0.012, true, labels), "$0.012")
  assert.equal(costText(0, false, labels), "free")
  assert.equal(costText(0, true, labels), "—")
  assert.equal(costText(0, undefined, labels), "—")
})
