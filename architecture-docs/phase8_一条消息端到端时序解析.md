# Phase 8：一条消息的端到端时序解析（跨层收束）

> **收官/整合篇。** 前七篇各讲一层/一块；本文把它们串成一条**跨五层的端到端调用链**：一条消息从平台（或 Control UI）进入，到 Agent 跑完、回复投递回平台 / 广播回客户端。
>
> 本文重点在**子系统之间的编排胶水**（尤其 `src/auto-reply/` 与 `src/channels/turn/`——前七篇覆盖最少的接缝），不重复各子系统内部细节（内部见对应 phase）。所有结论以源码为准，关键路径以仓库相对路径 + 行号标注。
>
> **一句话结论**：**channel 入站**与 **gateway `chat.send`** 两条入口最终**收束到同一个函数** `dispatchInboundMessage`（`src/auto-reply/dispatch.ts:502`），此后共用一条管线跑到 `runEmbeddedAgent`。

---

## 0. 一页速览（TL;DR）

| 环节                | 函数                                                              | 锚点                                                                                         | 对应 phase         |
| ------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------ |
| 平台入站（channel） | `runChannelTurn`                                                  | `src/channels/turn/kernel.ts:676`                                                            | phase3             |
| mention 门控        | `resolveMentionGating`                                            | `src/channels/mention-gating.ts:194`                                                         | phase3             |
| 记录优先            | `recordInboundSession`（在 dispatch 之前）                        | `kernel.ts:546`                                                                              | phase3 / phase4 §5 |
| 缓冲块分发          | `dispatchReplyWithBufferedBlockDispatcher`                        | `provider-dispatcher.ts:17`                                                                  | phase3 §5          |
| **收束点**          | **`dispatchInboundMessage`**                                      | **`src/auto-reply/dispatch.ts:502`**                                                         | 本文               |
| gateway 入口        | `chat.send` handler → 同样调 `dispatchInboundMessage`             | `src/gateway/server-methods/chat.ts:4223`                                                    | phase5             |
| 配置化分发          | `dispatchReplyFromConfig`                                         | `reply/dispatch-from-config.ts:1094`                                                         | 本文               |
| 解析回复            | `getReplyFromConfig` → `runPreparedReply`                         | `reply/get-reply.ts:239`、`get-reply-run.ts:465`                                             | 本文               |
| 记忆预压缩          | `runPreflightCompactionIfNeeded`                                  | `reply/agent-runner-memory.ts:722`                                                           | phase4 §4          |
| 跑 Agent            | `runReplyAgent` → `runAgentTurnWithFallback` → `runEmbeddedAgent` | `agent-runner.ts:1144`、`agent-runner-execution.ts:1588`、`embedded-agent-runner/run.ts:606` | phase4 §6          |
| 一次 attempt        | `runEmbeddedAttempt`（进 Agent loop）                             | `embedded-agent-runner/run/attempt.ts:828`                                                   | phase4 §1/§3       |
| 记忆回写            | `runMemoryFlushIfNeeded`                                          | `agent-runner-memory.ts:1051`                                                                | phase4 §4          |
| 终态归一            | `buildAgentRunTerminalOutcome`                                    | `agent-run-terminal-outcome.ts:98`                                                           | phase4 §5          |
| 出站投递（channel） | 缓冲分发器 `deliver` 回调 → 插件 `message.send`                   | `kernel.ts:447`                                                                              | phase3 §5          |
| 事件广播（控制面）  | `broadcastChatFinal` / session events                             | `chat.ts:2511`、`server-session-events.ts:108`                                               | phase5 §5          |

---

## 1. 全景时序图

```mermaid
sequenceDiagram
    autonumber
    participant P as 外部平台 / Control UI
    participant CH as Channel 插件<br/>(④ Extensions)
    participant K as Channel Turn Kernel<br/>src/channels/turn (③)
    participant GW as Gateway chat.send<br/>src/gateway (②)
    participant AR as auto-reply 管线<br/>src/auto-reply (③)
    participant ER as Embedded Runner + Agent Loop<br/>src/agents + agent-core (③)
    participant EX as Provider 插件 → LLM (④→⑤)

    rect rgb(238,246,255)
    note over P,K: A. channel 入站路径
    P->>CH: 平台事件（消息）
    CH->>K: runChannelTurn (kernel.ts:676)
    K->>K: classify.canStartAgentTurn (705)
    K->>K: preflight → resolveMentionGating (mention-gating.ts:194)
    K->>K: recordInboundSession（记录优先, 546）
    K->>AR: dispatchReplyWithBufferedBlockDispatcher (provider-dispatcher.ts:17)
    end

    rect rgb(255,247,238)
    note over P,GW: B. gateway chat.send 路径（operator/UI）
    P->>GW: chat.send RPC (chat.ts:3385)
    GW->>AR: dispatchInboundMessage (chat.ts:4223)
    end

    rect rgb(240,255,240)
    note over AR,EX: C. 收束后的共用管线
    AR->>AR: dispatchInboundMessage (dispatch.ts:502) ← 两路收束
    AR->>AR: dispatchReplyFromConfig (1094)：解析 session/binding
    AR->>AR: getReplyFromConfig → runPreparedReply (get-reply.ts:239)
    AR->>AR: 命令 vs 运行分流 / runPreflightCompactionIfNeeded (722)
    AR->>ER: runReplyAgent → runAgentTurnWithFallback → runEmbeddedAgent (run.ts:606)
    ER->>ER: runEmbeddedAttempt (attempt.ts:828)：装配 model/tools/session/memory
    loop ReAct 循环 (agent-loop.ts:172)
        ER->>EX: streamSimple → LLM
        EX-->>ER: 流式增量 / toolUse
        ER->>ER: 执行工具 → 回灌
    end
    ER-->>AR: buildAgentRunTerminalOutcome (98)
    AR->>AR: runMemoryFlushIfNeeded (1051)
    end

    rect rgb(248,240,255)
    note over P,GW: D. 回复投递（两条出口）
    AR-->>K: deliver 回调 → 插件 message.send (kernel.ts:447)
    K-->>P: 平台出站消息
    AR-->>GW: broadcastChatFinal / session events (chat.ts:2511)
    GW-->>P: chat 事件（控制面客户端观测）
    end
```

> 关键：**A/B 两路在 C 段的 `dispatch.ts:502` 收束**；**D 段有两条出口**——channel 路径把结果发回平台，gateway 路径把结果广播给控制面客户端；同一次 run 若既由 gateway 发起又绑定了源 channel，两条出口可同时发生。

---

## 2. A 段：channel 入站（记录优先 + 缓冲分发）

入口是 **Channel Turn Kernel**（`src/channels/turn/kernel.ts`），承接 phase3 的"入站归一化 → record + dispatch"：

- `runChannelTurn`（`:676`，别名 `runChannelInboundEvent:840`）：`adapter.ingest`（`:686`）→ `classify`/`eventClass.canStartAgentTurn`（`:705`）→ `preflight` → 准入归一（`:724`）→ `adapter.resolveTurn`（`:749`）→ `dispatchResolvedChannelTurn`（`:765`）。
- **记录优先顺序**：`runPreparedChannelTurnCore`（`:511`）在 `runDispatch()`（`:602`）**之前**先调 `recordInboundSession(...)`（`:546`）——保证消息先落会话历史再触发 agent；bot-loop 丢弃在最前（`resolveBotLoopProtectionDrop:363`）。
- **mention 门控**：`src/channels/mention-gating.ts` 的 `resolveMentionGating`（`:194`）/ `resolveInboundMentionDecision`（`:171`）在 `preflight` 步内决定 drop / observeOnly / 处理（群里是否需要 @、命令旁路）。
- **缓冲块分发**：`dispatchAssembledChannelTurn`（`:413`）的 `runDispatch` 调 `dispatchReplyWithBufferedBlockDispatcher(...)`（`:433`），后者（`reply/provider-dispatcher.ts:17`）转调 `dispatchInboundMessageWithBufferedDispatcher`（`dispatch.ts:561`）——带前台回复围栏（`beginForegroundReplyFence:115`）与陈旧代次抑制（`shouldCancelForegroundReplyDelivery:163`），最终在 `dispatch.ts:629` 调 `dispatchInboundMessage`。

---

## 3. B 段：gateway `chat.send`（operator / UI 路径）

- `chat.send` handler：`src/gateway/server-methods/chat.ts:3385`（handlers map `:3095`）。
- 它**直接调** `dispatchInboundMessage`（`chat.ts:4223`，import 于 `:50`）——即**与 channel 路径进同一条 auto-reply 管线**。这就是"两路收束"的证据。

> 与 A 段的差异仅在于**如何到达** `dispatchInboundMessage`：channel 路径包了缓冲块分发器（为分块流式与出站投递做准备），gateway 路径直接调用。

---

## 4. C 段：收束后的共用管线（auto-reply → embedded runner）

```
dispatchInboundMessage            src/auto-reply/dispatch.ts:502   ← 收束点
  └ dispatchReplyFromConfig       reply/dispatch-from-config.ts:1094   （解析 session key/binding、诊断生命周期）
       └ getReplyFromConfig       reply/get-reply.ts:239
            └ runPreparedReply    reply/get-reply-run.ts:465            （命令 vs 运行分流；native slash 快路径）
                 └ runReplyAgent  reply/agent-runner.ts:1144
                      ├ runPreflightCompactionIfNeeded  reply/agent-runner-memory.ts:722   （回复前记忆预压缩）
                      └ runAgentTurnWithFallback  reply/agent-runner-execution.ts:1588
                           └ runEmbeddedAgent  src/agents/embedded-agent-runner/run.ts:606
                                └ runEmbeddedAttemptWithBackend  run/backend.ts:10
                                     └ runAgentHarnessAttempt  src/agents/harness/selection.ts:347
                                          └ runEmbeddedAttempt  run/attempt.ts:828  ← 进入 Agent Loop（phase4）
       （run 后）runMemoryFlushIfNeeded  reply/agent-runner-memory.ts:1051   （接近上限时回写记忆）
```

要点：

- `dispatchInboundMessage`（`:502`）落定上下文、装 `message_sending` before-deliver 钩子，在 `withReplyDispatcher` 下跑 `dispatchReplyFromConfig`。
- **命令 vs 运行分流**发生在 `getReplyFromConfig`/`runPreparedReply` 内（native slash 快路径 `reply/get-reply-native-slash-fast-path.ts`；命令检测 `src/auto-reply/command-detection.ts` 的 `hasControlCommand:14` / `isControlCommandMessage:57`，命令上下文 `command-turn-context.ts`，鉴权 `command-auth.ts`）。
- **Runner 不被直接调用**：auto-reply 与 gateway 都经 `runReplyAgent → runAgentTurnWithFallback` 才到 `runEmbeddedAgent`（调用点 `agent-runner-execution.ts:2561`）。`runEmbeddedAgent` 的其他独立调用方：cron（`src/cron/isolated-agent/run-executor.ts`）、talk（`src/talk/agent-consult-runtime.ts`）、commitments（`src/commitments/runtime.ts`）、hooks（`src/hooks/llm-slug-generator.ts`）。
- `runEmbeddedAttempt`（`attempt.ts:828`）内装配 sandbox/workspace、prompt、tools（`applyFinalEffectiveToolPolicy`，`effective-tool-policy.ts:58`），驱动 phase4 的 ReAct 循环。

---

## 5. 并发：run 序列化与 steer/followUp

同一会话正在跑时，新消息**不会**再起一个 `runEmbeddedAgent`，而是注入活跃 run：

- **runner lane / 队列**：`src/agents/embedded-agent-runner/runs.ts` —— `isEmbeddedAgentRunActive`（`:518`）、`queueEmbeddedAgentMessage(WithOutcome[Async])`（`:293/:306/:350`，steer/follow-up 注入）、`abortEmbeddedAgentRun`（`:450`）、`waitForEmbeddedAgentRunEnd`（`:620`）。steer/followup 决策在 `runReplyAgent` 里作出并作为 `shouldSteer`/`shouldFollowup` 传入（`get-reply-run.ts:1453-1469`）。
- **sessions SDK 写锁**（另一层，区别于 runner lane）：`runWithSessionWriteLock`（`src/agents/sessions/agent-session.ts:479`、`sdk.ts:403`）。
- **gateway 侧打断/忙检测**：`interruptSessionRunIfActive`（`src/gateway/server-methods/sessions.ts:584`，内部调 `chat.abort`）；`hasVisibleActiveSessionRun`（`session-active-runs.ts:89`，委托 `isEmbeddedAgentRunActive`）。

> 两套序列化机制要分清：**runner lane/queue**（`runs.ts`）负责"注入活跃 run"；**session 写锁**（`agents/sessions/*`）负责会话写入串行。

---

## 6. D 段：终态与两条出口

- **终态归一**：`src/agents/agent-run-terminal-outcome.ts` 的 `buildAgentRunTerminalOutcome`（`:98`）/ `mergeAgentRunTerminalOutcome`（`:196`）/ `isStickyAgentRunTerminalOutcome`（`:81`）。（根 `AGENTS.md` 规则：timeout/cancel 优先级必须走此文件，不得重推。）
- **出口①：发回平台（channel 路径）**：缓冲分发器的 `deliver` 回调（`kernel.ts:438-476`）→ `deliverInboundReplyWithMessageSendContext`（`src/channels/turn/durable-delivery.ts`）→ 插件 `message` send 适配器（phase3 §5）。载荷归一 `normalizeOutboundReplyPayload`（`src/infra/outbound/reply-payload-normalize.ts`）；durable 结果校验 `throwIfDurableInboundReplyDeliveryFailed`（`kernel.ts:24`）。
- **出口②：广播给控制面（gateway 路径）**：`broadcastChatFinal`（`chat.ts:2511`）/ `broadcastSideResult`（`:2552`）/ `broadcastChatError`（`:2575`）发 `chat` WS 事件；会话事件经 `server-session-events.ts` 的 `createTranscriptUpdateBroadcastHandler`（`:108`）/ `createLifecycleEventBroadcastHandler`（`:246`）（phase5 §5）。

---

## 7. 这条链如何贯穿五层

| 段     | 所经层        | 说明                                                                   |
| ------ | ------------- | ---------------------------------------------------------------------- |
| A 入站 | ⑤→④→③         | 平台 → channel 插件（出口层）→ core 的 turn kernel                     |
| B 入站 | ①→②→③         | 客户端 → 控制面 chat.send → core 的 auto-reply                         |
| C 处理 | ③（→④→⑤）     | auto-reply/embedded runner 在 core；调 provider 插件（④）访问 LLM（⑤） |
| D 出口 | ③→④→⑤ / ③→②→① | 发回平台经 channel 插件；广播回客户端经控制面                          |

> 这正是 README 五层脊柱的一次**动态实例**：静态分层（README/系统架构说明）+ 各层深挖（phase1-7）+ 本文的端到端时序 = 完整心智模型。

---

## 8. 关键源码索引

| 主题                | 路径                                                                                               |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| channel turn kernel | `src/channels/turn/kernel.ts:676`（`:511`/`:546`/`:413`/`:447`）                                   |
| mention 门控        | `src/channels/mention-gating.ts:194`                                                               |
| 缓冲块分发适配      | `src/auto-reply/reply/provider-dispatcher.ts:17`                                                   |
| **收束点**          | `src/auto-reply/dispatch.ts:502`（`:561`/`:629`）                                                  |
| gateway chat.send   | `src/gateway/server-methods/chat.ts:3385`、`:4223`                                                 |
| 配置化分发          | `src/auto-reply/reply/dispatch-from-config.ts:1094`                                                |
| 解析回复            | `src/auto-reply/reply/get-reply.ts:239`、`get-reply-run.ts:465`                                    |
| 命令检测/鉴权       | `src/auto-reply/command-detection.ts:14`、`command-auth.ts`                                        |
| 记忆预压缩/回写     | `src/auto-reply/reply/agent-runner-memory.ts:722`、`:1051`                                         |
| 跑 Agent            | `src/auto-reply/reply/agent-runner.ts:1144`、`agent-runner-execution.ts:1588`                      |
| Embedded Runner     | `src/agents/embedded-agent-runner/run.ts:606`、`run/attempt.ts:828`、`effective-tool-policy.ts:58` |
| run 序列化          | `src/agents/embedded-agent-runner/runs.ts:293/518`、`src/agents/sessions/agent-session.ts:479`     |
| gateway 打断/忙     | `src/gateway/server-methods/sessions.ts:584`、`session-active-runs.ts:89`                          |
| 终态归一            | `src/agents/agent-run-terminal-outcome.ts:98`                                                      |
| 出站投递            | `src/channels/turn/durable-delivery.ts`、`src/infra/outbound/reply-payload-normalize.ts`           |
| 控制面广播          | `src/gateway/server-methods/chat.ts:2511`、`server-session-events.ts:108`                          |

---

## 9. 结论

1. **两路一收束**：channel 入站（turn kernel，记录优先 + 缓冲分发）与 gateway `chat.send` 都收束到 `dispatchInboundMessage`（`dispatch.ts:502`），此后共用一条 auto-reply → embedded runner 管线。
2. **auto-reply 是编排胶水**：`dispatchReplyFromConfig → getReplyFromConfig → runPreparedReply → runReplyAgent` 负责 session 解析、命令/运行分流、记忆预压缩/回写，最终经 `runAgentTurnWithFallback` 落到 `runEmbeddedAgent`（phase4 的循环）。
3. **两套序列化**：runner lane/queue（注入活跃 run 的 steer/followUp）与 sessions 写锁分工不同，勿混。
4. **两条出口**：终态经 `deliver` 回调发回平台（channel），或经 `broadcastChatFinal`/session events 广播给控制面客户端（gateway）；可并存。
5. 本文是五层脊柱的动态实例，把 phase3（channel）/phase4（agent）/phase5（控制面）/phase6（插件）/phase7（持久化）串成一条端到端链。

_文档版本：Phase 8 — 一条消息端到端时序专题（收官/整合篇），兑现 phase4 结尾的全链路时序设想。_
