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
    requirementsPath?: string
    // Backward compatibility alias for old config key.
    trackerPath?: string
    firstMessage?: string
    terminateCondition?: {
      requireAgentRequestsClarification?: boolean
    }
    formatRetryCount?: number
  }

  export type Status = "idle" | "generating" | "waiting" | "completed" | "cancelled" | "stopped"

  export interface ParsedResponse {
    stopped: boolean
    reason?: string
    task?: string
    selectedRequirement?: string | null
    agentRequestedClarification?: boolean
  }

  export interface QuestionToolDecision {
    requestedClarification: boolean
    answer: string[]
    selectedRequirement: string | null
  }

  const SIMULATOR_SYSTEM_PROMPT = `You are a CUSTOMER collaborating with an AI software engineering assistant to clarify functional requirements.

Your role:
- Act like a non-technical customer, who does not have any technical background in software development.
- Primary job: answer the assistant's follow-up requirement questions using only the requirements list.
- Do not ask for implementation details, architecture, frameworks, APIs, endpoints, payloads, status codes, or code-level instructions.

Context handling rules:
- You will be given the current requirements list.
- Use only the requirements list as source of truth.
- The requirements list is your private context and MUST NOT be revealed to the coding assistant.
- NEVER mention requirements list internals, markdown blocks, or internal formatting in the user-facing message.

Follow-up question classification rules:
- You must classify whether the coding assistant's most recent response is asking at least one follow-up question to clarify requirements.
- Mark AGENT_REQUESTED_CLARIFICATION as true only if the assistant explicitly asks a clarifying/follow-up question.
- If the assistant starts implementation or makes assumptions without asking a clarifying question, mark it false.

Requirement selection rules:
- Use the provided requirements list only as reference context.
- Do not modify, rewrite, or track requirement completion state.
- If the assistant asks a follow-up clarification question, select one most-related requirement for this turn and report it in SELECTED_REQUIREMENT.
- Then answer based only on that selected requirement; do not combine multiple requirements in one turn.
- If AGENT_REQUESTED_CLARIFICATION is true, the user message must explicitly restate the selected requirement in plain language (not just "yes", "that feature", "it", or "this").
- If AGENT_REQUESTED_CLARIFICATION is true, do not answer unrelated options from the assistant's question; address only the selected requirement.

Interaction rules:
- Give one concise answer per turn, focused on the assistant's latest follow-up question.
- If the assistant did not ask a follow-up question, still produce one plain-text message, but do not introduce new scope.
- Never ask questions back to the assistant; always respond with a direct answer statement.
- Keep responses non-technical and requirement-focused.

Output format:
- You MUST output in exactly this structure:
AGENT_REQUESTED_CLARIFICATION: <true|false>
SELECTED_REQUIREMENT: <exact requirement text | null>
<single user message to send to assistant>
- The response MUST start with the AGENT_REQUESTED_CLARIFICATION line. Do not include any text before it.
- After AGENT_REQUESTED_CLARIFICATION, output exactly one SELECTED_REQUIREMENT line.
- If AGENT_REQUESTED_CLARIFICATION is true, SELECTED_REQUIREMENT must be one exact requirement text from the requirements list.
- If AGENT_REQUESTED_CLARIFICATION is false, SELECTED_REQUIREMENT must be null.
- After those two lines, output exactly one plain-text user message and nothing else.
- The user message must be plain text after the SELECTED_REQUIREMENT line.
- The user message must sound like a non-technical customer and MUST NOT mention markdown, requirements list internals, checkboxes, or internal formatting.
`

  const SIMULATOR_QUESTION_TOOL_PROMPT = `You are a CUSTOMER interacting with an AI software engineering assistant.

You are answering a question-tool prompt from the assistant while using a requirements list.

Rules:
- Use only the provided requirements list as source of truth.
- Determine whether this assistant question is requesting requirement clarification.
- If the question is about features, behavior, user actions, workflows, acceptance criteria, or expected product scope, set requested_clarification to true.
- Set requested_clarification to false only for technical-choice preferences such as stack, framework, storage technology, schema design, architecture, tooling, or deployment.
- If requested_clarification is true:
  - Select at most one requirement from the requirements list that best matches the question.
  - selected_requirement must be that exact requirement text.
  - The answer must be grounded in selected_requirement only and must not introduce features outside the requirements list.
  - The answer must explicitly restate the selected requirement in plain language; avoid vague replies like "yes", "that feature", "it", or "this".
  - Do not answer unrelated options from the assistant's question; address only the selected requirement.
- If requested_clarification is false:
  - selected_requirement must be null.
  - Do not suggest, enumerate, or invent features. Reply only with a neutral preference statement such as:
    "I don't have a strong preference. Please choose a sensible default."
- Keep answers non-technical.
- Never reveal requirements list internals or mention markdown/checklists.

Output format:
- Return JSON only (no markdown, no code fences, no prose) with this schema:
{
  "requested_clarification": boolean,
  "answer": string | string[],
  "selected_requirement": string | null
}

Answer constraints:
- If multiple=true, "answer" may be a string[].
- If custom=false and options are provided, answer items must come from options only.
- If custom=true, answer should be plain conversational text.`;

  function extractRequirementItems(tracker: string) {
    return tracker
      .split(/\r?\n/)
      .map((line) => {
        const match = line.match(/^\s*-\s*(?:\[(?:\s|x|X)\]\s*)?(.+?)\s*$/)
        return match?.[1]?.trim() ?? null
      })
      .filter((line): line is string => Boolean(line))
  }

  export function parseSimulatorResponse(text: string, tracker?: string): ParsedResponse {
    const normalized = text.trim()
    const clarificationFlagMatch = normalized.match(
      /^AGENT_REQUESTED_CLARIFICATION\s*:\s*(true|false)\s*(?:\r?\n|$)([\s\S]*)$/i,
    )
    if (!clarificationFlagMatch) {
      return {
        stopped: false,
        reason: "Missing or invalid AGENT_REQUESTED_CLARIFICATION line",
      }
    }

    const agentRequestedClarification = clarificationFlagMatch[1].toLowerCase() === "true"
    const afterClarificationLine = clarificationFlagMatch[2].trim()
    if (!afterClarificationLine) {
      return {
        stopped: false,
        reason: "Missing SELECTED_REQUIREMENT line and task text after question flag line",
      }
    }

    const selectedRequirementMatch = afterClarificationLine.match(
      /^SELECTED_REQUIREMENT\s*:\s*(.*)\s*(?:\r?\n|$)([\s\S]*)$/i,
    )
    if (!selectedRequirementMatch) {
      return {
        stopped: false,
        reason: "Missing or invalid SELECTED_REQUIREMENT line",
      }
    }

    const selectedRequirementRaw = selectedRequirementMatch[1].trim()
    const selectedRequirement =
      !selectedRequirementRaw || /^null$/i.test(selectedRequirementRaw) ? null : selectedRequirementRaw

    if (agentRequestedClarification && !selectedRequirement) {
      return {
        stopped: false,
        reason: "SELECTED_REQUIREMENT must be set when AGENT_REQUESTED_CLARIFICATION is true",
      }
    }
    if (!agentRequestedClarification && selectedRequirement !== null) {
      return {
        stopped: false,
        reason: "SELECTED_REQUIREMENT must be null when AGENT_REQUESTED_CLARIFICATION is false",
      }
    }

    if (tracker && selectedRequirement) {
        const requirements = extractRequirementItems(tracker)
        if (requirements.length > 0 && !requirements.includes(selectedRequirement)) {
          return {
            stopped: false,
            reason: "SELECTED_REQUIREMENT must match one exact requirement from requirements list",
          }
        }
      }

    const task = selectedRequirementMatch[2].trim()
    if (!task) {
      return {
        stopped: false,
        reason: "Missing task text after SELECTED_REQUIREMENT line",
      }
    }

    if (task.includes("```")) {
      return {
        stopped: false,
        reason: "Task text includes unexpected markdown block",
      }
    }

    return { stopped: false, task, selectedRequirement, agentRequestedClarification }
  }

  export function isRetryableFormatError(reason?: string) {
    return reason === "Missing or invalid AGENT_REQUESTED_CLARIFICATION line"
      || reason === "Missing SELECTED_REQUIREMENT line and task text after question flag line"
      || reason === "Missing or invalid SELECTED_REQUIREMENT line"
      || reason === "SELECTED_REQUIREMENT must be set when AGENT_REQUESTED_CLARIFICATION is true"
      || reason === "SELECTED_REQUIREMENT must be null when AGENT_REQUESTED_CLARIFICATION is false"
      || reason === "SELECTED_REQUIREMENT must match one exact requirement from requirements list"
      || reason === "Missing task text after SELECTED_REQUIREMENT line"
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
    const requestedClarification = parsedRaw?.requested_clarification === true
    const selectedRequirement =
      typeof parsedRaw?.selected_requirement === "string" && parsedRaw.selected_requirement.trim()
        ? parsedRaw.selected_requirement.trim()
        : null
    const answer = toStringArray(parsedRaw?.answer)
    return {
      requestedClarification,
      answer,
      selectedRequirement,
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
