# Design Note: Single-Source Agent Loop in `shared/agent` (Item 12)

> **Status**: Design only (no implementation in this PR).
> **Scope**: Moving the full agent loop (prompt assembly, model call orchestration, tool batching/dispatch decisions, recovery, and workflow catalog management) into `shared/agent` JS core, shared by Desktop/CLI (Node), Android (Kotlin + QuickJS/JSEngine), and iOS (Swift + JavaScriptCore).

---

## 1. Motivation & Current State

Today `shared/agent` owns pure state machines and policies (`turn.js`, `context.js`, `goal.js`, `workflows.js`, `phonePolicy.js`, `tools.js`, `completion.js`), while **each platform implements its own imperative agent loop**:
- **Desktop / CLI**: `src/services/chat/chatExecutionRunner.js` (Node.js)
- **Android**: `android/.../chat/SharedChatAgent.kt` (Kotlin — unified across chat, voice, and standalone device tasks as of Phase C)
- **iOS**: `ios/Melo/...` (Swift)

Because the outer loop is re-implemented three times, every behavioral fix (prompt caching layout, batching/early-stop, soft recovery hints, removing completion judge, workflow catalog formatting) must be ported and tested separately across three languages, and subtle drift accumulates (e.g., Anthropic prefix guards, message history compaction, tool refusal messages, and output caps).

Moving the **entire agent loop orchestration** into `shared/agent` makes behavior single-sourced: native hosts become thin **effect & transport adapters**.

---

## 2. Architecture: JS Core Loop + Native Effect Bridge

Because QuickJS (Android) and JavaScriptCore (iOS) run synchronously or without native networking/UI APIs, the JS core should NOT perform direct I/O. Instead, the loop is structured as a **deterministic step/trampoline state machine** (or async generator driven by the host):

```
┌────────────────────────────────────────────────────────────────┐
│                  shared/agent (Single JS Core)                 │
│  loopDriver.js:                                                │
│  - Prompt assembly (static prefix / dynamic tail / timestamps) │
│  - Context window fitting & compaction decisions               │
│  - Tool catalog assembly + workflow catalog lines              │
│  - Model request shaping (Anthropic / Responses / ChatComp)    │
│  - Sequential batching + PhoneBatchGuard + soft recovery hints │
│  - Turn budgets, repeat guards, deterministic completion       │
└──────────────────────────┬─────────────────────────────────────┘
                           │ JSON Effect Requests / Receipts
                           ▼
┌────────────────────────────────────────────────────────────────┐
│            Native Host Driver (Node / Kotlin / Swift)          │
│  while (step = core.next(state, receipt)):                     │
│    case "model_request"   -> HTTP/SSE transport + streaming    │
│    case "phone_action"    -> Accessibility / Shizuku executor  │
│    case "run_workflow"    -> Native ScriptRunner (0 LLM calls) │
│    case "web_search" / "fetch_url" / "organizer" / "mcp"       │
│    case "approval"        -> Native confirm / handoff dialog   │
│    case "ui_event"        -> Phase / delta / journal updates   │
│    case "done"            -> Persist reply & completion        │
└────────────────────────────────────────────────────────────────┘
```

### 2.1 Core ↔ Native Interface Contract

The host drives a run with two calls into the JS bundle:
1. `startLoop(init: LoopInit) -> { state, effects: EffectRequest[] }`
2. `stepLoop(state, results: EffectResult[]) -> { state, effects: EffectRequest[], done?: FinalOutcome }`

#### Native Capabilities Supplied by Each Host (`EffectRequest` types)

| Effect Type | Payload from JS Core | Return Receipt from Native Host |
| --- | --- | --- |
| `model.call` | `{ protocol, model, staticSystem, dynamicSystem, messages, tools, parallelToolCalls, maxTokens, cacheKey, stream }` | `{ ok, text, wire, calls, usage: { input, output, cacheRead, cacheCreation }, returnedModel, error? }` |
| `tool.phone` | `{ callId, action, arguments }` (canonical `phone_action`, already `screen_id`-chained by core) | `{ ok, data, imageRef?, code?, error? }` |
| `tool.workflow` | `{ callId, scriptId, revision, parameters }` | `{ ok, status, completedSteps, failedStep?, data, imageRef?, error? }` |
| `tool.host` | `{ callId, name, arguments }` (`web_search`, `fetch_url`, `organizer`, `board_skill_*`, desktop `file_*`/`bash`/MCP) | `{ ok, data, sources?, error? }` |
| `host.workflow_catalog` | `{ scope }` | `{ entries: [{ id, revision, name, description, parameters, goalTemplate }] }` |
| `host.read_history` | `{ fromMessageId?, query?, limit }` | `{ ok, messages, hasMore }` |
| `host.emit` | `{ kind: "phase" \| "journal" \| "trace", ... }` | (fire-and-forget / synchronous UI callback) |
| `host.done` | `{ reply, outcome, reason, completionReceipt, updatedContextLedger }` | Host persists final message/run and exits loop |

### 2.2 Handling Binary / Large Payloads (Screenshots & Attachments)

**Critical constraint**: Never serialize megabytes of base64 JPEG screenshots across the JSON FFI bridge on every `stepLoop` call.
- Native host stores raw bytes in an in-memory map keyed by opaque handles (`imageRef: "img:s42"`).
- JS core manipulates only lightweight `{ type: "image_ref", ref: "img:s42", mime: "image/jpeg" }` placeholders (for trimming old screenshots, budget estimation, and message ordering).
- Right before sending the HTTP body in `model.call`, the native transport resolves active `image_ref` handles to base64 bytes and strips expired handles from memory.

---

## 3. Phased Migration Plan

1. **Stage 1 — Move Prompt & Wire Request Assembly into `shared/agent` (Low Risk)**:
   - Port static/dynamic system prompt assembly, Anthropic `cache_control` breakpoint placement, OpenAI `prompt_cache_key`, `PhoneTools` specs/expansion, and `PhoneBatchGuard` into `shared/agent`.
   - Kotlin (`DeviceAgentClient.kt`, `SharedChatAgent.kt`) and Swift keep their `while` loops temporarily, calling JS `buildModelRequest()` and `preparePhoneBatch()`.
   - Verify with cross-engine golden fixtures (`conformance.json`).

2. **Stage 2 — Introduce `loopDriver.js` Trampoline on Android & iOS (Medium Risk)**:
   - Implement `startLoop` / `stepLoop` in `shared/agent/loopDriver.js` covering the full turn lifecycle (model call -> batch tool dispatch -> recovery hints -> limit delivery -> completion receipt).
   - Replace the `while (lead.active)` loop body in `SharedChatAgent.kt` with a ~120-line Kotlin trampoline executing `EffectRequest`s (reusing existing `DeviceAgentClient` HTTP streaming, `DeviceActionSession`, `PhoneWorkflowHost`, `SharedSearchAdapter`, `OrganizerRepository`, `LoopTrace`).
   - Port iOS `ChatEngine` to the same trampoline.

3. **Stage 3 — Unify Desktop / CLI onto `loopDriver.js` (Medium Risk)**:
   - Adapt `src/services/chat/chatExecutionRunner.js` to run `loopDriver.js` directly in Node, keeping desktop-only effects (`bash`, `file_*`, MCP, sub-agents/teams, desktop approval gates) as `tool.host` adapters.
   - Delete duplicate loop/prompt/batching code across all three platforms.

---

## 4. Risks & Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| **State serialization overhead** on every `stepLoop` across QuickJS/JSC boundary | High latency or OOM on long turns with large tool outputs | Keep `state` inside a resident JS runtime instance (`runtime.step(sessionId, receipt)`) instead of round-tripping full state JSON on every step; pass only the incremental `EffectResult` and receive only the next `EffectRequest`s. Use `imageRef` handles for all binary media. |
| **Streaming text & live cancellation** | Delayed token display or stuck HTTP requests on user cancel | `model.call` runs natively in Kotlin/Swift/Node with native streaming callbacks (`onDelta`) and coroutine/`AbortSignal` cancellation. JS core never blocks on I/O; on cancel, host aborts the in-flight effect and notifies `stepLoop(cancel)` once for clean receipt closure. |
| **Platform-specific safety boundaries** (Android Accessibility confirmations, protected surfaces, Desktop `fileSafetyGate`, iOS sandboxing) | Risk of weakening native security invariants | JS core **never** grants permissions or bypasses native guards. Every effect passes through native policy enforcement (`DeviceSafetyPolicy`, `fileSafetyGate`, `MeloAccessibilityService` confirmation dialogs) before execution. |
| **Bundle size & JS sandbox limits** (`SharedCoreRuntime` 2 MB payload cap, QuickJS memory) | Crash or truncation on huge web pages | Keep `agent-core.js` zero-dependency and < 550 KB; enforce strict per-observation character bounds before passing tool outputs into `stepLoop`. |
| **Debugging & trace parity** | Harder stack traces across Kotlin/Swift/JS | Emit structured `LoopTrace` events from `loopDriver.js` via `host.emit` with deterministic round/step IDs; replay real traces offline in Node (`npm run eval:tasks`) to reproduce Android/iOS bugs without an emulator. |

---

## 5. Summary of Expected Benefits

- **Single source of truth**: Prompt layout, cache prefix stability, batching, recovery hints, and workflow catalog logic live once in `shared/agent`.
- **Deterministic cross-platform testing**: Entire multi-turn agent loops (including phone batching and workflow fallback) can be replayed in milliseconds in Node CI before running emulator benchmarks.
- **Thinner native clients**: Android and iOS maintain only UI, storage, HTTP streaming, and OS accessibility/permission bridges.
