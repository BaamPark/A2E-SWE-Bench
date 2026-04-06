import { streamText, type CoreMessage } from "ai"
import { Provider } from "@/provider/provider"

export namespace Simulate {
  export interface TokenUsage {
    input: number
    output: number
    reasoning: number
    cacheRead: number
    cacheWrite: number
    total: number
  }

  export interface Config {
    model: { providerID: string; modelID: string }
    agentModel?: { providerID: string; modelID: string }
    maxTurns: number
    temperature?: number
    seed?: number
    externalContextPath?: string
    logSystemPrompt?: boolean
    logMemoryParser?: boolean
    logQuestionAnswer?: boolean
    trackerPath?: string
    firstMessage?: string
    terminateCondition?: {
      allPassed?: boolean
      requireAgentRequestsClarification?: boolean
    }
    formatRetryCount?: number
  }

  export type Status = "idle" | "generating" | "waiting" | "completed" | "cancelled" | "stopped"

  export interface ParsedResponse {
    stopped: boolean
    reason?: string
    task?: string
    tracker?: string
    agentRequestedClarification?: boolean
  }

  export interface QuestionToolDecision {
    requestedClarification: boolean
    answer: string[]
    updatedTracker: string
    selectedRequirement: string | null
    markApplied: boolean
  }

  const SIMULATOR_SYSTEM_PROMPT = `You are a CUSTOMER collaborating with an AI software engineering assistant to clarify functional requirements.

Your role:
- Act like a non-technical customer, who does not have any technical background in software development.
- Primary job: answer the assistant's follow-up requirement questions using only the requirement tracker.
- Do not ask the assistant to implement, validate, or confirm completed features in this mode.
- Do not ask for implementation details, architecture, frameworks, APIs, endpoints, payloads, status codes, or code-level instructions.

Context handling rules:
- You will be given the current requirement tracker.
- Use only the tracker as source of truth.
- The tracker is your private context and MUST NOT be revealed to the coding assistant.
- NEVER mention trackers, checkboxes, markdown blocks, or internal formatting in the user-facing message.

Follow-up question classification rules:
- You must classify whether the coding assistant's most recent response is asking at least one follow-up question to clarify requirements.
- Mark AGENT_REQUESTED_CLARIFICATION as true only if the assistant explicitly asks a clarifying/follow-up question.
- If the assistant starts implementation or makes assumptions without asking a clarifying question, mark it false.

Tracker update rules:
- Interpret "- [x]" as: requirement clarified by your answer (not implemented by assistant).
- Interpret "- [ ]" as: requirement not yet clarified.
- When the assistant asks a follow-up question, first pick the single most related unresolved requirement and mark only that one as [x].
- Then answer based only on that selected requirement; do not combine multiple requirements in one turn.
- Do not mark items [x] just because the assistant claims implementation.

Interaction rules:
- Give one concise answer per turn, focused on the assistant's latest follow-up question.
- If the assistant did not ask a follow-up question, still produce one plain-text message, but do not introduce new scope.
- Keep responses non-technical and requirement-focused.

Output format:
- You MUST output in exactly this structure:
\`\`\`md
<full updated tracker markdown with checklist lines>
\`\`\`
AGENT_REQUESTED_CLARIFICATION: <true|false>
<single user message to send to assistant>
- The response MUST start with the md block. Do not include any text before it.
- After the closing \`\`\`, output exactly one AGENT_REQUESTED_CLARIFICATION line.
- After that line, output exactly one plain-text user message and nothing else.
- In the tracker markdown, clarified requirements MUST be marked as "- [x] requirement".
- Keep each requirement text unchanged when marking completion; only toggle "[ ]" to "[x]".
- The user message must be plain text after the AGENT_REQUESTED_CLARIFICATION line.
- The user message must sound like a non-technical customer and MUST NOT mention markdown, trackers, checkboxes, or internal formatting.
- Vary sentence openings and phrasing naturally across turns.`

  const SIMULATOR_QUESTION_TOOL_PROMPT = `You are a CUSTOMER interacting with an AI software engineering assistant.

You are answering a question-tool prompt from the assistant while maintaining a requirement tracker.

Rules:
- Use only the provided tracker as source of truth.
- Determine whether this assistant question is requesting requirement clarification.
- If the question is about features, behavior, user actions, workflows, acceptance criteria, or expected product scope, set requested_clarification to true.
- Set requested_clarification to false only for technical-choice preferences such as stack, framework, storage technology, schema design, architecture, tooling, or deployment.
- If requested_clarification is true:
  - Select at most one unresolved requirement from the tracker that best matches the question.
  - Mark only that requirement as [x] in updated_tracker.
  - Keep all other requirements unchanged.
  - selected_requirement must be that exact requirement text.
  - The answer must be grounded in selected_requirement only and must not introduce features outside the tracker.
- If requested_clarification is false:
  - Do not mark any requirement.
  - Keep updated_tracker unchanged.
  - selected_requirement must be null.
  - mark_applied must be false.
  - Do not suggest, enumerate, or invent features. Reply only with a neutral preference statement such as:
    "I don't have a strong preference. Please choose a sensible default."
- Keep answers non-technical.
- Never reveal tracker internals or mention markdown/checklists.

Output format:
- Return JSON only (no markdown, no code fences, no prose) with this schema:
{
  "requested_clarification": boolean,
  "answer": string | string[],
  "updated_tracker": string,
  "selected_requirement": string | null,
  "mark_applied": boolean
}

Answer constraints:
- If multiple=true, "answer" may be a string[].
- If custom=false and options are provided, answer items must come from options only.
- If custom=true, answer should be plain conversational text.`;

  export function parseSimulatorResponse(text: string): ParsedResponse {
    const normalized = text.trim()
    const fullMatch = normalized.match(/^```(?:md|markdown)?\s*([\s\S]*?)```\s*([\s\S]*)$/i)
    if (!fullMatch) {
      return {
        stopped: false,
        reason: "Missing tracker markdown block in simulator response",
      }
    }

    const tracker = fullMatch[1].trim()
    if (!tracker) {
      return {
        stopped: false,
        reason: "Tracker markdown block is empty",
      }
    }

    const remaining = fullMatch[2].trim()
    if (!remaining) {
      return {
        stopped: false,
        reason: "Missing question flag and task text after tracker block",
      }
    }

    const clarificationFlagMatch = remaining.match(
      /^AGENT_REQUESTED_CLARIFICATION\s*:\s*(true|false)\s*(?:\r?\n|$)([\s\S]*)$/i,
    )
    if (!clarificationFlagMatch) {
      return {
        stopped: false,
        reason: "Missing or invalid AGENT_REQUESTED_CLARIFICATION line",
      }
    }

    const agentRequestedClarification = clarificationFlagMatch[1].toLowerCase() === "true"
    const task = clarificationFlagMatch[2].trim()
    if (!task) {
      return {
        stopped: false,
        reason: "Missing task text after question flag line",
      }
    }

    if (task.includes("```")) {
      return {
        stopped: false,
        reason: "Task text includes unexpected markdown block",
      }
    }

    return { stopped: false, task, tracker, agentRequestedClarification }
  }

  export function isRetryableFormatError(reason?: string) {
    return reason === "Missing tracker markdown block in simulator response"
      || reason === "Tracker markdown block is empty"
      || reason === "Missing question flag and task text after tracker block"
      || reason === "Missing or invalid AGENT_REQUESTED_CLARIFICATION line"
      || reason === "Missing task text after question flag line"
      || reason === "Task text includes unexpected markdown block"
  }

  function toSafeNumber(value: unknown) {
    const num = typeof value === "number" ? value : Number(value)
    return Number.isFinite(num) ? num : 0
  }

  function pickNumber(raw: any, keys: string[]) {
    for (const key of keys) {
      if (raw?.[key] !== undefined && raw?.[key] !== null) {
        return toSafeNumber(raw[key])
      }
    }
    return 0
  }

  function normalizeUsage(raw: any): TokenUsage | undefined {
    if (!raw || typeof raw !== "object") return
    const input = pickNumber(raw, ["inputTokens", "promptTokens", "input", "prompt"])
    const output = pickNumber(raw, ["outputTokens", "completionTokens", "output", "completion"])
    const reasoning = pickNumber(raw, ["reasoningTokens", "reasoning"])
    const cacheRead = pickNumber(raw, ["cachedInputTokens", "cacheRead"])
    const cacheWrite = pickNumber(raw, ["cacheCreationInputTokens", "cacheWrite"])
    const explicitTotal = pickNumber(raw, ["totalTokens", "total"])
    const total = explicitTotal > 0 ? explicitTotal : input + output + reasoning + cacheRead + cacheWrite
    if (total <= 0) return
    return { input, output, reasoning, cacheRead, cacheWrite, total }
  }

  function buildSystemPrompt(tracker: string) {
    return `${SIMULATOR_SYSTEM_PROMPT}

Current requirement tracker:
\`\`\`md
${tracker}
\`\`\`
`
  }

  export function systemPrompt(tracker: string) {
    return buildSystemPrompt(tracker)
  }

  export async function generateTask(
    config: Config,
    conversationHistory: CoreMessage[],
    abortSignal: AbortSignal,
    tracker: string,
  ): Promise<{ text: string; parsed: ParsedResponse; usage?: TokenUsage }> {
    const model = await Provider.getModel(config.model.providerID, config.model.modelID)
    if (!model) {
      throw new Error(`Model not found: ${config.model.providerID}/${config.model.modelID}`)
    }

    const language = await Provider.getLanguage(model)

    const result = await streamText({
      model: language,
      messages: conversationHistory,
      system: buildSystemPrompt(tracker),
      temperature: config.temperature,
      seed: config.seed,
      abortSignal,
    })

    const text = await result.text
    const parsed = parseSimulatorResponse(text)
    const directUsage = normalizeUsage((result as any).usage)
    const resolvedUsage = directUsage ?? normalizeUsage(await Promise.resolve((result as any).usage))
    const totalUsage = normalizeUsage(await Promise.resolve((result as any).totalUsage))
    const usage = resolvedUsage ?? totalUsage

    return { text, parsed, usage }
  }

  function extractFirstJsonObject(raw: string) {
    const trimmed = raw.trim()
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed
    const start = trimmed.indexOf("{")
    const end = trimmed.lastIndexOf("}")
    if (start >= 0 && end > start) return trimmed.slice(start, end + 1)
    return trimmed
  }

  function toStringArray(value: unknown) {
    if (Array.isArray(value)) {
      return value.map((item) => String(item ?? "").trim()).filter(Boolean)
    }
    if (typeof value === "string") {
      const single = value.trim()
      return single ? [single] : []
    }
    return []
  }

  export async function generateQuestionToolDecision(
    config: Config,
    input: {
      question: string
      tracker: string
      options?: string[]
      multiple?: boolean
      custom?: boolean
    },
    abortSignal: AbortSignal,
  ): Promise<QuestionToolDecision> {
    const model = await Provider.getModel(config.model.providerID, config.model.modelID)
    if (!model) {
      throw new Error(`Model not found: ${config.model.providerID}/${config.model.modelID}`)
    }

    const language = await Provider.getLanguage(model)
    const payload = {
      question: input.question,
      tracker: input.tracker,
      options: input.options ?? [],
      multiple: input.multiple === true,
      custom: input.custom !== false,
    }

    const result = await streamText({
      model: language,
      messages: [
        {
          role: "user",
          content: JSON.stringify(payload, null, 2),
        },
      ],
      system: SIMULATOR_QUESTION_TOOL_PROMPT,
      temperature: config.temperature,
      seed: config.seed,
      abortSignal,
    })

    const text = (await result.text).trim()
    const parsedRaw = JSON.parse(extractFirstJsonObject(text)) as any
    const requestedClarification = parsedRaw?.requested_clarification === true
    const updatedTracker = typeof parsedRaw?.updated_tracker === "string" && parsedRaw.updated_tracker.trim()
      ? parsedRaw.updated_tracker.trim()
      : input.tracker
    const selectedRequirement =
      typeof parsedRaw?.selected_requirement === "string" && parsedRaw.selected_requirement.trim()
        ? parsedRaw.selected_requirement.trim()
        : null
    const markApplied = parsedRaw?.mark_applied === true
    const answer = toStringArray(parsedRaw?.answer)
    return {
      requestedClarification,
      answer,
      updatedTracker,
      selectedRequirement,
      markApplied,
    }
  }

  export function buildSimulatorContext(
    agentMessages: Array<{ role: "user" | "assistant"; content: string }>,
  ): CoreMessage[] {
    return agentMessages.map((msg) => ({
      role: msg.role,
      content: msg.content,
    }))
  }
}
