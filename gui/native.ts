/**
 * Native footer metadata (model, variant, duration, tok/s) derived from the
 * session message history. Mirrors OpenCode Desktop's own reply footer so the
 * plugin can keep it visible under every reply.
 */

export interface NativeMessageTime {
  created?: number
  completed?: number
  firstToken?: number
  streamed?: number
}

export interface NativeMessageModel {
  id?: string
  providerID?: string
  variant?: string
}

export interface NativeMessageTokens {
  output?: number
  reasoning?: number
}

export interface NativeMessagePart {
  type?: string
  text?: string
}

export interface NativeMessage {
  id: string
  type?: string
  time?: NativeMessageTime
  model?: NativeMessageModel
  tokens?: NativeMessageTokens
  content?: NativeMessagePart[]
}

export interface NativeTurnMeta {
  variant?: string
  durationSeconds?: number
  tps?: number
}

const MAX_DECODE_TOKENS_PER_SECOND = 3_000

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function hiddenReasoning(message: NativeMessage, reasoning: number): boolean {
  if (reasoning <= 0) return false
  const visible = (message.content ?? [])
    .filter((part) => part?.type === "reasoning" && typeof part.text === "string")
    .reduce((sum, part) => sum + (part.text?.length ?? 0), 0)
  return visible < reasoning
}

function turnTokensPerSecond(messages: NativeMessage[], from: number, to: number): number | undefined {
  let output = 0
  let total = 0
  for (let i = from; i < to; i++) {
    const message = messages[i]
    if (message?.type !== "assistant") continue
    const streamed = message.time?.streamed
    if (streamed === undefined) return undefined
    const created = message.time?.created ?? streamed
    const tokens = numberOrZero(message.tokens?.output) + numberOrZero(message.tokens?.reasoning)
    const request = Math.max(0, streamed - created)
    const first = message.time?.firstToken
    const decode = first !== undefined ? Math.max(0, streamed - first) : undefined
    const duration =
      decode !== undefined &&
      tokens <= (decode / 1000) * MAX_DECODE_TOKENS_PER_SECOND &&
      !hiddenReasoning(message, numberOrZero(message.tokens?.reasoning))
        ? decode
        : request
    total += duration
    output += tokens
  }
  if (output <= 0 || total <= 0) return undefined
  return output / (total / 1000)
}

/**
 * Returns the native footer facts for the turn whose first assistant message is
 * `targetId`. `messages` must be in chronological (ascending) order.
 */
export function nativeTurnMeta(messages: NativeMessage[], targetId: string): NativeTurnMeta | undefined {
  const index = messages.findIndex((message) => message?.id === targetId)
  if (index < 0 || messages[index]?.type !== "assistant") return undefined

  let prompt = -1
  for (let i = index - 1; i >= 0; i--) {
    if (messages[i]?.type === "user") {
      prompt = i
      break
    }
  }
  let end = messages.length
  for (let i = index + 1; i < messages.length; i++) {
    if (messages[i]?.type === "user") {
      end = i
      break
    }
  }
  const from = prompt + 1

  let lastAssistant: NativeMessage | undefined
  for (let i = end - 1; i >= from; i--) {
    if (messages[i]?.type === "assistant") {
      lastAssistant = messages[i]
      break
    }
  }
  const model = lastAssistant?.model ?? messages[index]?.model
  const variant = model?.variant

  let firstStepCreated: number | undefined
  for (let i = from; i < end; i++) {
    const created = messages[i]?.time?.created
    if (messages[i]?.type === "assistant" && typeof created === "number" && created > 0) {
      firstStepCreated = created
      break
    }
  }
  const started = messages[prompt]?.time?.created ?? firstStepCreated
  const done = lastAssistant?.time?.completed
  const durationSeconds =
    typeof done === "number" && typeof started === "number"
      ? Math.round(Math.max(0, done - started) / 1000)
      : undefined

  return {
    variant,
    durationSeconds,
    tps: turnTokensPerSecond(messages, from, end),
  }
}

export function capitalizeVariant(variant: string | undefined): string | undefined {
  if (!variant || variant === "default") return undefined
  return variant.charAt(0).toUpperCase() + variant.slice(1)
}
