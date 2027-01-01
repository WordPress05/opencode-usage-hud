import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import {
  agentFromTurn,
  createSessionState,
  handleSessionEvent,
  restoreTurn,
  snapshotTurn,
  summarizeTurn,
  tokensFromApi,
  totalTokens,
  type AgentState,
  type ModelRef,
  type SavedTurn,
  type SessionState,
  type StepState,
  type TurnState,
  type TurnSummary,
} from "./usage.ts"
import { formatDurationMs, formatElapsed, formatPercent, formatTokens, formatTps } from "./format.ts"
import { capitalizeVariant, nativeTurnMeta, type NativeMessage } from "./native.ts"
import { costText } from "./pricing.ts"

const LABEL_TEXT = Object.freeze({ size: 12, color: "text-weak" as const })
const VALUE_TEXT = Object.freeze({ size: 12, color: "text-base" as const, mono: true, tabular: true })
const SECTION_TITLE = Object.freeze({ size: 12, color: "text-strong" as const, weight: "semibold" as const })
const HINT_TEXT = Object.freeze({ size: 11, color: "text-weaker" as const })

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Models = ctx.GetService("Models")
  const Layout = ctx.GetService("Layout")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")
  const Store = ctx.GetService("Store")

  const options = ctx.options as Record<string, unknown>
  const enableToast = options.toast !== false
  const enableTurnPill = options.turnPill === true
  const enableTotalPill = options.pill !== false

  const changed = ctx.CreateSignal()
  const lastTurn = Store.SessionValue<SavedTurn | null>("lastTurn", null)

  const states = new Map<string, SessionState>()
  const servers = new Map<string, string | undefined>()
  const parents = new Map<string, string | undefined>()
  const meta = new Map<string, { title?: string; agent?: string; providerID?: string; modelID?: string }>()
  const tickers = new Map<string, TaskHandle>()
  const deltaTimers = new Map<string, TaskHandle>()
  const lastDeltaFire = new Map<string, number>()
  const totalsInFlight = new Set<string>()

  interface MessagePage {
    data?: NativeMessage[]
    cursor?: { next?: string }
  }
  interface HistoryState {
    messages: NativeMessage[]
    loadedAll: boolean
    loading: boolean
    version: number
  }
  const histories = new Map<string, HistoryState>()
  let modelsVersion = 0

  let pill: Contribution | undefined
  let totalPill: Contribution | undefined

  // --- helpers -------------------------------------------------------------

  function t(key: string, args?: Record<string, any>): string {
    return I18n.T(key, args)
  }

  function costLabels(): { free: string; unknown: string } {
    return { free: t("cost.free"), unknown: t("cost.unknown") }
  }

  function sessionInfo(sessionID: string): Session | null | undefined {
    try {
      return Sessions.Get(sessionID, servers.get(sessionID))
    } catch {
      return undefined
    }
  }

  function getState(sessionID: string): SessionState {
    let state = states.get(sessionID)
    if (!state) {
      state = createSessionState(sessionID)
      restoreTurn(state, lastTurn.Get(sessionID))
      states.set(sessionID, state)
    }
    return state
  }

  function resolveRoot(sessionID: string): string {
    let current = sessionID
    for (let depth = 0; depth < 8; depth++) {
      if (parents.has(current)) {
        const parent = parents.get(current)
        if (!parent) return current
        current = parent
        continue
      }
      const info = sessionInfo(current)
      if (!info?.parentId) return current
      current = info.parentId
    }
    return current
  }

  function modelPaid(providerID?: string, modelID?: string): boolean | undefined {
    if (!providerID || !modelID) return undefined
    try {
      return Models.Get(providerID, modelID)?.paid
    } catch {
      return undefined
    }
  }

  function modelDisplayName(providerID?: string, modelID?: string): string {
    if (!modelID) return ""
    if (providerID) {
      try {
        const name = Models.Get(providerID, modelID)?.modelName
        if (name) return name
      } catch {
        // Fall through to the model id when the catalog has no display name.
      }
    }
    return modelID
  }

  function nativeDuration(seconds: number): string {
    if (seconds < 60) return t("meta.duration.seconds", { count: seconds })
    return t("meta.duration.minutesSeconds", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
  }

  function mergeHistoryPage(state: HistoryState, page: NativeMessage[]): void {
    if (!page.length) return
    const known = new Set(state.messages.map((message) => message?.id))
    const fresh = page
      .slice()
      .reverse()
      .filter((message) => message && !known.has(message.id))
    if (!fresh.length) return
    state.messages = [...fresh, ...state.messages]
  }

  /**
   * Loads the session's message history in pages until `targetId` is found (or
   * history ends), so each reply footer can mirror the native model/duration/tps
   * line. The plugin API's footer slot only carries aggregate token counts.
   */
  function ensureHistory(sessionID: string, targetId: string): void {
    if (!sessionID || !targetId) return
    let state = histories.get(sessionID)
    if (!state) {
      state = { messages: [], loadedAll: false, loading: false, version: 0 }
      histories.set(sessionID, state)
    }
    if (state.messages.some((message) => message?.id === targetId) || state.loadedAll || state.loading) return
    state.loading = true
    const current = state
    task.spawn(async () => {
      try {
        let path = `/api/session/${Server.EncodeUri(sessionID)}/message?limit=200&order=desc`
        while (true) {
          const res = await Server.RequestAsync<MessagePage>("GET", path)
          const body = res?.ok ? res.json : undefined
          const page = Array.isArray(body?.data) ? body.data : Array.isArray(body as any) ? (body as any) : []
          mergeHistoryPage(current, page)
          current.version++
          changed.Fire()
          if (current.messages.some((message) => message?.id === targetId)) break
          const next = body?.cursor?.next
          if (!next) {
            current.loadedAll = true
            break
          }
          path = `/api/session/${Server.EncodeUri(sessionID)}/message?limit=200&cursor=${encodeURIComponent(next)}`
        }
      } catch {
        // Leave history incomplete; the next render retries.
      } finally {
        current.loading = false
        changed.Fire()
      }
    })
  }

  function resetHistory(sessionID: string): void {
    if (histories.delete(sessionID)) changed.Fire()
  }

  function paidForSummary(summary: TurnSummary): boolean | undefined {
    return modelPaid(summary.model?.providerID, summary.model?.id)
  }

  function notify(): void {
    changed.Fire()
    pill?.Refresh()
    totalPill?.Refresh()
  }

  function notifyThrottled(sessionID: string): void {
    const now = Date.now()
    const last = lastDeltaFire.get(sessionID) ?? 0
    if (now - last >= 150) {
      lastDeltaFire.set(sessionID, now)
      notify()
      return
    }
    if (deltaTimers.has(sessionID)) return
    const handle = task.delay(0.15, () => {
      deltaTimers.delete(sessionID)
      lastDeltaFire.set(sessionID, Date.now())
      notify()
    })
    deltaTimers.set(sessionID, handle)
  }

  function ensureTicker(sessionID: string): void {
    if (tickers.has(sessionID)) return
    const handle = task.delay(1, () => {
      tickers.delete(sessionID)
      const state = states.get(sessionID)
      if (!state?.turn || state.turn.status !== "running") return
      notify()
      ensureTicker(sessionID)
    })
    tickers.set(sessionID, handle)
  }

  function stopTicker(sessionID: string): void {
    tickers.get(sessionID)?.cancel()
    tickers.delete(sessionID)
  }

  function persist(sessionID: string): void {
    const snapshot = snapshotTurn(getState(sessionID))
    if (!snapshot) return
    // Store values must be plain data; drop undefined object properties.
    lastTurn.Set(sessionID, JSON.parse(JSON.stringify(snapshot)) as SavedTurn)
  }

  /**
   * Cumulative session tokens are not part of `Sessions.Get`. The server
   * exposes them on the session resource, so fetch once for sessions that
   * predate this plugin instance or were switched to after startup.
   */
  function ensureSessionTotals(sessionID: string): void {
    if (!sessionID || totalsInFlight.has(sessionID)) return
    const state = getState(sessionID)
    if (state.sessionTokens) return
    totalsInFlight.add(sessionID)
    task.spawn(async () => {
      try {
        const res = await Server.RequestAsync<any>("GET", `/api/session/${Server.EncodeUri(sessionID)}`)
        const body = res?.ok ? (res.json?.data ?? res.json) : undefined
        if (body && typeof body === "object") {
          const tokens = tokensFromApi(body.tokens)
          if (totalTokens(tokens) > 0 || typeof body.cost === "number") {
            state.sessionTokens = tokens
            if (typeof body.cost === "number") state.sessionCost = body.cost
            notify()
          }
        }
      } catch {
        // Offline or unsupported server: leave the total hidden until usage.updated arrives.
      } finally {
        totalsInFlight.delete(sessionID)
      }
    })
  }



  function statusLabel(status: TurnState["status"]): string {
    return t(`status.${status}`)
  }

  function statusVariant(status: TurnState["status"]): "accent" | "success" | "danger" | "warning" {
    if (status === "succeeded") return "success"
    if (status === "failed") return "danger"
    if (status === "interrupted") return "warning"
    return "accent"
  }

  function syncAgent(rootID: string, childID: string, childState: SessionState): void {
    const turn = childState.turn
    if (!turn) return
    const rootState = getState(rootID)
    const info = sessionInfo(childID)
    const extra = meta.get(childID)
    const agent = agentFromTurn(
      childID,
      turn,
      {
        title: extra?.title ?? info?.title,
        agent: extra?.agent ?? info?.agent,
        providerID: extra?.providerID ?? info?.providerId,
        modelID: extra?.modelID ?? info?.modelId,
      },
      Date.now(),
    )
    rootState.agents[childID] = agent
  }

  function modelName(model?: ModelRef, fallback?: { providerID?: string; modelID?: string }): string {
    const providerID = model?.providerID ?? fallback?.providerID
    const modelID = model?.id ?? fallback?.modelID
    if (!modelID) return t("model.unknown")
    if (model?.variant) return `${modelID} · ${model.variant}`
    return providerID ? `${providerID}/${modelID}` : modelID
  }

  // --- text builders -------------------------------------------------------

  function pillRunning(summary: TurnSummary): string {
    return [
      `${t("pill.running")} ${formatElapsed(summary.elapsedMs)}`,
      `out ~${formatTokens(summary.outTotal)}`,
      `${formatTps(summary.tps)} ${t("unit.tps")}`,
    ].join(" · ")
  }

  function pillIdle(summary: TurnSummary, paid: boolean | undefined): string {
    return [
      `${t("pill.last")} ${formatElapsed(summary.elapsedMs)}`,
      `in ${formatTokens(summary.tokens.input)}`,
      `out ${formatTokens(summary.outTotal)}`,
      costText(summary.cost, paid, costLabels()),
    ].join(" · ")
  }

  function completionLine(summary: TurnSummary, paid: boolean | undefined): string {
    return [
      `in ${formatTokens(summary.tokens.input)}`,
      `out ${formatTokens(summary.outTotal)}`,
      `cache ${formatTokens(summary.tokens.cacheRead)}`,
      costText(summary.cost, paid, costLabels()),
      `${formatTps(summary.tps)} ${t("unit.tps")}`,
      formatElapsed(summary.elapsedMs),
    ].join(" · ")
  }

  function showCompletionToast(turn: TurnState): void {
    if (!enableToast) return
    const summary = summarizeTurn(turn, turn.endedAt ?? Date.now())
    const paid = paidForSummary(summary)
    const title =
      turn.status === "failed"
        ? t("toast.failed")
        : turn.status === "interrupted"
          ? t("toast.interrupted")
          : t("toast.title")
    Toast.Show({
      title,
      description: completionLine(summary, paid),
      variant: turn.status === "succeeded" ? "success" : turn.status === "failed" ? "error" : "default",
      duration: 5,
    })
  }

  // --- UI builders ---------------------------------------------------------

  function metricRow(label: string, value: string): UiNode {
    return ui.row(
      { w: "full", justify: "between", align: "center", gap: 12 },
      [ui.text(label, LABEL_TEXT), ui.text(value, VALUE_TEXT)],
    )
  }

  function card(title: string | undefined, badge: string | undefined, children: UiNode[]): UiNode {
    const header = ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
      ...(title ? [ui.text(title, SECTION_TITLE)] : []),
      ...(badge ? [ui.badge({ text: badge, variant: "neutral" })] : []),
    ])
    return ui.frame(
      {
        w: "full",
        direction: "col",
        gap: 8,
        pad: 12,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 8,
      },
      [header, ...children],
    )
  }

  function stepStatus(step: StepState): string {
    if (step.failed) return t("status.failed")
    if (!step.ended) return t("status.running")
    return t("status.succeeded")
  }

  function stepDetail(step: StepState, now: number): string {
    const tokens = step.tokens
    const outExact = tokens.output + tokens.reasoning
    const outText = step.ended
      ? `${formatTokens(outExact)}${tokens.reasoning > 0 ? ` (r ${formatTokens(tokens.reasoning)})` : ""}`
      : `~${formatTokens(step.estimatedOutput)}`
    const parts = [
      `in ${formatTokens(tokens.input)}`,
      `out ${outText}`,
      `cache ${formatTokens(tokens.cacheRead)}`,
    ]
    if (step.ended) {
      const paid = modelPaid(step.model?.providerID, step.model?.id)
      parts.push(costText(step.cost, paid, costLabels()))
    }
    if (step.firstToken !== undefined) {
      parts.push(`TTFT ${formatDurationMs(Math.max(0, step.firstToken - step.started))}`)
    }
    const end = step.completed ?? (!step.ended ? now : undefined)
    if (step.firstToken !== undefined && end !== undefined) {
      parts.push(formatElapsed(Math.max(0, end - step.firstToken)))
    }
    return parts.join(" · ")
  }

  function buildPopover(sessionID: string): UiNode | null {
    const state = getState(sessionID)
    const turn = state.turn
    if (!turn) return null
    const now = Date.now()
    const summary = summarizeTurn(turn, now)
    const paid = paidForSummary(summary)
    const title = summary.running ? t("panel.turnRunning") : t("panel.turnDone")
    return ui.col({ w: "full", gap: 8 }, [
      ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
        ui.text(title, { size: 13, weight: "semibold", color: "text-strong" }),
        ui.badge({ text: statusLabel(summary.status), variant: statusVariant(summary.status) }),
      ]),
      ui.text(modelName(summary.model), HINT_TEXT),
      ui.divider(),
      metricRow(t("label.elapsed"), formatElapsed(summary.elapsedMs)),
      metricRow(t("label.in"), formatTokens(summary.tokens.input)),
      metricRow(
        t("label.outTotal"),
        `${summary.running && summary.liveOutput > 0 ? "~" : ""}${formatTokens(summary.outTotal)}`,
      ),
      metricRow(t("label.cacheRead"), formatTokens(summary.tokens.cacheRead)),
      metricRow(t("label.cacheHit"), formatPercent(summary.cacheHitRate)),
      metricRow(t("label.ttft"), formatDurationMs(summary.ttftMs)),
      metricRow(t("label.tps"), `${formatTps(summary.tps)} ${t("unit.tps")}`),
      metricRow(t("label.cost"), costText(summary.cost, paid, costLabels())),
      metricRow(t("label.steps"), String(summary.steps)),
      ...(totalTokens(state.sessionTokens) > 0
        ? [
            ui.divider(),
            metricRow(t("label.sessionTotal"), formatTokens(totalTokens(state.sessionTokens))),
          ]
        : []),
      ui.divider(),
      ui.button({
        text: t("panel.open"),
        size: "small",
        variant: "outline",
        onPress: () => Layout.OpenPanel("main"),
      }),
    ])
  }

  function buildPanel(sessionID: string): UiNode {
    const state = getState(sessionID)
    const info = sessionInfo(sessionID)
    const turn = state.turn
    const now = Date.now()

    if (!turn) {
      return ui.col({ w: "full", pad: 16, gap: 8 }, [
        ui.text(t("panel.noTurn"), { size: 13, weight: "semibold", color: "text-strong" }),
        ui.text(t("panel.noTurnHint"), HINT_TEXT),
      ])
    }

    const summary = summarizeTurn(turn, now)
    const paid = paidForSummary(summary)
    const title = summary.running ? t("panel.turnRunning") : t("panel.turnDone")

    const header = ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
      ui.row({ gap: 8, align: "center" }, [
        ui.text(title, { size: 14, weight: "semibold", color: "text-strong" }),
        ui.badge({ text: statusLabel(summary.status), variant: statusVariant(summary.status) }),
      ]),
      ui.text(modelName(summary.model), HINT_TEXT),
    ])

    const metricsCard = ui.frame(
      {
        w: "full",
        direction: "col",
        gap: 8,
        pad: 12,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 8,
      },
      [
        ui.text(t("panel.overview"), SECTION_TITLE),
        ...(summary.running ? [ui.text(t("panel.liveEstimate"), HINT_TEXT)] : []),
        metricRow(t("label.elapsed"), formatElapsed(summary.elapsedMs)),
        metricRow(t("label.in"), formatTokens(summary.tokens.input)),
        metricRow(
          t("label.outTotal"),
          `${summary.running && summary.liveOutput > 0 ? "~" : ""}${formatTokens(summary.outTotal)}`,
        ),
        metricRow(t("label.output"), formatTokens(summary.tokens.output)),
        metricRow(t("label.reasoning"), formatTokens(summary.tokens.reasoning)),
        metricRow(t("label.cacheRead"), formatTokens(summary.tokens.cacheRead)),
        metricRow(t("label.cacheWrite"), formatTokens(summary.tokens.cacheWrite)),
        metricRow(t("label.cacheHit"), formatPercent(summary.cacheHitRate)),
        metricRow(t("label.ttft"), formatDurationMs(summary.ttftMs)),
        metricRow(t("label.tps"), `${formatTps(summary.tps)} ${t("unit.tps")}`),
        metricRow(t("label.cost"), costText(summary.cost, paid, costLabels())),
        metricRow(t("label.agent"), summary.agent ?? "—"),
      ],
    )

    const stepNodes: UiNode[] = []
    for (const step of turn.steps) {
      stepNodes.push(
        ui.col({ w: "full", gap: 2, py: 4 }, [
          ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
            ui.text(t("step.label", { index: step.index }), {
              size: 12,
              color: "text-base",
              weight: "medium",
            }),
            ui.badge({ text: stepStatus(step), variant: step.failed ? "danger" : step.ended ? "success" : "accent" }),
          ]),
          ui.text(
            [modelName(step.model), step.agent].filter((part) => part && part.length > 0).join(" · ") || "—",
            HINT_TEXT,
          ),
          ui.text(stepDetail(step, now), { size: 11, color: "text-weak", tabular: true, wrap: true }),
        ]),
      )
    }
    const stepsCard = card(t("panel.steps"), String(summary.steps), stepNodes.length > 0 ? stepNodes : [ui.text(t("panel.noSteps"), HINT_TEXT)])

    const agents = Object.values(state.agents).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
    const agentNodes: UiNode[] = agents.map((agent: AgentState) => {
      const agentPaid = modelPaid(agent.providerID, agent.modelID)
      return ui.col({ w: "full", gap: 2, py: 4 }, [
        ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
          ui.text(agent.title || agent.sessionID.slice(-8), { size: 12, color: "text-base", weight: "medium", truncate: true }),
          ui.badge({ text: statusLabel(agent.status), variant: statusVariant(agent.status) }),
        ]),
        ui.text(
          [
            [agent.providerID, agent.modelID].filter(Boolean).join("/") || undefined,
            agent.agent,
            `${formatElapsed((agent.endedAt ?? now) - (agent.startedAt ?? now))}`,
          ]
            .filter((part) => part && part.length > 0)
            .join(" · ") || "—",
          HINT_TEXT,
        ),
        ui.text(
          [
            `in ${formatTokens(agent.tokens.input)}`,
            `out ${formatTokens(agent.outTotal)}`,
            `cache ${formatTokens(agent.tokens.cacheRead)}`,
            costText(agent.cost, agentPaid, costLabels()),
            `${agent.steps} ${t("label.steps")}`,
          ].join(" · "),
          { size: 11, color: "text-weak", tabular: true, wrap: true },
        ),
      ])
    })
    const agentsCard = card(t("panel.agents"), String(agents.length), [
      ui.text(t("panel.agentsNote"), HINT_TEXT),
      ...(agentNodes.length > 0 ? agentNodes : [ui.text(t("panel.noAgents"), HINT_TEXT)]),
    ])

    const sessionRows: UiNode[] = []
    if (info?.modelId || info?.providerId) {
      sessionRows.push(metricRow(t("label.model"), [info.providerId, info.modelId].filter(Boolean).join("/") || "—"))
    }
    if (state.sessionTokens && totalTokens(state.sessionTokens) > 0) {
      const st = state.sessionTokens
      sessionRows.push(metricRow(t("label.sessionTotal"), formatTokens(totalTokens(st))))
      sessionRows.push(metricRow(t("label.in"), formatTokens(st.input)))
      sessionRows.push(metricRow(t("label.outTotal"), formatTokens(st.output + st.reasoning)))
      sessionRows.push(metricRow(t("label.reasoning"), formatTokens(st.reasoning)))
      sessionRows.push(metricRow(t("label.cacheRead"), formatTokens(st.cacheRead)))
      sessionRows.push(metricRow(t("label.cacheWrite"), formatTokens(st.cacheWrite)))
      sessionRows.push(ui.text(t("panel.sessionNote"), HINT_TEXT))
    }
    const sessionCost = state.sessionCost ?? info?.cost
    if (sessionCost !== undefined) {
      const sessionPaid = modelPaid(info?.providerId, info?.modelId)
      sessionRows.push(metricRow(t("label.sessionCost"), costText(sessionCost, sessionPaid, costLabels())))
    }
    if (info?.usage) {
      const usage = info.usage
      sessionRows.push(
        metricRow(
          t("label.context"),
          `in ${formatTokens(usage.input)} · cache ${formatTokens(usage.cacheRead)} · out ${formatTokens(usage.output + usage.reasoning)}`,
        ),
      )
    }
    if (sessionRows.length === 0) sessionRows.push(ui.text("—", HINT_TEXT))
    const sessionCard = card(undefined, undefined, sessionRows)

    return ui.col({ w: "full", h: "full", pad: 16, gap: 12, scrollY: true }, [
      header,
      metricsCard,
      stepsCard,
      agentsCard,
      sessionCard,
    ])
  }

  // --- contributions -------------------------------------------------------

  if (enableTurnPill) {
    pill = ctx.AddComposerPill({
      id: "live",
      order: 50,
      show: (props) => {
        const state = getState(props.sessionId)
        const turn = state.turn
        if (!turn) return undefined
        const summary = summarizeTurn(turn, Date.now())
        const paid = paidForSummary(summary)
        const label = summary.running ? pillRunning(summary) : pillIdle(summary, paid)
        return {
          label,
          icon: "status",
          tone: summary.running ? "accent" : undefined,
          title: label,
        }
      },
      renderMenu: (view, props) =>
        view.Memo(`usage-popover`, `${changed.Version()}:${I18n.Locale().id}`, () => buildPopover(props.sessionId)),
    })
  }

  if (enableTotalPill) {
    totalPill = ctx.AddComposerPill({
      id: "total",
      order: 51,
      show: (props) => {
        const total = totalTokens(getState(props.sessionId).sessionTokens)
        if (total <= 0) return undefined
        const label = `${t("label.sessionTotal")} ${formatTokens(total)}`
        return { label, icon: "status", title: label }
      },
      renderMenu: (view, props) =>
        view.Memo(`usage-popover-total`, `${changed.Version()}:${I18n.Locale().id}`, () => buildPopover(props.sessionId)),
    })
  }

  ctx.AddSlot({
    id: "turn-footer",
    at: "session.message.footer",
    order: 50,
    render: (view, props) => {
      const state = getState(props.sessionId)
      const turn = state.turn
      const matchingStep = turn?.steps.find((step) => step.id === props.messageId)

      ensureHistory(props.sessionId, props.messageId)
      const history = histories.get(props.sessionId)
      const native = history ? nativeTurnMeta(history.messages, props.messageId) : undefined
      const variant = native?.variant ?? matchingStep?.model?.variant
      const metaParts: string[] = []
      const name = modelDisplayName(props.provider, props.model)
      if (name) {
        const variantLabel = capitalizeVariant(variant)
        metaParts.push(variantLabel ? `${name} ${variantLabel}` : name)
      }
      if (native?.durationSeconds !== undefined) metaParts.push(nativeDuration(native.durationSeconds))
      if (native?.tps !== undefined && native.tps > 0) metaParts.push(`${native.tps.toFixed(1)} tok/s`)
      const metaLine = metaParts.join(" · ")
      if (!metaLine) return null

      return view.Memo(
        `turn-footer`,
        `${changed.Version()}:${props.messageId}:${props.model}:${props.provider}:${history?.version ?? 0}:${modelsVersion}:${I18n.Locale().id}`,
        () => ui.text(metaLine, { size: 11, color: "text-weaker", tabular: true }),
      )
    },
  })

  ctx.AddPanel({
    id: "main",
    title: t("panel.title"),
    description: t("panel.description"),
    icon: "status",
    order: 60,
    width: 420,
    mobile: { title: t("panel.title"), order: 60, kind: "menu", icon: "status" },
    render: (view, props) => {
      const info = sessionInfo(props.sessionId)
      const locale = I18n.Locale().id
      const version = `${changed.Version()}:${info?.version ?? 0}:${info?.messagesVersion ?? 0}:${locale}`
      return view.Memo("usage-panel", version, () => buildPanel(props.sessionId))
    },
  })

  ctx.AddCommand({
    id: "open",
    title: t("cmd.open"),
    description: t("cmd.description"),
    group: "View",
    section: "session",
    slash: { name: "usage" },
    requiresSession: true,
    run: () => {
      Layout.OpenPanel("main")
    },
  })

  // --- event wiring --------------------------------------------------------

  function payloadOf(event: ServerEvent): Record<string, any> | undefined {
    const raw = event.data as any
    if (raw && typeof raw === "object" && typeof raw.type === "string" && raw.data && typeof raw.data === "object") {
      return raw.data
    }
    return raw && typeof raw === "object" ? raw : undefined
  }

  function eventAt(event: ServerEvent, payload: Record<string, any> | undefined): number {
    const raw = event.data as any
    const candidates = [(event as any).created, raw?.created, payload?.time, payload?.created]
    for (const value of candidates) {
      if (typeof value === "number" && value > 1_000_000_000_000) return value
    }
    return Date.now()
  }

  // The GUI host refuses cross-server event subscriptions for remote plugins
  // (web client talking to a remote server): "Remote plugin cannot subscribe to
  // events from another server". Try the wide subscription first — desktop and
  // multi-server clients allow it — and degrade to the plugin's own server when
  // the host refuses, so the plugin still loads in remote topologies. Sessions
  // living on other servers then simply stay untracked. See issue #1.
  const onSessionEvent = (event: ServerEvent) => {
    const type = event.type
    if (!type || !type.startsWith("session.")) return
    const payload = payloadOf(event)
    const sessionID = typeof payload?.sessionID === "string" ? payload.sessionID : undefined
    if (!sessionID) return
    servers.set(sessionID, event.serverId ?? event.server)

    if (type === "session.created") {
      parents.set(sessionID, typeof payload?.parentID === "string" ? payload.parentID : undefined)
      meta.set(sessionID, {
        title: typeof payload?.title === "string" ? payload.title : undefined,
        agent: typeof payload?.agent === "string" ? payload.agent : undefined,
        providerID: typeof payload?.model?.providerID === "string" ? payload.model.providerID : undefined,
        modelID: typeof payload?.model?.id === "string" ? payload.model.id : undefined,
      })
      return
    }

    const at = eventAt(event, payload)
    const rootID = resolveRoot(sessionID)
    const isChild = rootID !== sessionID
    const state = getState(sessionID)
    const effect = handleSessionEvent(state, type, payload, at)
    if (!effect.changed) return

    if (isChild) {
      syncAgent(rootID, sessionID, state)
      notifyThrottled(rootID)
      return
    }

    if (effect.started) {
      resetHistory(sessionID)
      ensureTicker(sessionID)
    }

    if (effect.completed) {
      resetHistory(sessionID)
      stopTicker(sessionID)
      persist(sessionID)
      const info = sessionInfo(sessionID)
      const knownRoot = info ? !info.parentId : false
      if (knownRoot) showCompletionToast(effect.completed)
    }

    if (
      type === "session.text.delta" ||
      type === "session.reasoning.delta" ||
      type === "session.tool.input.delta" ||
      type === "session.step.streamed"
    ) {
      notifyThrottled(sessionID)
    } else {
      notify()
    }
  }

  try {
    Server.OnEvent("session.", { allServers: true }).Connect(onSessionEvent)
  } catch {
    console.warn("usage-hud: cross-server event subscription refused (remote plugin); tracking the own server only")
    Server.OnEvent("session.").Connect(onSessionEvent)
  }

  Models.Changed.Connect(() => {
    modelsVersion++
    changed.Fire()
  })
  Sessions.Changed.Connect(() => {
    const routed = Sessions.Routed()
    if (routed) ensureSessionTotals(routed.id)
    changed.Fire()
  })
  Sessions.RoutedChanged.Connect((session) => {
    if (session) ensureSessionTotals(session.id)
    changed.Fire()
  })
  I18n.Changed.Connect(() => changed.Fire())

  const initiallyRouted = Sessions.Routed()
  if (initiallyRouted) ensureSessionTotals(initiallyRouted.id)

  ctx.Disposing.Connect(() => {
    for (const handle of tickers.values()) handle.cancel()
    tickers.clear()
    for (const handle of deltaTimers.values()) handle.cancel()
    deltaTimers.clear()
  })
})
