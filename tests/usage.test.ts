import test from "node:test"
import assert from "node:assert/strict"
import {
  agentFromTurn,
  createSessionState,
  estimateOutputTokens,
  handleSessionEvent,
  restoreTurn,
  snapshotTurn,
  summarizeTurn,
  tokensFromApi,
  totalTokens,
} from "../gui/usage.ts"

const model = { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" }

function started(state: ReturnType<typeof createSessionState>, at: number) {
  return handleSessionEvent(state, "session.execution.started", { sessionID: state.sessionID }, at)
}

function stepStarted(state: ReturnType<typeof createSessionState>, id: string, at: number, agent = "build") {
  return handleSessionEvent(
    state,
    "session.step.started",
    { sessionID: state.sessionID, assistantMessageID: id, agent, model, started: at },
    at,
  )
}

test("single step turn: live estimate, TTFT, TPS, cache hit and cost", () => {
  const state = createSessionState("s1")
  started(state, 1000)
  stepStarted(state, "m1", 1000)

  handleSessionEvent(state, "session.step.first-token", { sessionID: "s1", assistantMessageID: "m1" }, 1300)
  handleSessionEvent(state, "session.text.delta", { sessionID: "s1", assistantMessageID: "m1", delta: "x".repeat(350) }, 1500)

  let summary = summarizeTurn(state.turn!, 2000)
  assert.equal(summary.running, true)
  assert.equal(summary.ttftMs, 300)
  assert.equal(summary.liveOutput, 100)
  assert.equal(summary.outTotal, 100)
  assert.equal(summary.elapsedMs, 1000)
  assert.ok(summary.tps > 0)
  assert.equal(summary.model?.id, "deepseek-v4.1-flash")
  assert.equal(summary.agent, "build")

  handleSessionEvent(
    state,
    "session.step.ended",
    {
      sessionID: "s1",
      assistantMessageID: "m1",
      finish: "stop",
      cost: 0.012,
      tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 500, write: 100 } },
    },
    5000,
  )
  const done = handleSessionEvent(state, "session.execution.succeeded", { sessionID: "s1" }, 5000)
  assert.ok(done.completed)

  summary = summarizeTurn(state.turn!, 9000)
  assert.equal(summary.running, false)
  assert.equal(summary.liveOutput, 0)
  assert.equal(summary.tokens.input, 1000)
  assert.equal(summary.tokens.output, 200)
  assert.equal(summary.tokens.reasoning, 50)
  assert.equal(summary.tokens.cacheRead, 500)
  assert.equal(summary.tokens.cacheWrite, 100)
  assert.equal(summary.outTotal, 250)
  assert.equal(summary.cost, 0.012)
  assert.equal(summary.steps, 1)
  assert.ok(Math.abs(summary.tps - 250 / 3.7) < 0.01)
  assert.ok(Math.abs((summary.cacheHitRate ?? 0) - 500 / 1600) < 1e-9)
  assert.equal(summary.elapsedMs, 4000)
})

test("multi-step tool turn sums every step and decode time", () => {
  const state = createSessionState("s2")
  started(state, 0)
  stepStarted(state, "m1", 0)
  handleSessionEvent(state, "session.step.first-token", { sessionID: "s2", assistantMessageID: "m1" }, 100)
  handleSessionEvent(state, "session.text.delta", { sessionID: "s2", assistantMessageID: "m1", delta: "abcd" }, 200)
  handleSessionEvent(
    state,
    "session.step.ended",
    {
      sessionID: "s2",
      assistantMessageID: "m1",
      finish: "tool-calls",
      cost: 0.01,
      tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    1100,
  )
  stepStarted(state, "m2", 5000)
  handleSessionEvent(state, "session.step.first-token", { sessionID: "s2", assistantMessageID: "m2" }, 5100)
  handleSessionEvent(state, "session.step.ended", { sessionID: "s2", assistantMessageID: "m2", finish: "stop", cost: 0.02, tokens: { input: 200, output: 30, reasoning: 10, cache: { read: 100, write: 0 } } }, 7100)
  handleSessionEvent(state, "session.execution.succeeded", { sessionID: "s2" }, 7100)

  const summary = summarizeTurn(state.turn!, 9999)
  assert.equal(summary.steps, 2)
  assert.equal(summary.tokens.input, 300)
  assert.equal(summary.tokens.output, 50)
  assert.equal(summary.tokens.reasoning, 10)
  assert.equal(summary.tokens.cacheRead, 100)
  assert.equal(summary.outTotal, 60)
  assert.equal(summary.cost, 0.03)
  // decode time = (1100-100) + (7100-5100) = 3000ms
  assert.ok(Math.abs(summary.tps - 60 / 3) < 1e-9)
  assert.equal(summary.elapsedMs, 7100)
})

test("child session is summarized separately and never merged into parent turn", () => {
  const parent = createSessionState("parent")
  const child = createSessionState("child")
  started(parent, 0)
  stepStarted(parent, "p1", 0)
  handleSessionEvent(parent, "session.step.ended", { sessionID: "parent", assistantMessageID: "p1", cost: 0.01, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } }, 1000)

  started(child, 200)
  stepStarted(child, "c1", 200, "explore")
  handleSessionEvent(child, "session.step.ended", { sessionID: "child", assistantMessageID: "c1", cost: 0.5, tokens: { input: 999, output: 500, reasoning: 0, cache: { read: 0, write: 0 } } }, 900)

  const parentSummary = summarizeTurn(parent.turn!, 1500)
  assert.equal(parentSummary.tokens.input, 10)
  assert.equal(parentSummary.cost, 0.01)

  const agent = agentFromTurn("child", child.turn!, { title: "Explore", agent: "explore" })
  assert.equal(agent.tokens.input, 999)
  assert.equal(agent.cost, 0.5)
  assert.equal(agent.status, "running")
  assert.equal(agent.title, "Explore")
  assert.equal(agent.agent, "explore")
})

test("failed and interrupted turns keep recorded tokens and set final status", () => {
  const state = createSessionState("s3")
  started(state, 0)
  stepStarted(state, "m1", 0)
  handleSessionEvent(state, "session.step.failed", { sessionID: "s3", assistantMessageID: "m1", cost: 0.002, tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } }, 500)
  handleSessionEvent(state, "session.execution.failed", { sessionID: "s3", error: { message: "boom" } }, 600)

  const summary = summarizeTurn(state.turn!, 1000)
  assert.equal(summary.status, "failed")
  assert.equal(summary.tokens.input, 50)
  assert.equal(summary.cost, 0.002)
  assert.equal(state.turn?.error, "boom")

  const other = createSessionState("s4")
  started(other, 0)
  stepStarted(other, "m2", 0)
  handleSessionEvent(other, "session.execution.interrupted", { sessionID: "s4", reason: "user" }, 100)
  assert.equal(other.turn?.status, "interrupted")
  assert.equal(other.turn?.endedAt, 100)
})

test("a new execution supersedes a running turn", () => {
  const state = createSessionState("s5")
  started(state, 0)
  stepStarted(state, "m1", 0)
  started(state, 5000)
  assert.equal(state.turn?.startedAt, 5000)
  assert.equal(state.turn?.status, "running")
})

test("usage.updated tracks session totals without touching the turn", () => {
  const state = createSessionState("s6")
  handleSessionEvent(state, "session.usage.updated", { sessionID: "s6", cost: 1.5, tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 30, write: 0 } } }, 100)
  assert.equal(state.sessionCost, 1.5)
  assert.equal(state.sessionTokens?.cacheRead, 30)
  assert.equal(state.turn, undefined)
})

test("tokensFromApi accepts cache.read/write and camelCase", () => {
  assert.deepEqual(tokensFromApi({ input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } }), {
    input: 1,
    output: 2,
    reasoning: 3,
    cacheRead: 4,
    cacheWrite: 5,
  })
  assert.deepEqual(tokensFromApi({ input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 }), {
    input: 1,
    output: 2,
    reasoning: 3,
    cacheRead: 4,
    cacheWrite: 5,
  })
  assert.deepEqual(tokensFromApi(undefined), { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 })
})

test("snapshot and restore keep the last turn and agents", () => {
  const state = createSessionState("s7")
  started(state, 10)
  stepStarted(state, "m1", 10)
  handleSessionEvent(state, "session.step.ended", { sessionID: "s7", assistantMessageID: "m1", cost: 0.003, tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } }, 100)
  handleSessionEvent(state, "session.execution.succeeded", { sessionID: "s7" }, 100)
  state.agents["child-1"] = agentFromTurn("child-1", state.turn!, { title: "child" })

  const saved = JSON.parse(JSON.stringify(snapshotTurn(state)))
  const restored = createSessionState("s7")
  restoreTurn(restored, saved)
  const summary = summarizeTurn(restored.turn!, 999)
  assert.equal(summary.tokens.input, 7)
  assert.equal(summary.status, "succeeded")
  assert.equal(restored.agents["child-1"].title, "child")
})

test("totalTokens sums every bucket and tolerates undefined", () => {
  assert.equal(totalTokens(undefined), 0)
  assert.equal(
    totalTokens({ input: 10, output: 5, reasoning: 2, cacheRead: 100, cacheWrite: 3 }),
    120,
  )
})

test("estimateOutputTokens is zero for empty and monotonic", () => {
  assert.equal(estimateOutputTokens(0), 0)
  assert.ok(estimateOutputTokens(100) > 0)
  assert.ok(estimateOutputTokens(200) > estimateOutputTokens(100))
})

test("step.streamed marks the first token; without a step it is a no-op", () => {
  const orphan = createSessionState("s8")
  const noStep = handleSessionEvent(orphan, "session.step.streamed", { sessionID: "s8", assistantMessageID: "m1" }, 500)
  assert.equal(noStep.changed, false)

  const state = createSessionState("s9")
  started(state, 0)
  stepStarted(state, "m1", 0)
  const effect = handleSessionEvent(state, "session.step.streamed", { sessionID: "s9", assistantMessageID: "m1" }, 250)
  assert.equal(effect.changed, true)
  const summary = summarizeTurn(state.turn!, 1000)
  assert.equal(summary.ttftMs, 250)
})

test("step.started re-entry updates the existing step instead of adding one", () => {
  const state = createSessionState("s10")
  started(state, 0)
  stepStarted(state, "m1", 0)
  const again = handleSessionEvent(
    state,
    "session.step.started",
    { sessionID: "s10", assistantMessageID: "m1", started: 500, agent: "orchestrator", model: { providerID: "strata", id: "other-model" } },
    600,
  )
  assert.equal(again.changed, true)
  const turn = state.turn!
  assert.equal(turn.steps.length, 1)
  assert.equal(turn.steps[0].started, 500)
  assert.equal(turn.steps[0].agent, "orchestrator")
  assert.equal(turn.steps[0].model?.id, "other-model")
  assert.equal(turn.activeStepID, "m1")
})
