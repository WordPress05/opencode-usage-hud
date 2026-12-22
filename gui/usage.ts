/**
 * Pure usage accounting for a single OpenCode session.
 *
 * The desktop window half feeds normalized server events into
 * `handleSessionEvent`; rendering reads `summarizeTurn`. Nothing in this file
 * touches host APIs, so it runs under `node --test` unchanged.
 */

export interface TokenCounts {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export type TurnStatus = "running" | "succeeded" | "failed" | "interrupted"

export interface StepState {
  id: string
  index: number
  started: number
  firstToken?: number
  completed?: number
  finish?: string
  model?: ModelRef
  agent?: string
  /** Exact provider-reported tokens once the step ended. */
  tokens: TokenCounts
  /** Exact provider-reported cost in USD once the step ended. */
  cost: number
  /** Characters received from text/reasoning/tool-input deltas. */
  streamedChars: number
  /** Live estimate for the in-flight step, replaced by exact tokens on step end. */
  estimatedOutput: number
  ended: boolean
  failed?: boolean
}

export interface AgentState {
  sessionID: string
  title?: string
  agent?: string
  providerID?: string
  modelID?: string
  status: TurnStatus
  tokens: TokenCounts
  /** Output + reasoning, plus live estimate while running. */
  outTotal: number
  cost: number
  startedAt?: number
  endedAt?: number
  steps: number
}

export interface TurnState {
  sessionID: string
  startedAt: number
  endedAt?: number
  status: TurnStatus
  steps: StepState[]
  /** Exact tokens accumulated from ended steps. */
  tokens: TokenCounts
  /** Exact cost accumulated from ended steps. */
  cost: number
  ttftMs?: number
  firstTokenAt?: number
  activeStepID?: string
  error?: string
}

export interface SessionState {
  sessionID: string
  turn?: TurnState
  /** Subagent sessions of the current/last turn, keyed by child session id. */
  agents: Record<string, AgentState>
  sessionCost?: number
  sessionTokens?: TokenCounts
}

export interface SavedTurn {
  turn: TurnState
  agents: AgentState[]
}

export interface EventEffect {
  changed: boolean
  /** Set when this event finalized the turn. */
  completed?: TurnState
  /** Set when a new turn started. */
  started?: boolean
}

export interface TurnSummary {
  status: TurnStatus
  running: boolean
  startedAt: number
  endedAt?: number
  elapsedMs: number
  steps: number
  /** Exact tokens from ended steps. */
  tokens: TokenCounts
  /** Live estimate for the active step (0 when idle). */
  liveOutput: number
  /** Exact output + reasoning + live estimate. */
  outTotal: number
  cost: number
  ttftMs?: number
  tps: number
  cacheHitRate?: number
  model?: ModelRef
  agent?: string
  activeStep?: StepState
}

export function emptyTokens(): TokenCounts {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

export function addTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

/** Total billed tokens across every bucket (same sum OpenCode's TokenUsage.total uses). */
export function totalTokens(tokens: TokenCounts | undefined): number {
  if (!tokens) return 0
  return tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** Accepts both OpenCode's `{ cache: { read, write } }` and camelCase `{ cacheRead, cacheWrite }`. */
export function tokensFromApi(raw: unknown): TokenCounts {
  const value = (raw ?? {}) as Record<string, any>
  const cache = (value.cache ?? {}) as Record<string, any>
  return {
    input: num(value.input),
    output: num(value.output),
    reasoning: num(value.reasoning),
    cacheRead: num(value.cacheRead ?? cache.read),
    cacheWrite: num(value.cacheWrite ?? cache.write),
  }
}

export function createSessionState(sessionID: string): SessionState {
  return { sessionID, agents: {} }
}

export function createTurn(sessionID: string, startedAt: number): TurnState {
  return {
    sessionID,
    startedAt,
    status: "running",
    steps: [],
    tokens: emptyTokens(),
    cost: 0,
  }
}

/** Rough live estimate while a step streams; always replaced by provider counts on step end. */
export function estimateOutputTokens(chars: number): number {
  if (chars <= 0) return 0
  return Math.max(1, Math.round(chars / 3.5))
}

function normalizeModel(raw: unknown): ModelRef | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const value = raw as Record<string, any>
  const providerID = typeof value.providerID === "string" ? value.providerID : undefined
  const id = typeof value.id === "string" ? value.id : typeof value.modelID === "string" ? value.modelID : undefined
  if (!providerID || !id) return undefined
  return { providerID, id, variant: typeof value.variant === "string" ? value.variant : undefined }
}

function ensureTurn(state: SessionState, at: number): TurnState {
  if (!state.turn) state.turn = createTurn(state.sessionID, at)
  return state.turn
}

function findStep(turn: TurnState, id: string | undefined): StepState | undefined {
  if (id) {
    const found = turn.steps.find((step) => step.id === id)
    if (found) return found
  }
  if (turn.activeStepID) {
    const active = turn.steps.find((step) => step.id === turn.activeStepID)
    if (active) return active
  }
  return turn.steps[turn.steps.length - 1]
}

function ensureStep(turn: TurnState, id: string | undefined, at: number): StepState {
  const existing = id ? turn.steps.find((step) => step.id === id) : undefined
  if (existing) return existing
  const step: StepState = {
    id: id ?? `step-${turn.steps.length + 1}`,
    index: turn.steps.length + 1,
    started: at,
    tokens: emptyTokens(),
    cost: 0,
    streamedChars: 0,
    estimatedOutput: 0,
    ended: false,
  }
  turn.steps.push(step)
  turn.activeStepID = step.id
  return step
}

function markFirstToken(turn: TurnState, step: StepState, at: number): void {
  if (step.firstToken === undefined) step.firstToken = at
  if (turn.firstTokenAt === undefined) {
    turn.firstTokenAt = step.firstToken
    if (turn.ttftMs === undefined) turn.ttftMs = Math.max(0, step.firstToken - step.started)
  }
}

function finalizeTurn(turn: TurnState, status: TurnStatus, at: number, error?: string): void {
  turn.status = status
  turn.endedAt = Math.max(at, turn.startedAt)
  if (error) turn.error = error
  turn.activeStepID = undefined
}

/**
 * Apply one normalized server event to a session state. `payload` is the
 * event's `data` object (the inner payload with `sessionID`).
 */
export function handleSessionEvent(
  state: SessionState,
  type: string,
  payload: Record<string, any> | undefined,
  at: number,
): EventEffect {
  const data = payload ?? {}
  switch (type) {
    case "session.execution.started": {
      if (state.turn && state.turn.status === "running") {
        finalizeTurn(state.turn, "interrupted", at)
      }
      state.turn = createTurn(state.sessionID, at)
      state.agents = {}
      return { changed: true, started: true }
    }

    case "session.step.started": {
      const turn = ensureTurn(state, at)
      const id = typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined
      const existing = id ? turn.steps.find((step) => step.id === id) : undefined
      if (existing) {
        existing.started = num(data.started) || at
        existing.model = normalizeModel(data.model) ?? existing.model
        existing.agent = typeof data.agent === "string" ? data.agent : existing.agent
        turn.activeStepID = existing.id
      } else {
        const step: StepState = {
          id: id ?? `step-${turn.steps.length + 1}`,
          index: turn.steps.length + 1,
          started: num(data.started) || at,
          model: normalizeModel(data.model),
          agent: typeof data.agent === "string" ? data.agent : undefined,
          tokens: emptyTokens(),
          cost: 0,
          streamedChars: 0,
          estimatedOutput: 0,
          ended: false,
        }
        turn.steps.push(step)
        turn.activeStepID = step.id
      }
      return { changed: true }
    }

    case "session.step.first-token": {
      const turn = ensureTurn(state, at)
      const step = ensureStep(turn, typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined, at)
      markFirstToken(turn, step, at)
      return { changed: true }
    }

    case "session.step.streamed": {
      const turn = ensureTurn(state, at)
      const step = findStep(turn, typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined)
      if (!step) return { changed: false }
      markFirstToken(turn, step, at)
      return { changed: true }
    }

    case "session.text.delta":
    case "session.reasoning.delta":
    case "session.tool.input.delta": {
      const turn = ensureTurn(state, at)
      const step = ensureStep(turn, typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined, at)
      const delta = typeof data.delta === "string" ? data.delta : ""
      step.streamedChars += delta.length
      step.estimatedOutput = estimateOutputTokens(step.streamedChars)
      markFirstToken(turn, step, at)
      return { changed: true }
    }

    case "session.step.ended": {
      const turn = ensureTurn(state, at)
      const step = ensureStep(turn, typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined, at)
      const tokens = tokensFromApi(data.tokens)
      const cost = num(data.cost)
      step.tokens = tokens
      step.cost = cost
      step.ended = true
      step.completed = at
      step.estimatedOutput = 0
      if (typeof data.finish === "string") step.finish = data.finish
      turn.tokens = addTokens(turn.tokens, tokens)
      turn.cost += cost
      if (turn.activeStepID === step.id) turn.activeStepID = undefined
      return { changed: true }
    }

    case "session.step.failed": {
      const turn = ensureTurn(state, at)
      const step = ensureStep(turn, typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined, at)
      const tokens = tokensFromApi(data.tokens)
      const cost = num(data.cost)
      step.tokens = tokens
      step.cost = cost
      step.ended = true
      step.failed = true
      step.completed = at
      step.estimatedOutput = 0
      turn.tokens = addTokens(turn.tokens, tokens)
      turn.cost += cost
      if (turn.activeStepID === step.id) turn.activeStepID = undefined
      return { changed: true }
    }

    case "session.execution.succeeded": {
      if (!state.turn) return { changed: false }
      if (state.turn.status !== "running") return { changed: false }
      finalizeTurn(state.turn, "succeeded", at)
      return { changed: true, completed: state.turn }
    }

    case "session.execution.failed": {
      if (!state.turn) return { changed: false }
      const message = typeof data.error?.message === "string" ? data.error.message : undefined
      finalizeTurn(state.turn, "failed", at, message)
      return { changed: true, completed: state.turn }
    }

    case "session.execution.interrupted": {
      if (!state.turn) return { changed: false }
      finalizeTurn(state.turn, "interrupted", at)
      return { changed: true, completed: state.turn }
    }

    case "session.usage.updated": {
      state.sessionCost = num(data.cost)
      state.sessionTokens = tokensFromApi(data.tokens)
      return { changed: true }
    }

    default:
      return { changed: false }
  }
}

export function summarizeTurn(turn: TurnState, now: number): TurnSummary {
  const running = turn.status === "running"
  const activeStep = running
    ? turn.steps.find((step) => step.id === turn.activeStepID) ?? turn.steps[turn.steps.length - 1]
    : undefined
  const liveOutput = activeStep && !activeStep.ended ? activeStep.estimatedOutput : 0
  const exactOut = turn.tokens.output + turn.tokens.reasoning
  const outTotal = exactOut + liveOutput

  let decodeMs = 0
  for (const step of turn.steps) {
    if (step.firstToken === undefined) continue
    const end = step.completed ?? (running && !step.ended ? now : undefined)
    if (end === undefined) continue
    decodeMs += Math.max(0, end - step.firstToken)
  }
  const tps = decodeMs > 0 ? outTotal / (decodeMs / 1000) : 0

  const cacheDenom = turn.tokens.input + turn.tokens.cacheRead + turn.tokens.cacheWrite
  const cacheHitRate = cacheDenom > 0 ? turn.tokens.cacheRead / cacheDenom : undefined

  const lastStep = turn.steps[turn.steps.length - 1]
  return {
    status: turn.status,
    running,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    elapsedMs: Math.max(0, (turn.endedAt ?? now) - turn.startedAt),
    steps: turn.steps.length,
    tokens: { ...turn.tokens },
    liveOutput,
    outTotal,
    cost: turn.cost,
    ttftMs: turn.ttftMs,
    tps,
    cacheHitRate,
    model: lastStep?.model,
    agent: lastStep?.agent,
    activeStep,
  }
}

export function agentFromTurn(
  sessionID: string,
  turn: TurnState,
  meta: { title?: string; agent?: string; providerID?: string; modelID?: string } = {},
  now = Date.now(),
): AgentState {
  const summary = summarizeTurn(turn, now)
  const lastStep = turn.steps[turn.steps.length - 1]
  return {
    sessionID,
    title: meta.title,
    agent: summary.agent ?? meta.agent,
    providerID: summary.model?.providerID ?? meta.providerID,
    modelID: summary.model?.id ?? meta.modelID,
    status: summary.status,
    tokens: summary.tokens,
    outTotal: summary.outTotal,
    cost: summary.cost,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    steps: summary.steps,
  }
}

export function snapshotTurn(state: SessionState): SavedTurn | null {
  if (!state.turn) return null
  return { turn: state.turn, agents: Object.values(state.agents) }
}

export function restoreTurn(state: SessionState, saved: SavedTurn | null | undefined): void {
  if (!saved || !saved.turn) return
  if (state.turn) return
  state.turn = saved.turn
  state.agents = {}
  for (const agent of saved.agents ?? []) state.agents[agent.sessionID] = agent
}
