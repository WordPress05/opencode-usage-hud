import test from "node:test"
import assert from "node:assert/strict"
import { capitalizeVariant, nativeTurnMeta, type NativeMessage } from "../gui/native.ts"

const model = { id: "deepseek-v4.1-flash-1214", providerID: "custom", variant: "max" }

function turn(): NativeMessage[] {
  return [
    { id: "u1", type: "user", time: { created: 100_000 } },
    {
      id: "a1",
      type: "assistant",
      time: { created: 100_500, firstToken: 101_000, streamed: 103_000, completed: 104_000 },
      model,
      tokens: { output: 300, reasoning: 100 },
      content: [{ type: "reasoning", text: "x".repeat(100) }],
    },
    {
      id: "a2",
      type: "assistant",
      time: { created: 104_500, firstToken: 104_800, streamed: 105_800, completed: 106_000 },
      model,
      tokens: { output: 50, reasoning: 0 },
    },
    { id: "u2", type: "user", time: { created: 200_000 } },
    { id: "a3", type: "assistant", time: { created: 200_100, completed: 201_100 }, model, tokens: { output: 10 } },
  ]
}

test("nativeTurnMeta matches native duration, tps and variant across steps", () => {
  const meta = nativeTurnMeta(turn(), "a1")
  assert.equal(meta?.variant, "max")
  assert.equal(meta?.durationSeconds, 6)
  assert.equal(meta?.tps, 150)
})

test("nativeTurnMeta scopes duration and tps to the target turn", () => {
  const meta = nativeTurnMeta(turn(), "a3")
  assert.equal(meta?.durationSeconds, 1)
  assert.equal(meta?.tps, undefined)
})

test("nativeTurnMeta falls back to request duration when reasoning is hidden", () => {
  const messages: NativeMessage[] = [
    { id: "u", type: "user", time: { created: 1_000 } },
    {
      id: "a",
      type: "assistant",
      time: { created: 1_000, firstToken: 1_100, streamed: 2_000, completed: 2_000 },
      model,
      tokens: { output: 10, reasoning: 100 },
      content: [],
    },
  ]
  const meta = nativeTurnMeta(messages, "a")
  assert.equal(meta?.durationSeconds, 1)
  assert.equal(meta?.tps, 110)
})

test("nativeTurnMeta ignores non-assistant targets and unknown ids", () => {
  assert.equal(nativeTurnMeta(turn(), "u1"), undefined)
  assert.equal(nativeTurnMeta(turn(), "missing"), undefined)
})

test("capitalizeVariant", () => {
  assert.equal(capitalizeVariant("max"), "Max")
  assert.equal(capitalizeVariant("high"), "High")
  assert.equal(capitalizeVariant("default"), undefined)
  assert.equal(capitalizeVariant(undefined), undefined)
})
