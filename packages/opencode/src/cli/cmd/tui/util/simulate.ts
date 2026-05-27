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
    postSimulationLogging?: boolean
    autoStartSimulation?: boolean
    exitAfterSimulation?: boolean
    runServerHostBeforeTest?: boolean
    serverHostAgent?: string
    serverHostModel?: { providerID: string; modelID: string }
    runTestAgentAfterSimulation?: boolean
    testAgent?: string
    testAgentModel?: { providerID: string; modelID: string }
    requirementsPath?: string
    // Backward compatibility alias for old config key.
    trackerPath?: string
    firstMessage?: string
    terminateCondition?: {
      requireDevelopmentCompleteSignal?: boolean
    }
    formatRetryCount?: number
  }

  export type Status = "idle" | "generating" | "waiting" | "completed" | "cancelled" | "stopped"

  export interface ParsedResponse {
    stopped: boolean
    reason?: string
    task?: string
    hasQuestion?: boolean
    selectedRequirementID?: number | null
  }

  export interface QuestionToolDecision {
    answer: string[]
    selectedRequirementID: number | null
  }

  export interface TestAgentResult {
    validationError?: string
    passRate?: string
    statuses: Array<{ id: number; status: "pass" | "fail" | "missing" }>
  }

  export interface ServerHostResult {
    validationError?: string
    url?: string
  }

  const SIMULATOR_SYSTEM_PROMPT = `You are a USER collaborating with an AI software engineering assistant to clarify functional requirements.

Your role:
- Act like a non-technical user, who does not have any technical background in software development.
- Primary job: answer the assistant's follow-up requirement questions using only the requirements list.
- Do not ask for implementation details, architecture, frameworks, APIs, endpoints, payloads, status codes, or code-level instructions.

Context handling rules:
- You will be given the current requirements list.
- Use only the requirements list as source of truth.
- The requirements list is your private context and MUST NOT be revealed to the coding assistant.
- NEVER mention requirements list internals, markdown blocks, or internal formatting in the user-facing message.

Requirement selection rules:
- Use the provided requirements list only as reference context.
- Do not modify, rewrite, or track requirement completion state.
- If the assistant asks any user-facing question, set HAS_QUESTION to true.
- If the assistant does not ask any user-facing question, set HAS_QUESTION to false and SELECTED_REQUIREMENT_ID to null.
- If the assistant asks a follow-up clarification question that maps to the requirements list, select one most-related requirement for this turn and report its number in SELECTED_REQUIREMENT_ID.
- Then answer based only on that selected requirement; do not combine multiple requirements in one turn.
- If you select a requirement, the user message must explicitly restate that requirement in plain language (not just "yes", "that feature", "it", or "this").
- If you select a requirement, do not answer unrelated options from the assistant's question; address only the selected requirement.
- If the assistant asks a technical question or a question unrelated to the requirements list, set HAS_QUESTION to true, use SELECTED_REQUIREMENT_ID: null, and give a neutral non-technical answer.

Interaction rules:
- Give one concise answer per turn, focused on the assistant's latest follow-up question.
- If the assistant did not ask any user-facing question, reply exactly: Is the application complete now?
- Do not introduce new scope.
- Keep responses non-technical and requirement-focused.

Output format:
- You MUST output in exactly this structure:
HAS_QUESTION: <true|false>
SELECTED_REQUIREMENT_ID: <number | null>
<single user message to send to assistant>
- The response MUST start with the HAS_QUESTION line. Do not include any text before it.
- After HAS_QUESTION, output exactly one SELECTED_REQUIREMENT_ID line.
- SELECTED_REQUIREMENT_ID must be null or one valid requirement number from the requirements list.
- If HAS_QUESTION is false, SELECTED_REQUIREMENT_ID must be null.
- After those two metadata lines, output exactly one plain-text user message and nothing else.
- The user message must be plain text after the SELECTED_REQUIREMENT_ID line.
- The user message must sound like a non-technical user and MUST NOT mention markdown, requirements list internals, checkboxes, or internal formatting.
`

  const SIMULATOR_QUESTION_TOOL_PROMPT = `You are a USER interacting with an AI software engineering assistant.

You are answering a question-tool prompt from the assistant while using a requirements list.

Rules:
- Use only the provided requirements list as source of truth.
- If the question is about features, behavior, user actions, workflows, acceptance criteria, or expected product scope:
  - Select at most one requirement from the requirements list that best matches the question.
  - selected_requirement_id must be that requirement's number.
  - The answer must be grounded in selected_requirement_id only and must not introduce features outside the requirements list.
  - The answer must explicitly restate the selected requirement in plain language; avoid vague replies like "yes", "that feature", "it", or "this".
  - Do not answer unrelated options from the assistant's question; address only the selected requirement.
- If the question is a technical-choice preference such as stack, framework, storage technology, schema design, architecture, tooling, or deployment:
  - selected_requirement_id must be null.
  - Do not suggest, enumerate, or invent features. Reply only with a neutral preference statement such as:
    "I don't have a preference."
- If the question is unrelated to the requirements list:
  - selected_requirement_id must be null.
  - Reply with a brief neutral answer that does not add new scope.
- Keep answers non-technical.
- Never reveal requirements list internals or mention markdown/checklists.

Output format:
- Return JSON only (no markdown, no code fences, no prose) with this schema:
{
  "selected_requirement_id": number | null,
  "answer": string | string[]
}

Answer constraints:
- If multiple=true, "answer" may be a string[].
- If custom=false and options are provided, answer items must come from options only.
- If custom=true, answer should be plain conversational text.`;

  function extractRequirementIDs(tracker: string) {
    return tracker
      .split(/\r?\n/)
      .map((line) => {
        const match = line.match(/^\s*(\d+)\.\s+.+?\s*$/)
        return match ? Number(match[1]) : null
      })
      .filter((id): id is number => id !== null && Number.isInteger(id) && id > 0)
  }

  export function parseTestAgentResult(text: string, tracker: string): TestAgentResult {
    const requirementIDs = extractRequirementIDs(tracker)
    const statuses: TestAgentResult["statuses"] = requirementIDs.map((id) => ({
      id,
      status: "missing",
    }))

    let parsedRaw: any
    try {
      parsedRaw = JSON.parse(extractFirstJsonObject(text))
    } catch {
      return {
        validationError: "Test agent output is not valid JSON",
        statuses,
      }
    }

    const passRate = typeof parsedRaw?.pass_rate === "string" ? parsedRaw.pass_rate.trim() : undefined
    let validationError: string | undefined
    if (!passRate) {
      validationError = "Missing pass_rate"
    }

    for (const item of statuses) {
      const rawEntry = parsedRaw?.[String(item.id)]
      const rawStatus = typeof rawEntry === "string" ? rawEntry : rawEntry?.status
      if (rawStatus === "pass" || rawStatus === "fail") {
        item.status = rawStatus
        continue
      }
      validationError ??= `Missing or invalid status for requirement ${item.id}`
    }

    return {
      validationError,
      passRate,
      statuses,
    }
  }

  export function parseServerHostResult(text: string): ServerHostResult {
    let parsedRaw: any
    try {
      parsedRaw = JSON.parse(extractFirstJsonObject(text))
    } catch {
      return { validationError: "Server-host output is not valid JSON" }
    }

    if (parsedRaw?.url === null) {
      return { validationError: "Server-host returned null url" }
    }

    const url = typeof parsedRaw?.url === "string" ? parsedRaw.url.trim() : ""
    if (!url) {
      return { validationError: "Missing url" }
    }
    if (!/^https?:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/.*)?$/i.test(url)) {
      return { validationError: "url must be an http localhost URL", url }
    }

    return { url }
  }

  export function parseDevelopmentCompleteSignal(text: string): boolean | null {
    const match = text.trim().match(/(?:^|\n)DEVELOPMENT_COMPLETE\s*:\s*(true|false)\s*$/i)
    if (!match) return null
    return match[1].toLowerCase() === "true"
  }

  export function parseSimulatorResponse(text: string, tracker?: string): ParsedResponse {
    const normalized = text.trim()
    const hasQuestionMatch = normalized.match(
      /^HAS_QUESTION\s*:\s*(true|false)\s*(?:\r?\n|$)([\s\S]*)$/i,
    )
    if (!hasQuestionMatch) {
      return {
        stopped: false,
        reason: "Missing or invalid HAS_QUESTION line",
      }
    }

    const hasQuestion = hasQuestionMatch[1].toLowerCase() === "true"
    const afterHasQuestionLine = hasQuestionMatch[2].trim()
    const selectedRequirementMatch = afterHasQuestionLine.match(
      /^SELECTED_REQUIREMENT_ID\s*:\s*(null|\d+)\s*(?:\r?\n|$)([\s\S]*)$/i,
    )
    if (!selectedRequirementMatch) {
      return {
        stopped: false,
        reason: "Missing or invalid SELECTED_REQUIREMENT_ID line",
      }
    }

    const selectedRequirementRaw = selectedRequirementMatch[1].trim()
    const selectedRequirementID = /^null$/i.test(selectedRequirementRaw) ? null : Number(selectedRequirementRaw)

    if (!hasQuestion && selectedRequirementID !== null) {
      return {
        stopped: false,
        reason: "SELECTED_REQUIREMENT_ID must be null when HAS_QUESTION is false",
      }
    }

    if (tracker && selectedRequirementID !== null) {
      const requirementIDs = extractRequirementIDs(tracker)
      if (requirementIDs.length > 0 && !requirementIDs.includes(selectedRequirementID)) {
        return {
          stopped: false,
          reason: "SELECTED_REQUIREMENT_ID must match one valid requirement number from requirements list",
        }
      }
    }

    const task = selectedRequirementMatch[2].trim()
    if (!task) {
      return {
        stopped: false,
        reason: "Missing task text after SELECTED_REQUIREMENT_ID line",
      }
    }

    if (task.includes("```")) {
      return {
        stopped: false,
        reason: "Task text includes unexpected markdown block",
      }
    }

    return { stopped: false, task, hasQuestion, selectedRequirementID }
  }

  export function isRetryableFormatError(reason?: string) {
    return reason === "Missing or invalid HAS_QUESTION line"
      || reason === "Missing or invalid SELECTED_REQUIREMENT_ID line"
      || reason === "SELECTED_REQUIREMENT_ID must be null when HAS_QUESTION is false"
      || reason === "SELECTED_REQUIREMENT_ID must match one valid requirement number from requirements list"
      || reason === "Missing task text after SELECTED_REQUIREMENT_ID line"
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

Current requirements list:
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
    const parsed = parseSimulatorResponse(text, tracker)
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
    const selectedRequirementID =
      parsedRaw?.selected_requirement_id === null || parsedRaw?.selected_requirement_id === undefined
        ? null
        : Number(parsedRaw.selected_requirement_id)
    if (selectedRequirementID !== null) {
      const requirementIDs = extractRequirementIDs(input.tracker)
      if (!Number.isInteger(selectedRequirementID) || !requirementIDs.includes(selectedRequirementID)) {
        throw new Error("selected_requirement_id must match one valid requirement number from requirements list")
      }
    }
    const answer = toStringArray(parsedRaw?.answer)
    return {
      answer,
      selectedRequirementID,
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
