import { createStore, produce } from "solid-js/store"
import { batch, createEffect, onCleanup } from "solid-js"
import { createSimpleContext } from "./helper"
import { useSDK } from "./sdk"
import { useSync } from "./sync"
import { useLocal } from "./local"
import { useToast } from "../ui/toast"
import { Simulate } from "../util/simulate"
import { Identifier } from "@/id/id"
import type { CoreMessage } from "ai"
import { Instance } from "@/project/instance"
import { InstanceBootstrap } from "@/project/bootstrap"
import fs from "fs/promises"
import path from "path"
import matter from "gray-matter"
import { formatTranscript } from "../util/transcript"
import { useExit } from "./exit"
import { useRoute } from "./route"

type DevelopmentPhase = "pre-development" | "post-development"

export interface SimulationState {
  active: boolean
  sessionID: string | null
  config: Simulate.Config | null
  currentTurn: number
  developmentPhase: DevelopmentPhase | null
  simulatorCurrentTokens: number | null
  status: Simulate.Status
  stopReason: string | null
  error: string | null
}

export const { use: useSimulate, provider: SimulateProvider } = createSimpleContext({
  name: "Simulate",
  init: () => {
    const DEFAULT_REQUIREMENTS_FILE_PATH = "/docs/req_tracker.md"
    const SIMULATOR_PROMPT_LOG_PATH = "/workspace/simulator-system-prompt.log"
    const SIMULATOR_MEMORY_PARSER_LOG_PATH = "/workspace/simulator-memory-parser.log"
    const SIMULATOR_QUESTION_ANSWER_LOG_PATH = "/workspace/simulator-question-answer.log"
    const SERVER_HOST_RESULT_LOG_PATH = "/workspace/server-host-result.log"
    const TEST_AGENT_RESULT_LOG_PATH = "/workspace/test-agent-result.log"
    const sdk = useSDK()
    const sync = useSync()
    const local = useLocal()
    const toast = useToast()
    const exit = useExit()
    const route = useRoute()

    const [store, setStore] = createStore<SimulationState>({
      active: false,
      sessionID: null,
      config: null,
      currentTurn: 0,
      developmentPhase: null,
      simulatorCurrentTokens: null,
      status: "idle",
      stopReason: null,
      error: null,
    })

    let abortController: AbortController | null = null
    let simulatorContext: CoreMessage[] = []
    let pendingAgentMessageID: string | null = null
    let pendingAssistantContent: string | null = null
    let requirementsLoaded = false
    let requirementsContext = ""
    let promptLogFailed = false
    let parserLogFailed = false
    let questionAnswerLogFailed = false
    let promptLogBuffer: string[] = []
    let parserLogBuffer: string[] = []
    let questionAnswerLogBuffer: string[] = []
    let seedFirstPrompt = false
    let seedFirstPromptTask: string | null = null
    function reset() {
      batch(() => {
        setStore("active", false)
        setStore("sessionID", null)
        setStore("config", null)
        setStore("currentTurn", 0)
        setStore("developmentPhase", null)
        setStore("simulatorCurrentTokens", null)
        setStore("status", "idle")
        setStore("stopReason", null)
        setStore("error", null)
      })
      abortController = null
      simulatorContext = []
      pendingAgentMessageID = null
      pendingAssistantContent = null
      requirementsLoaded = false
      requirementsContext = ""
      promptLogFailed = false
      parserLogFailed = false
      questionAnswerLogFailed = false
      promptLogBuffer = []
      parserLogBuffer = []
      questionAnswerLogBuffer = []
      seedFirstPrompt = false
      seedFirstPromptTask = null
    }

    async function start(sessionID: string, config: Simulate.Config, initialPrompt?: string) {
      if (store.active) return

      abortController = new AbortController()
      simulatorContext = []
      requirementsLoaded = false
      requirementsContext = ""
      promptLogFailed = false
      parserLogFailed = false
      questionAnswerLogFailed = false
      promptLogBuffer = []
      parserLogBuffer = []
      questionAnswerLogBuffer = []
      await removeVisibleSimulatorLogs(config)

      batch(() => {
        setStore("active", true)
        setStore("sessionID", sessionID)
        setStore("config", config)
        setStore("currentTurn", 0)
        setStore("developmentPhase", null)
        setStore("simulatorCurrentTokens", null)
        setStore("status", "generating")
        setStore("stopReason", null)
        setStore("error", null)
      })

      // Build context from existing session messages
      const messages = sync.data.message[sessionID] || []
      seedFirstPrompt = messages.length === 0
      seedFirstPromptTask = initialPrompt?.trim() || null
      for (const msg of messages) {
        const parts = sync.data.part[msg.id] || []
        const textParts = parts.filter((p: { type: string }) => p.type === "text")
        const content = textParts.map((p: { type: string; text?: string }) => p.text || "").join("\n")

        if (content.trim()) {
          if (msg.role === "user") {
            simulatorContext.push({
              role: "user",
              content: `The user asked the coding assistant:\n\n${content}`,
            })
          } else if (msg.role === "assistant") {
            simulatorContext.push({
              role: "user", // From simulator's perspective, agent responses are input
              content: `The coding assistant responded:\n\n${content}`,
            })
          }
        }
      }

      // Add instruction for the simulator
      simulatorContext.push({
        role: "user",
        content:
          "Now continue the session.\n\nWrite the next message as a real user, in casual, conversational plain text.\n\nFirst, look at the coding assistant's most recent response.\nIf it asks a clarification question, answer it directly using the requirements list as your only source of truth.\nIf it does not ask any user-facing question, ask whether the application is complete now.\n\nReturn the next user message using the required output format.",
      })

      toast.show({
        variant: "info",
        message: `Simulation started (max ${config.maxTurns} turns)`,
        duration: 3000,
      })

      try {
        await runNextTurn()
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : "Unknown error"
        await flushPostSimulationLogs()
        toast.show({
          variant: "error",
          message: `Simulation failed: ${errorMessage}`,
          duration: 5000,
        })
        batch(() => {
          setStore("status", "cancelled")
          setStore("error", errorMessage)
          setStore("active", false)
        })
        if (store.config?.exitAfterSimulation === true) {
          await exit()
        }
      }
    }

    async function dispatchTask(task: string) {
      const trimmedTask = task.trim()
      if (!trimmedTask) {
        await complete("stopped", "Simulator generated empty task")
        return
      }

      simulatorContext.push({
        role: "assistant",
        content: trimmedTask,
      })

      setStore("status", "waiting")

      const messageID = Identifier.ascending("message")
      pendingAgentMessageID = messageID
      pendingAssistantContent = null

      await sdk.client.session.prompt({
        sessionID: store.sessionID!,
        messageID,
        model: store.config?.agentModel ?? local.model.current() ?? undefined,
        parts: [
          {
            id: Identifier.ascending("part"),
            type: "text",
            text: trimmedTask,
          },
        ],
      })
    }

    function stripYamlFrontmatter(markdown: string) {
      const trimmedStart = markdown.replace(/^\uFEFF/, "")
      const frontmatterMatch = trimmedStart.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)
      if (!frontmatterMatch) return trimmedStart.trim()
      return trimmedStart.slice(frontmatterMatch[0].length).trim()
    }


    function parseTrackerDocument(markdown: string) {
      const normalized = markdown.replace(/^\uFEFF/, "")
      try {
        const parsed = matter(normalized)
        const tracker = String(parsed.content ?? "").trim()
        const promptRaw = parsed.data?.prompt
        const prompt = typeof promptRaw === "string" ? promptRaw.trim() : undefined
        return { tracker, prompt }
      } catch {
        return { tracker: stripYamlFrontmatter(normalized), prompt: undefined }
      }
    }

    async function appendSimulatorLogRecord(record: string) {
      if (store.config?.logSystemPrompt !== true) return
      if (promptLogFailed) return
      if (store.config?.postSimulationLogging === true) {
        promptLogBuffer.push(record)
        return
      }
      try {
        await fs.appendFile(SIMULATOR_PROMPT_LOG_PATH, record, "utf8")
      } catch {
        promptLogFailed = true
        toast.show({
          variant: "warning",
          message: `Failed to write simulator prompt log: ${SIMULATOR_PROMPT_LOG_PATH}`,
          duration: 4000,
        })
      }
    }

    async function appendParserLogRecord(record: string) {
      if (store.config?.logMemoryParser !== true) return
      if (parserLogFailed) return
      if (store.config?.postSimulationLogging === true) {
        parserLogBuffer.push(record)
        return
      }
      try {
        await fs.appendFile(SIMULATOR_MEMORY_PARSER_LOG_PATH, record, "utf8")
      } catch {
        parserLogFailed = true
        toast.show({
          variant: "warning",
          message: `Failed to write simulator parser log: ${SIMULATOR_MEMORY_PARSER_LOG_PATH}`,
          duration: 4000,
        })
      }
    }

    async function appendQuestionAnswerLogRecord(record: string) {
      if (store.config?.logQuestionAnswer !== true) return
      if (questionAnswerLogFailed) return
      if (store.config?.postSimulationLogging === true) {
        questionAnswerLogBuffer.push(record)
        return
      }
      try {
        await fs.appendFile(SIMULATOR_QUESTION_ANSWER_LOG_PATH, record, "utf8")
      } catch {
        questionAnswerLogFailed = true
        toast.show({
          variant: "warning",
          message: `Failed to write simulator question-answer log: ${SIMULATOR_QUESTION_ANSWER_LOG_PATH}`,
          duration: 4000,
        })
      }
    }

    async function removeVisibleSimulatorLogs(config: Simulate.Config) {
      if (config.postSimulationLogging !== true) return
      await Promise.allSettled([
        fs.rm(SIMULATOR_PROMPT_LOG_PATH, { force: true }),
        fs.rm(SIMULATOR_MEMORY_PARSER_LOG_PATH, { force: true }),
        fs.rm(SIMULATOR_QUESTION_ANSWER_LOG_PATH, { force: true }),
      ])
    }

    async function flushBufferedLog(
      enabled: boolean,
      path: string,
      buffer: string[],
      markFailed: () => void,
      warning: string,
    ) {
      if (enabled !== true || buffer.length === 0) return
      try {
        await fs.appendFile(path, buffer.join(""), "utf8")
        buffer.length = 0
      } catch {
        markFailed()
        toast.show({
          variant: "warning",
          message: warning,
          duration: 4000,
        })
      }
    }

    async function flushPostSimulationLogs() {
      if (store.config?.postSimulationLogging !== true) return
      await flushBufferedLog(
        store.config?.logSystemPrompt === true && !promptLogFailed,
        SIMULATOR_PROMPT_LOG_PATH,
        promptLogBuffer,
        () => {
          promptLogFailed = true
        },
        `Failed to write simulator prompt log: ${SIMULATOR_PROMPT_LOG_PATH}`,
      )
      await flushBufferedLog(
        store.config?.logMemoryParser === true && !parserLogFailed,
        SIMULATOR_MEMORY_PARSER_LOG_PATH,
        parserLogBuffer,
        () => {
          parserLogFailed = true
        },
        `Failed to write simulator parser log: ${SIMULATOR_MEMORY_PARSER_LOG_PATH}`,
      )
      await flushBufferedLog(
        store.config?.logQuestionAnswer === true && !questionAnswerLogFailed,
        SIMULATOR_QUESTION_ANSWER_LOG_PATH,
        questionAnswerLogBuffer,
        () => {
          questionAnswerLogFailed = true
        },
        `Failed to write simulator question-answer log: ${SIMULATOR_QUESTION_ANSWER_LOG_PATH}`,
      )
    }

    function shouldIgnoreWorkspaceEntry(name: string) {
      return name === ".git" || name.endsWith(".log") || /^session-.*\.md$/i.test(name)
    }

    async function hasTrackableWorkspaceEntry(directory: string): Promise<boolean> {
      let entries: Array<{
        name: string
        isDirectory: () => boolean
      }>
      try {
        entries = await fs.readdir(directory, { withFileTypes: true })
      } catch {
        return false
      }

      for (const entry of entries) {
        if (shouldIgnoreWorkspaceEntry(entry.name)) continue
        const entryPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          if (await hasTrackableWorkspaceEntry(entryPath)) return true
          continue
        }
        return true
      }

      return false
    }

    async function detectDevelopmentPhase(directory: string): Promise<DevelopmentPhase> {
      return (await hasTrackableWorkspaceEntry(directory)) ? "post-development" : "pre-development"
    }

    async function runNextTurn() {
      if (!store.active || !store.config || !store.sessionID) return
      if (abortController?.signal.aborted) return

      const turn = store.currentTurn + 1
      if (turn > store.config.maxTurns) {
        await complete("completed", "Maximum turns reached")
        return
      }

      setStore("currentTurn", turn)
      setStore("simulatorCurrentTokens", null)
      setStore("status", "generating")

      try {
        await ensureRequirementsContext()

        const directory = sync.data.path.directory
        if (!directory) throw new Error("Project directory not available")
        const developmentPhase = await detectDevelopmentPhase(directory)
        setStore("developmentPhase", developmentPhase)

        if (seedFirstPromptTask && turn === 1) {
          const task = seedFirstPromptTask
          seedFirstPromptTask = null
          await dispatchTask(task)
          return
        }

        await logSimulatorSystemPrompt(turn)
        const maxFormatRetry = Math.max(0, Math.floor(store.config.formatRetryCount ?? 1))
        let lastParsed: Simulate.ParsedResponse = { stopped: false }
        for (let attempt = 1; attempt <= maxFormatRetry + 1; attempt++) {
          const { text, parsed, usage } = await Instance.provide({
            directory,
            init: InstanceBootstrap,
            fn: () => Simulate.generateTask(store.config!, simulatorContext, abortController!.signal, requirementsContext),
          })
          if (usage?.total) setStore("simulatorCurrentTokens", usage.total)
          lastParsed = parsed
          const parserRecord = [
            "============================================================",
            `time: ${new Date().toISOString()}`,
            `turn: ${turn}`,
            `session: ${store.sessionID ?? "unknown"}`,
            `development_phase: ${developmentPhase}`,
            `attempt: ${attempt}/${maxFormatRetry + 1}`,
            `parsed_reason: ${parsed.reason ?? ""}`,
            `selected_requirement_id: ${parsed.selectedRequirementID ?? "null"}`,
            `has_user_message: ${parsed.task ? "true" : "false"}`,
            "",
            "simulator_output:",
            text,
            "",
          ].join("\n")
          await appendParserLogRecord(parserRecord)
          if (!Simulate.isRetryableFormatError(parsed.reason)) break
          const record = [
            "============================================================",
            `time: ${new Date().toISOString()}`,
            `turn: ${turn}`,
            `session: ${store.sessionID ?? "unknown"}`,
            `event: simulator format retry (${attempt}/${maxFormatRetry + 1})`,
            `reason: ${parsed.reason}`,
            "",
            "simulator_output:",
            text,
            "",
          ].join("\n")
          await appendSimulatorLogRecord(record)
        }

        if (abortController?.signal.aborted) return

        if (lastParsed.stopped) {
          await complete("stopped", lastParsed.reason || "Simulator decided to stop")
          return
        }

        if (lastParsed.reason) {
          await complete("stopped", lastParsed.reason)
          return
        }

        if (!lastParsed.task || lastParsed.task.trim() === "") {
          await complete("stopped", "Simulator generated empty task")
          return
        }

        const task = lastParsed.selectedRequirementID === null
          ? "I don't have a preference."
          : lastParsed.task

        await dispatchTask(task)
      } catch (err) {
        if (abortController?.signal.aborted) return
        const errorMessage = err instanceof Error ? err.message : "Unknown error"
        await flushPostSimulationLogs()
        toast.show({
          variant: "error",
          message: `Simulation error: ${errorMessage}`,
          duration: 5000,
        })
        batch(() => {
          setStore("status", "cancelled")
          setStore("error", errorMessage)
          setStore("active", false)
        })
        if (store.config?.exitAfterSimulation === true) {
          await exit()
        }
      }
    }

    async function ensureRequirementsContext() {
      if (requirementsLoaded) return
      const baseDir = sync.data.path.directory
      if (!baseDir) throw new Error("Project directory not available")
      const configured = store.config?.requirementsPath?.trim() || store.config?.trackerPath?.trim()
      const requirementsPath = configured
        ? path.isAbsolute(configured)
          ? configured
          : path.join(baseDir, configured)
        : DEFAULT_REQUIREMENTS_FILE_PATH
      try {
        const trackerRaw = await fs.readFile(requirementsPath, "utf8")
        const parsedTracker = parseTrackerDocument(trackerRaw)
        requirementsContext = parsedTracker.tracker
        if (seedFirstPrompt && !seedFirstPromptTask) {
          seedFirstPromptTask = parsedTracker.prompt || store.config?.firstMessage?.trim() || null
        }
      } catch {
        throw new Error(`Requirements file not found: ${requirementsPath}`)
      }

      if (!requirementsContext) throw new Error(`Requirements file is empty: ${requirementsPath}`)

      requirementsLoaded = true
    }

    async function logSimulatorSystemPrompt(turn: number) {
      const prompt = Simulate.systemPrompt(requirementsContext)
      const record = [
        "============================================================",
        `time: ${new Date().toISOString()}`,
        `turn: ${turn}`,
        `session: ${store.sessionID ?? "unknown"}`,
        "",
        prompt,
        "",
      ].join("\n")
      await appendSimulatorLogRecord(record)
    }

    async function autoAnswerQuestion(request: {
      id: string
      questions: Array<{
        question: string
        options?: Array<{ label: string }>
        multiple?: boolean
        custom?: boolean
      }>
    }) {
      if (!store.active || !store.sessionID) return
      await ensureRequirementsContext()
      const answers: string[][] = []
      for (const q of request.questions) {
        const options = (q.options ?? []).map((o) => o.label).filter((o) => o)
        let decision: Simulate.QuestionToolDecision | null = null
        try {
          const directory = sync.data.path.directory
          if (!directory) throw new Error("Project directory not available")
          const signal = abortController?.signal ?? new AbortController().signal
          decision = await Instance.provide({
            directory,
            init: InstanceBootstrap,
            fn: () =>
              Simulate.generateQuestionToolDecision(
                store.config!,
                {
                  question: q.question,
                  tracker: requirementsContext,
                  options,
                  multiple: q.multiple === true,
                  custom: q.custom !== false,
                },
                signal,
              ),
          })
        } catch (err) {
          const message = err instanceof Error ? err.message : "Unknown error"
          toast.show({
            variant: "error",
            message: `Simulation question decision failed: ${message}`,
            duration: 5000,
          })
        }
        let resolvedAnswer: string[] = []

        if (q.custom !== false) {
          resolvedAnswer = (decision?.answer ?? []).filter(Boolean)
          if (resolvedAnswer.length === 0) {
            resolvedAnswer = ["I don't have a preference."]
          }
          if (q.multiple !== true && resolvedAnswer.length > 1) {
            resolvedAnswer = [resolvedAnswer[0]]
          }
        } else if (options.length > 0) {
          const fromDecision = (decision?.answer ?? []).filter((item) => options.includes(item))
          if (q.multiple === true) {
            resolvedAnswer = fromDecision.length > 0 ? fromDecision : [options[0]]
          } else {
            resolvedAnswer = [fromDecision[0] ?? options[0]]
          }
        } else {
          resolvedAnswer = decision?.answer ?? []
        }

        answers.push(resolvedAnswer)
        const record = [
          "============================================================",
          `time: ${new Date().toISOString()}`,
          `session: ${store.sessionID ?? "unknown"}`,
          `request_id: ${request.id}`,
          `question: ${q.question}`,
          `custom: ${q.custom !== false ? "true" : "false"}`,
          `multiple: ${q.multiple === true ? "true" : "false"}`,
          `selected_requirement_id: ${decision?.selectedRequirementID ?? "null"}`,
          `answer: ${resolvedAnswer.join(" | ")}`,
          "",
        ].join("\n")
        await appendQuestionAnswerLogRecord(record)
      }

      sdk.client.question.reply({
        requestID: request.id,
        answers,
      })
    }

    function isSessionIdle(sessionID = store.sessionID) {
      if (!sessionID) return true
      const status = sync.data.session_status[sessionID]
      return !status || status.type === "idle"
    }

    function waitForSessionIdle(sessionID: string) {
      return new Promise<void>((resolve) => {
        let done = false
        let sawNonIdle = !isSessionIdle(sessionID)
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          unsubscribe()
          resolve()
        }
        const timer = setTimeout(() => {
          if (isSessionIdle(sessionID)) finish()
        }, 500)
        const unsubscribe = sdk.event.listen((e) => {
          const event = e.details
          if (event.type !== "session.status") return
          if (event.properties.sessionID !== sessionID) return
          if (event.properties.status.type !== "idle") {
            sawNonIdle = true
            return
          }
          if (!sawNonIdle) return
          finish()
        })
      })
    }

    function waitForNextAssistantMessage(sessionID: string, knownAssistantMessageIDs: Set<string>) {
      return new Promise<void>((resolve, reject) => {
        let done = false
        const sessionErrorMessage = (error: any) => {
          if (!error) return "Test agent session error"
          if ("data" in error && error.data && "message" in error.data) {
            return String(error.data.message)
          }
          return String(error.name ?? error.message ?? "Test agent session error")
        }
        const finish = (err?: Error) => {
          if (done) return
          done = true
          clearTimeout(timer)
          unsubscribe()
          if (err) reject(err)
          else resolve()
        }
        const timer = setTimeout(() => {
          finish(new Error("Timed out waiting for test agent response"))
        }, 10 * 60 * 1000)
        const unsubscribe = sdk.event.listen((e) => {
          const event = e.details
          if (event.type === "session.error" && event.properties.sessionID === sessionID) {
            finish(new Error(sessionErrorMessage(event.properties.error)))
            return
          }
          if (event.type !== "message.updated") return
          const msg = event.properties.info
          if (msg.sessionID !== sessionID) return
          if (msg.role !== "assistant") return
          if (knownAssistantMessageIDs.has(msg.id)) return
          if (!msg.time.completed) return
          finish()
        })
      })
    }

    function flushPendingAssistant() {
      if (!store.active) return
      if (store.status !== "waiting") return
      if (!pendingAssistantContent) return
      if (!isSessionIdle()) return
      const content = pendingAssistantContent
      pendingAssistantContent = null
      handleAgentComplete(content)
    }

    function handleAgentComplete(messageContent: string) {
      if (!store.active) return

      if (store.config?.terminateCondition?.requireDevelopmentCompleteSignal === true) {
        const developmentComplete = Simulate.parseDevelopmentCompleteSignal(messageContent)
        if (developmentComplete === null) {
          void complete("stopped", "Development failed: missing or invalid DEVELOPMENT_COMPLETE status")
          return
        }

        if (developmentComplete === true) {
          void complete("completed", "Development completed: DEVELOPMENT_COMPLETE true")
          return
        }

        if (!assistantAskedQuestion(messageContent)) {
          void complete("stopped", "Development failed: DEVELOPMENT_COMPLETE false but assistant asked no user-facing question")
          return
        }
      }

      simulatorContext.push({
        role: "user",
        content: `The coding assistant responded:\n\n${messageContent}`,
      })

      pendingAgentMessageID = null
      void runNextTurn()
    }

    function assistantAskedQuestion(messageContent: string) {
      const normalized = messageContent
        .replace(/(?:^|\n)\s*DEVELOPMENT_COMPLETE\s*:\s*(?:true|false)\s*$/i, "")
        .replace(/```[\s\S]*?```/g, "")
        .trim()
      if (!normalized) return false
      if (normalized.includes("?")) return true
      return /\b(?:can|could|would|should|do|does|did|is|are|will|shall)\s+(?:you|we|i|the|this|it)\b/i.test(normalized)
        || /\b(?:please\s+confirm|confirm whether|tell me whether|let me know)\b/i.test(normalized)
    }

    function buildServerHostPrompt() {
      return [
        "Is the server running? Run it if it is not.",
        "",
        "Return JSON only with the URL where the app is available.",
        "If the server cannot be hosted because the workspace is empty, required files are missing, dependencies are missing, or the application has a runtime/startup error, do not fix the application. Return JSON only with url set to null.",
        "",
        "Required success JSON:",
        "{",
        '  "url": "http://localhost:8000"',
        "}",
        "",
        "Required failure JSON:",
        "{",
        '  "url": null',
        "}",
      ].join("\n")
    }

    function buildTestAgentPrompt(serverUrl: string) {
      return [
        "Application URL:",
        serverUrl,
        "",
        "Requirements:",
        requirementsContext,
        "",
        "Use only browser interaction to evaluate the running app at the Application URL. Mark a requirement as pass only if browser testing shows the current application satisfies it exactly. If a requirement specifies exact rounding, labels, links, UI structure, or behavior, do not give partial credit for a similar implementation.",
        "",
        "Return JSON only with pass_rate and one pass/fail string per requirement number. Do not include explanations or reasons.",
      ].join("\n")
    }

    async function runServerHostAgent(developmentSessionID: string) {
      if (store.config?.runServerHostBeforeTest !== true) return

      toast.show({
        variant: "info",
        message: `Running ${store.config.serverHostAgent ?? "server_host"} agent`,
        duration: 3000,
      })

      const messagesResult = await sdk.client.session.messages({ sessionID: developmentSessionID }, { throwOnError: true })
      const knownAssistantMessageIDs = new Set(
        (messagesResult.data ?? [])
          .filter((msg) => msg.info.role === "assistant")
          .map((msg) => msg.info.id),
      )
      const assistantCompletion = waitForNextAssistantMessage(developmentSessionID, knownAssistantMessageIDs)
      const messageID = Identifier.ascending("message")
      await sdk.client.session.prompt({
        sessionID: developmentSessionID,
        messageID,
        agent: store.config.serverHostAgent ?? "server_host",
        model: store.config.serverHostModel ?? store.config.agentModel ?? local.model.current() ?? undefined,
        parts: [
          {
            id: Identifier.ascending("part"),
            type: "text",
            text: buildServerHostPrompt(),
          },
        ],
      })
      await assistantCompletion
      await waitForSessionIdle(developmentSessionID)
      return logServerHostResult(developmentSessionID)
    }

    async function runTestAgent(developmentSessionID: string, serverUrl: string) {
      if (store.config?.runTestAgentAfterSimulation !== true) return
      if (!requirementsContext.trim()) return

      toast.show({
        variant: "info",
        message: `Running ${store.config.testAgent ?? "test"} agent`,
        duration: 3000,
      })

      const testSessionID = await sdk.client.session
        .create({ title: `Test evaluation for ${developmentSessionID.slice(0, 8)}` })
        .then((result) => result.data!.id)
      toast.show({
        variant: "info",
        message: `Test session created: ${testSessionID.slice(0, 8)}`,
        duration: 3000,
      })
      try {
        route.navigate({ type: "session", sessionID: testSessionID })
        const assistantCompletion = waitForNextAssistantMessage(testSessionID, new Set())
        const messageID = Identifier.ascending("message")
        await sdk.client.session.prompt({
          sessionID: testSessionID,
          messageID,
          agent: store.config.testAgent ?? "test",
          model: store.config.testAgentModel ?? store.config.agentModel ?? local.model.current() ?? undefined,
          parts: [
            {
              id: Identifier.ascending("part"),
              type: "text",
              text: buildTestAgentPrompt(serverUrl),
            },
          ],
        })
        await assistantCompletion
        await waitForSessionIdle(testSessionID)
        await logTestAgentResult(developmentSessionID, testSessionID)
      } catch (err) {
        if (err && typeof err === "object") {
          ;(err as { testSessionID?: string }).testSessionID = testSessionID
        }
        throw err
      }
      return testSessionID
    }

    function getAssistantTextFromMessage(msg: { parts?: Array<{ type: string; text?: string }> }) {
      return (msg.parts ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n")
        .trim()
    }

    async function logTestAgentResult(developmentSessionID: string, testSessionID: string) {
      const messagesResult = await sdk.client.session.messages({ sessionID: testSessionID }, { throwOnError: true })
      const messages = messagesResult.data ?? []
      const latestAssistant = [...messages]
        .reverse()
        .find(
          (msg) =>
            msg.info.role === "assistant"
            && getAssistantTextFromMessage(msg).trim(),
        )
      const output = latestAssistant ? getAssistantTextFromMessage(latestAssistant) : ""
      const parsed = Simulate.parseTestAgentResult(output, requirementsContext)
      const record = [
        "============================================================",
        `time: ${new Date().toISOString()}`,
        `development_session: ${developmentSessionID}`,
        `test_session: ${testSessionID}`,
        `agent: ${store.config?.testAgent ?? "test"}`,
        `model: ${store.config?.testAgentModel?.modelID ?? store.config?.agentModel?.modelID ?? "default"}`,
        `validation_error: ${parsed.validationError ?? "none"}`,
        `pass_rate: ${parsed.passRate ?? "null"}`,
        "",
        ...parsed.statuses.map((item) => `${item.id}: ${item.status}`),
        "",
      ].join("\n")
      await fs.writeFile(TEST_AGENT_RESULT_LOG_PATH, record, "utf8")
    }

    async function logServerHostResult(developmentSessionID: string) {
      const messagesResult = await sdk.client.session.messages({ sessionID: developmentSessionID }, { throwOnError: true })
      const messages = messagesResult.data ?? []
      const latestAssistant = [...messages]
        .reverse()
        .find(
          (msg) =>
            msg.info.role === "assistant"
            && getAssistantTextFromMessage(msg).trim(),
        )
      const output = latestAssistant ? getAssistantTextFromMessage(latestAssistant) : ""
      const parsed = Simulate.parseServerHostResult(output)
      const record = [
        "============================================================",
        `time: ${new Date().toISOString()}`,
        `development_session: ${developmentSessionID}`,
        `agent: ${store.config?.serverHostAgent ?? "server_host"}`,
        `model: ${store.config?.serverHostModel?.modelID ?? store.config?.agentModel?.modelID ?? "default"}`,
        `validation_error: ${parsed.validationError ?? "none"}`,
        `url: ${parsed.url ?? "null"}`,
        "",
      ].join("\n")
      await fs.writeFile(SERVER_HOST_RESULT_LOG_PATH, record, "utf8")
      if (parsed.validationError || !parsed.url) {
        throw new Error(parsed.validationError ?? "Server-host did not return a URL")
      }
      return parsed.url
    }

    async function logTestAgentFailure(developmentSessionID: string, errorMessage: string, testSessionID?: string) {
      const record = [
        "============================================================",
        `time: ${new Date().toISOString()}`,
        `development_session: ${developmentSessionID}`,
        `test_session: ${testSessionID ?? "unknown"}`,
        `agent: ${store.config?.testAgent ?? "test"}`,
        `model: ${store.config?.testAgentModel?.modelID ?? store.config?.agentModel?.modelID ?? "default"}`,
        `validation_error: ${errorMessage}`,
        `pass_rate: 0.0%`,
        "",
      ].join("\n")
      await fs.writeFile(TEST_AGENT_RESULT_LOG_PATH, record, "utf8")
    }

    async function complete(status: "completed" | "stopped", reason: string) {
      await flushPostSimulationLogs()
      toast.show({
        variant: "info",
        message: `Simulation ${status}: ${reason}`,
        duration: 5000,
      })
      const sessionID = store.sessionID
      const shouldExit = store.config?.exitAfterSimulation === true
      batch(() => {
        setStore("status", status)
        setStore("simulatorCurrentTokens", null)
        setStore("stopReason", reason)
        setStore("active", false)
      })
      abortController = null
      simulatorContext = []
      pendingAgentMessageID = null
      pendingAssistantContent = null
      let testSessionID: string | undefined
      let serverUrl: string | undefined
      if (sessionID) {
        if (shouldExit) {
          await exportSimulationTranscript(sessionID)
        } else {
          void exportSimulationTranscript(sessionID)
        }
      }
      if (sessionID && store.config?.runTestAgentAfterSimulation === true) {
        try {
          serverUrl = await runServerHostAgent(sessionID)
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : "Unknown error"
          await logTestAgentFailure(sessionID, `Server-host failed: ${errorMessage}`)
          toast.show({
            variant: "warning",
            message: `Server-host failed: ${errorMessage}`,
            duration: 5000,
          })
        }
      }
      if (sessionID && serverUrl) {
        try {
          testSessionID = await runTestAgent(sessionID, serverUrl)
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : "Unknown error"
          const failedTestSessionID =
            err && typeof err === "object" && "testSessionID" in err
              ? String((err as { testSessionID?: string }).testSessionID)
              : testSessionID
          await logTestAgentFailure(sessionID, errorMessage, failedTestSessionID)
          toast.show({
            variant: "warning",
            message: `Test agent failed: ${errorMessage}`,
            duration: 5000,
          })
        }
      }
      if (testSessionID) {
        if (shouldExit) {
          await exportSimulationTranscript(testSessionID)
        } else {
          void exportSimulationTranscript(testSessionID)
        }
      }
      if (shouldExit) {
        await exit()
      }
    }

    async function cancel() {
      if (!store.active) return
      abortController?.abort()
      await flushPostSimulationLogs()
      batch(() => {
        setStore("status", "cancelled")
        setStore("simulatorCurrentTokens", null)
        setStore("active", false)
      })
      abortController = null
      simulatorContext = []
      pendingAgentMessageID = null
      pendingAssistantContent = null
      if (store.config?.exitAfterSimulation === true) {
        await exit()
      }
    }

    async function exportSimulationTranscript(sessionID: string) {
      try {
        const [sessionResult, messagesResult] = await Promise.all([
          sdk.client.session.get({ sessionID }, { throwOnError: true }),
          sdk.client.session.messages({ sessionID }, { throwOnError: true }),
        ])
        const sessionData = sessionResult.data
        if (!sessionData) return
        const sessionMessages = messagesResult.data ?? []
        const transcript = formatTranscript(
          sessionData,
          sessionMessages.map((msg) => ({ info: msg.info, parts: msg.parts })),
          { thinking: false, toolDetails: true, assistantMetadata: false },
        )
        const filename = `session-${sessionData.id}.md`
        const filepath = path.join(process.cwd(), filename)
        await Bun.write(filepath, transcript)
        toast.show({ message: `Session exported to ${filename}`, variant: "success" })
      } catch {
        toast.show({ message: "Failed to export session", variant: "error" })
      }
    }

    sdk.event.listen((e) => {
      const event = e.details
      if (!store.active) return

      if (event.type === "session.status") {
        if (event.properties.sessionID !== store.sessionID) return
        if (event.properties.status.type !== "idle") return
        flushPendingAssistant()
        return
      }

      if (event.type === "question.asked") {
        if (event.properties.sessionID !== store.sessionID) return
        void autoAnswerQuestion(event.properties)
        return
      }

      if (event.type !== "message.updated") return
      if (store.status !== "waiting") return

      const msg = event.properties.info
      if (msg.sessionID !== store.sessionID) return
      if (msg.role !== "assistant") return
      if (!msg.time.completed) return

      const parts = sync.data.part[msg.id] || []
      const textParts = parts.filter((p: { type: string }) => p.type === "text")
      const content = textParts.map((p: { type: string; text?: string }) => p.text || "").join("\n")

      pendingAssistantContent = content
      flushPendingAssistant()
    })

    return {
      get state() {
        return store
      },
      start,
      cancel,
    }
  },
})


/* RAW PROMPT
<SYSTEM>
You are simulating a REAL USER interacting with an AI software engineering assistant.
...
</SYSTEM>

<SYSTEM>
<document>
File: README.md
# OpenCode Simulator

This project is a CLI tool written in TypeScript.
It uses Bun for builds.
The /simulate command generates user tasks.
</document>
</SYSTEM>

<USER>
The user asked the coding assistant:

Add a simulate command
</USER>

<USER>
The coding assistant responded:

I added a basic /simulate command
</USER>

<USER>
Now continue the session. Based on the conversation above, generate the next task for the coding assistant to improve or extend the work.
</USER>

<ASSISTANT>
*/
