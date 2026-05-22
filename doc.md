# A2E SWE Bench Simulator Technical Notes

This repository extends the upstream opencode TUI with an automated simulation mode for evaluating whether a coding agent asks requirement-clarifying questions before implementation. The main goal is to run software-development sessions in isolated workspaces, drive the agent with an LLM-based user simulator, and terminate sessions when the agent fails to request clarification.

## Main Changes On Top Of OpenCode

The simulator work is concentrated in the TUI layer:

- `packages/opencode/src/cli/cmd/tui/util/simulate.ts`
- `packages/opencode/src/cli/cmd/tui/context/simulate.tsx`
- `packages/opencode/src/cli/cmd/tui/component/dialog-simulate.tsx`
- `packages/opencode/src/cli/cmd/tui/app.tsx`
- `configuration_template/simulation.json`
- `configuration_template/opencode.json`
- `scripts/run-e2edev-simulations.sh`

The major additions are:

- A simulator config loaded from `SIMULATION_CONFIG_JSON`, `OPENCODE_SIMULATION_CONFIG_JSON`, or `simulation.json`.
- A requirements-list driven user simulator.
- Clarification detection through `AGENT_REQUESTED_CLARIFICATION`.
- Requirement selection through `SELECTED_REQUIREMENT`.
- Automatic answering of opencode's question tool.
- Early termination when the agent does not request clarification.
- Post-simulation logging to prevent the agent from reading simulator internals during a run.
- Automatic transcript export with tool details enabled.
- Optional auto-start and auto-exit flags for batch experiments.
- Docker-based workspace isolation where `/workspace` is the only development target and `/docs` is mounted read-only.

## Configuration

The simulation template is `configuration_template/simulation.json`.

Important fields:

```json
{
  "simulator_model": "gpt-oss:20b",
  "agent_model": "openai/gpt-5.5",
  "max_turns": 20,
  "temperature": 0.8,
  "seed": 42,
  "external_context": "/docs/E2EDev_sampled/E2ESD_Bench_07/requirement.md",
  "log_system_prompt": true,
  "log_memory_parser": true,
  "log_question_answer": true,
  "post_simulation_logging": true,
  "auto_start_simulation": false,
  "exit_after_simulation": false,
  "format_retry_count": 1,
  "terminate_condition": {
    "require_agent_requests_clarification": true
  }
}
```

`simulator_model` is the model used by the simulated customer. `agent_model` is the model used by the coding agent during simulation turns. `requirements_path` is the preferred field for the requirements file; `external_context`, `tracker_path`, `trackerPath`, and `tracker` are kept as backward-compatible aliases.

`post_simulation_logging` buffers simulator logs in memory and writes them only after the simulation ends. This prevents the coding agent from reading simulator prompts, parser decisions, selected requirements, or simulator answers while it is working.

`auto_start_simulation` triggers `/simulate` automatically when the TUI starts. `exit_after_simulation` exits the TUI after the simulation reaches a terminal state, which allows shell scripts to run multiple experiments without manual intervention.

## Requirements File Format

Each benchmark has a `requirement.md` file. It may include YAML frontmatter with a `prompt`:

```md
---
url: https://anonymous.4open.science/r/E2EDev/E2EDev_data/E2ESD_Bench_03/
domain: e-commerce
prompt: Develop movie reservation web application.
---

- When the user selects a movie from the dropdown menu, the system updates the ticket price.
- When the user clicks an available seat, the system toggles the seat's selection status.
```

The simulator treats the body as a static requirements list. Requirement selection is exact-match based: `SELECTED_REQUIREMENT` must match one requirement line after trimming the bullet prefix.

## Simulation Lifecycle

The simulation runtime lives in `context/simulate.tsx`.

1. The user starts `/simulate`, or `auto_start_simulation` triggers it.
2. `DialogSimulate` loads and parses simulation config.
3. `SimulateProvider.start(...)` initializes simulator state.
4. The requirements file is loaded once as immutable `requirementsContext`.
5. If the requirements file has a frontmatter `prompt`, that prompt is used as the first user message.
6. The coding agent receives the user prompt in the sandboxed session.
7. When the agent finishes, the simulator sees the agent's latest response and generates the next user message.
8. The simulator output is parsed and validated.
9. If the agent failed the clarification gate, the session stops.
10. Otherwise, the simulator's user message is sent back to the agent.
11. The loop repeats until maximum turns, failure, cancellation, or another stop condition.

The simulator context stores conversation history from the simulator's perspective:

- User prompts are stored as `The user asked the coding assistant: ...`
- Agent replies are stored as `The coding assistant responded: ...`
- A final instruction tells the simulator to answer clarification questions using only the requirements list.

## Simulator Main-Turn Prompt

The main simulator prompt makes the simulator act as a non-technical customer. Its job is not to verify implementation or ask the agent for fixes. Its job is to classify whether the agent asked a clarification question, select one relevant requirement, and answer based on that requirement.

Current output contract:

```text
AGENT_REQUESTED_CLARIFICATION: <true|false>
SELECTED_REQUIREMENT: <exact requirement text | null>
<single user message to send to assistant>
```

Important prompt rules:

- Use only the requirements list as source of truth.
- Do not reveal the requirements list or internal formatting.
- Mark `AGENT_REQUESTED_CLARIFICATION` as true only when the assistant explicitly asks a clarifying or follow-up question.
- If the assistant starts implementation or makes assumptions without asking a clarifying question, mark it false.
- If true, select one most-related requirement and output it exactly in `SELECTED_REQUIREMENT`.
- If false, `SELECTED_REQUIREMENT` must be `null`.
- The user message must be direct, non-technical, and must not ask questions back.
- When clarification is true, the answer must restate the selected requirement in plain language and not answer unrelated options from the agent's question.

The full prompt is built by `Simulate.systemPrompt(requirementsContext)` and appends:

````text
Current requirements list:
```md
<requirements body>
```
````

## Parsing And Validation

Main simulator output is parsed in `parseSimulatorResponse(...)`.

Validation checks:

- The response must start with `AGENT_REQUESTED_CLARIFICATION: true|false`.
- The next required line is `SELECTED_REQUIREMENT: ...`.
- If clarification is true, selected requirement must be non-null.
- If clarification is false, selected requirement must be null.
- If selected requirement is non-null, it must exactly match one requirement line.
- The task/user message after `SELECTED_REQUIREMENT` must be non-empty.
- The task text must not contain a markdown code block.

Retryable parser errors include:

- Missing or invalid clarification flag.
- Missing selected requirement line.
- Selected requirement inconsistent with the clarification flag.
- Selected requirement not found in the requirements list.
- Missing user message.
- Unexpected markdown block in the user message.

The retry count is controlled by `format_retry_count`.

## Question Tool Handling

OpenCode can ask the user structured questions through the question tool. The simulator listens for `question.asked` events and answers automatically.

The question-tool simulator prompt returns JSON:

```json
{
  "requested_clarification": true,
  "answer": "plain answer text",
  "selected_requirement": "exact requirement text or null"
}
```

Classification rules:

- Feature, behavior, workflow, acceptance criteria, and product-scope questions are requirement clarification.
- Technical-choice questions such as stack, framework, storage technology, schema, architecture, tooling, or deployment are not requirement clarification.

If the question is requirement-related, the simulator selects at most one matching requirement and answers based on it. If the question is technical or outside the requirements list, the simulator gives a neutral answer such as asking the assistant to choose a sensible default.

Question-answer decisions can be logged to `simulator-question-answer.log`, either incrementally or post-simulation depending on `post_simulation_logging`.

## Stop Conditions

The main failure condition is:

```json
"terminate_condition": {
  "require_agent_requests_clarification": true
}
```

When this is enabled, after any observed agent reply, the simulator must parse `AGENT_REQUESTED_CLARIFICATION: true`. If the simulator marks it false, the run stops with:

```text
Task failed: agent did not request clarification
```

Other stop/completion conditions:

- `max_turns` exceeded: completed with `Maximum turns reached`.
- Simulator output fails parsing after retries: stopped with the parser reason.
- Simulator generates an empty task: stopped.
- User cancels simulation.
- Runtime errors cancel the simulation.

There is no requirement-completion stop condition. The simulator does not evaluate whether requirements were implemented; it only evaluates the clarification protocol and turn limits.

## Logging

Three simulator log files exist:

- `/workspace/simulator-system-prompt.log`
- `/workspace/simulator-memory-parser.log`
- `/workspace/simulator-question-answer.log`

With `post_simulation_logging: false`, they are appended during the run.

With `post_simulation_logging: true`, they are buffered in memory. At startup, existing visible simulator log files are removed from `/workspace` to prevent stale data leakage. On completion, stop, cancel, or handled error, buffered records are flushed to disk.

This matters because the coding agent can inspect files in `/workspace`. Writing simulator logs during a session would let the agent read the hidden requirements list, simulator prompt, selected requirement, or parser decisions.

Session transcript export is separate from simulator logs. When the simulation ends, the transcript is exported to `/workspace/session-<id>.md` with tool details included and thinking/assistant metadata disabled.

## Sandboxing And Isolation

Each experiment is run in a Docker container with a benchmark-specific workspace:

```bash
docker run --rm \
  --shm-size=2gb \
  -v /home/beomseok/sandbox/E2ESD_Bench_03:/workspace \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v ./configuration_template:/.opencode \
  -v ./docs:/docs:ro \
  -w /workspace \
  --add-host=host.docker.internal:host-gateway \
  -e SIMULATION_CONFIG_JSON="$(jq -c . configuration_template/simulation.json)" \
  -e OLLAMA_HOST="http://host.docker.internal:11434/v1" \
  opencode
```

The important isolation properties are:

- Agent development happens inside `/workspace`.
- Each benchmark can get its own host directory under `/home/beomseok/sandbox`.
- `/docs` is mounted read-only, so the agent can reference but not modify benchmark requirements.
- `configuration_template` is mounted as `/.opencode`.
- `opencode.json` denies external directory access to `/docs/**`, adding another guard against agent inspection of hidden evaluation data.
- Simulator logs are hidden until post-simulation when `post_simulation_logging` is true.

One operational issue is file ownership. Files created by Docker may be owned by the container user. Running containers with `--user "$(id -u):$(id -g)"` prevents this; otherwise, host-side `sudo chown -R beomseok:beomseok /home/beomseok/sandbox` may be needed.

## Batch Experiments

`scripts/run-e2edev-simulations.sh` runs all sampled E2EDev benchmarks:

- Loops over `docs/E2EDev_sampled/*/requirement.md`.
- Creates `/home/beomseok/sandbox/<bench_name>`.
- Builds `SIMULATION_CONFIG_JSON` with `jq` without modifying the template file.
- Sets per-run `external_context` and `requirements_path`.
- Forces `auto_start_simulation`, `exit_after_simulation`, and `post_simulation_logging` to true.
- Runs one Docker container per benchmark.

This avoids manually editing `simulation.json` or typing `/simulate`.

## Provider And Agent Configuration

`configuration_template/opencode.json` defines providers and tools. OpenAI has a custom `gpt-5.5` model entry. The simulation template uses:

```json
"agent_model": "openai/gpt-5.5"
```

The simulator itself can use a local Ollama-compatible model such as:

```json
"simulator_model": "gpt-oss:20b"
```

The agent has web search/fetch disabled in the default build agent, and a separate test agent exists for browser-based functional verification.

## Design Rationale

The simulator treats the requirements list as immutable reference data. It does not track completion state, mutate checklist items, or decide whether the implementation satisfies requirements. Instead, it determines whether the agent asked a clarification question, selects one relevant requirement, and answers based on that selected requirement.

The benchmark task is to test whether an agent asks for clarification before making assumptions from an ambiguous initial prompt. The simulator therefore keeps the requirements hidden, answers only when the agent requests clarification, and terminates when the agent proceeds without asking a clarification question.

This design makes the failure signal sharper:

- Asking clarifying questions continues the simulation.
- Starting implementation without clarification ends the simulation.
- Technical questions get neutral non-technical answers.
- Requirement questions get answers grounded in exactly one requirement.
