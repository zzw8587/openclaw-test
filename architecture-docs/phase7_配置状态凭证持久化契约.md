# Phase 7：配置 / 状态 / 凭证 —— 持久化契约脊柱

> 五层脊柱中 **③ Core Runtime** 的**持久化底座**。前面的 phase 反复引用"配置即契约""SQLite 优先""凭证解析"，本文把这三块讲透：`openclaw.json` 的 Schema/读写/迁移、两个 SQLite 库、Secrets/凭证的解析与存放。
>
> 所有结论以源码为准，关键路径以仓库相对路径 + 行号标注。核心目录：`src/config/`（配置）、`src/state/` + `src/plugin-state/`（状态）、`src/secrets/` + `src/agents/auth-profiles/`（凭证）。
>
> **两条硬规则贯穿全文**（见根 `AGENTS.md`）：**① 运行时只读 canonical 形状，旧/异常形状只在 `openclaw doctor --fix` 迁移；② SQLite 优先，不为运行时状态新增 JSON/JSONL sidecar。**

---

## 0. 一页速览（TL;DR）

| 维度          | 结论                                                         | 源码锚点                                                             |
| ------------- | ------------------------------------------------------------ | -------------------------------------------------------------------- |
| 配置定义      | **Zod** 定义 canonical schema，编译成 JSON Schema 供 UI      | `src/config/zod-schema.ts`（`OpenClawSchema`）                       |
| 配置类型      | 手写 TS 类型（编译期契约），顶层 `OpenClawConfig`            | `src/config/types.openclaw.ts`                                       |
| 配置读写      | JSON5 解析、原子写、last-known-good 恢复、写监听             | `src/config/io.ts:1409/2722/2859`                                    |
| 配置路径      | `~/.openclaw/openclaw.json`（可 env 覆盖）                   | `src/config/paths.ts:152`                                            |
| 配置迁移      | 运行时读 canonical；doctor 迁移旧形状                        | `src/commands/doctor/shared/legacy-config-core-migrate.ts`           |
| 状态存储      | 两个 SQLite 库 + Kysely，附加式迁移，破坏性修复 doctor-gated | `src/state/openclaw-state-db.ts:862`、`openclaw-agent-db.ts:227`     |
| 插件 KV       | 共享库的 `plugin_state_entries`，带命名空间/TTL/大小上限     | `src/plugin-state/plugin-state-store.ts:446`                         |
| 凭证契约      | `SecretRef`（env/file/exec 三源）+ 运行时快照                | `src/config/types.secrets.ts:14`、`src/secrets/runtime-state.ts:131` |
| 凭证解析      | 按 `source:provider` 批处理、并发受限                        | `src/secrets/resolve.ts:890`                                         |
| auth profiles | **SQLite-first**（per-agent 库），JSON 仅作迁移输入          | `src/agents/auth-profiles/sqlite.ts:64`                              |

一句话：**配置是 Zod 定义、JSON5 落盘、doctor 迁移的单一 canonical 契约；运行时状态一律进两个 SQLite 库（Kysely 访问）；凭证以 `SecretRef` 间接引用、运行时快照解析、auth profiles 落在 per-agent SQLite。**

---

## 1. 配置系统（`src/config/`）

### 1.1 Schema 定义与类型（双轨）

配置有**两条并行真相**，互为校验：

| 轨道                      | 用途                                 | 文件                                              |
| ------------------------- | ------------------------------------ | ------------------------------------------------- |
| **Zod schema**（运行期）  | 解析/校验 + 编译成 JSON Schema 供 UI | `src/config/zod-schema.ts` → `OpenClawSchema`     |
| **TS 类型**（编译期契约） | 代码里的静态契约                     | `src/config/types.openclaw.ts` → `OpenClawConfig` |

- `zod-schema.ts`（`import { z } from "zod"`）组合子 schema：`AgentsSchema`、`ChannelsSchema`、`ApprovalsSchema`、`ModelsConfigSchema`、`SecretsConfigSchema`、`SessionSchema` 等（`:15-34`）。敏感字段经 `.register(sensitive)`（来自 `zod-schema.sensitive.ts`）标注。子 schema 拆在 `zod-schema.core.ts` / `.agents.ts` / `.channels-config.ts` / `.session.ts` / `.approvals.ts` / `.providers-core.ts` 等。
- `types.openclaw.ts` 的 `OpenClawConfig` import 约 40 个子类型（`AgentsConfig`/`ChannelsConfig`/`SecretsConfig`/`ModelsConfig`/`GatewayConfig`…，`:4-33`）；`types.ts` 是桶 re-export。
- **JSON Schema 生成**（给 Control UI / help）：`schema-base.ts` 的 `computeBaseConfigSchemaResponse()` 把 Zod → JSON Schema，叠加 `schema.help.ts`（`FIELD_HELP`）+ `schema.labels.ts`（`FIELD_LABELS`）+ 敏感提示；`schema.ts` 的 `buildConfigSchema()`（`:568`，缓存）再合并插件/channel schema。结果类型 `ConfigSchemaResponse = { schema, uiHints, version, generatedAt }`（`:104`）；重载分类 `ConfigSchemaReloadKind = "restart"|"hot"|"none"`（`:122`）。

> **配置契约面**（改任一处要同步其余）：TS 类型（`types.*.ts`）、Zod schema、JSON schema/help/labels、version（`version.ts`）、baselines/defaults（`defaults.ts`）、生成的 channel 元数据（`bundled-channel-config-metadata.generated.ts`）。

### 1.2 读写 IO（`src/config/io.ts`）

约 2900 行的读写中枢，关键入口：

| 功能     | 符号（行）                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------- |
| IO 工厂  | `createConfigIO(...)`（`:1409`，deps `ConfigIoDeps:921`）                                               |
| 加载     | `loadConfig(...)`（`:2722`）、`getRuntimeConfig(...)`（`:2741`）                                        |
| 容错读   | `readBestEffortConfig(...)`（`:2749`）、`readBestEffortConfigSnapshot(...)`（`:2761`）                  |
| 快照读   | `readConfigFileSnapshot(...)`（`:2773`）、`readSourceConfigSnapshot()`（`:2833`）                       |
| 原子写   | `writeConfigFile(...)`（`:2859`，结果 `ConfigWriteResult = { persistedHash, persistedConfig }` `:173`） |
| 解析     | `parseConfigJson5(...)`（`:1028`）—— 文件格式是 **JSON/JSON5**                                          |
| 恢复     | `promoteConfigSnapshotToLastKnownGood`（`:2814`）/ `recoverConfigFromLastKnownGood`（`:2820`）          |
| 写监听   | `registerConfigWriteListener(...)`（`:2716`）、`clearConfigCache()`（`:2712`）                          |
| 快照哈希 | `resolveConfigSnapshotHash(...)`（`:363`）—— 热重载据此区分"进程内写"与"外部编辑"                       |

### 1.3 路径解析（`src/config/paths.ts`）

| 项           | 解析                                                                                                              | 覆盖 env               |
| ------------ | ----------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 配置文件     | `resolveCanonicalConfigPath()`（`:152`）→ `~/.openclaw/openclaw.json`（`CONFIG_FILENAME:25`）                     | `OPENCLAW_CONFIG_PATH` |
| 状态根       | `resolveStateDir()`（`:58`）→ `~/.openclaw`（`.openclaw`，`:24`）                                                 | `OPENCLAW_STATE_DIR`   |
| 凭证目录     | `resolveOAuthDir()`（`:299`）→ `<stateDir>/credentials`；`resolveOAuthPath()`（`:310`）→ `credentials/oauth.json` | `OPENCLAW_OAUTH_DIR`   |
| Gateway 端口 | `resolveGatewayPort()`（`:345`），默认 `DEFAULT_GATEWAY_PORT = 18789`（`:277`）                                   | —                      |

进程稳定绑定 `STATE_DIR`（`:145`）/ `CONFIG_PATH`（`:228`）由 `pinRuntimePaths()`（`:236`）在启动时钉死。旧路径 `clawdbot.json` / `.clawdbot` 仍被探测（仅迁移用）。

### 1.4 热重载（生效在控制面，契约在此）

配置文件变更由 Gateway 控制面监视并分派（详见 **phase5 §6**）：`config-reload.ts` 的 `startGatewayConfigReloader()`（`:113`）用 chokidar + 进程内写订阅（`subscribeToWrites:403`，靠 `lastAppliedWriteHash` 去重自写），`diffConfigPaths` → `buildGatewayReloadPlan`（区分 hot/restart/none）。运行期配置快照状态在 `runtime-snapshot.ts`（`RuntimeConfigSnapshotRefreshHandler:66`）与 `config.ts`（`getRuntimeConfigSnapshot` / `getRuntimeConfigSourceSnapshot` / `selectApplicableRuntimeConfig`）。

### 1.5 Session key 派生

- `sessions/session-key.ts`：`deriveSessionKey(scope, ctx)`（`:20`，原始桶）+ `resolveSessionKey(...)`（`:38`，canonical 解析：显式 key 直通；直接会话折叠到 agent main；群/频道 `agent:<id>:<raw>`，`:64`）。
- `sessions/paths.ts`：`resolveSessionTranscriptsDirForAgent()`（`:28`）→ `<stateDir>/agents/<agentId>/sessions`；`resolveDefaultSessionStorePath()`（`:36`）→ `sessions/sessions.json`；转录路径 `resolveSessionTranscriptPath()`（`:263`，`.jsonl`）+ 容器守卫 `resolvePathWithinSessionsDir()`（`:180`）+ `validateSessionId()`（`:65`）。

> 与 phase4 §5 呼应：session-key **派生规则**在 config，**存储/索引**是 JSONL（见 §4 的迁移债说明）。

### 1.6 Doctor 迁移（"运行时读 canonical；doctor 迁移旧形状"）

- **配置兼容迁移**：`src/commands/doctor/shared/legacy-config-core-migrate.ts` 是核心管线，调 `migrateLegacySecretRefEnvMarkers`、`applyChannelDoctorCompatibilityMigrations`、`normalizeBaseCompatibilityConfigValues`、`runPluginSetupConfigMigrations`，及 `repairNullAgentWorkspaces`（`:13`）/ `pruneBindingsForMissingAgents`（`:47`）等修复。
- **插件 doctor 契约**（`legacyConfigRules` / `normalizeCompatibilityConfig`）：注册表 `src/plugins/doctor-contract-registry.ts`；channel 适配器 `src/channels/plugins/legacy-config.ts` + `doctor-contract-api.ts`；各插件经 `extensions/<id>/doctor-contract-api.ts` 暴露。**核心/auth 修复在核心 doctor，插件自有修复在插件 doctor 契约**。
- **状态迁移**：`src/commands/doctor-state-migrations.ts` → `src/infra/state-migrations.ts`：`autoMigrateLegacyStateDir` / `autoMigrateLegacyPluginDoctorState` / `autoMigrateLegacyTaskStateSidecars` / `migrateLegacyAgentDir` / `runLegacyStateMigrations`。

---

## 2. 状态存储（`src/state/`）—— 两个 SQLite 库

均经 **Kysely** 访问（`src/infra/kysely-sync.ts`：`getNodeSqliteKysely` / `executeSqliteQuerySync`，底层 `node:sqlite` 的 `DatabaseSync`），WAL + pragma 由 `src/infra/sqlite-wal.ts` 管，文件私有权限。

### 2.1 共享状态库 —— `state/openclaw.sqlite`

`src/state/openclaw-state-db.ts`（schema 版本 `OPENCLAW_STATE_SCHEMA_VERSION = 1`，`:34`）：

- `openOpenClawStateDatabase(options)`（`:862`）：按路径缓存打开，应用 pragma（foreignKeys + `synchronous NORMAL` + busy timeout `30_000ms`，`:36`），再 `ensureSchema`（`:823`）。
- `ensureSchema()`（`:823`）应用 `OPENCLAW_STATE_SCHEMA_SQL` + **附加式**迁移 `ensureAdditiveStateColumns()`（`:665`，`ALTER TABLE ... ADD COLUMN`）+ JSON→列回填（`backfillCronJobsFromJobJson:410` 等）。注释明确：**附加在此；破坏性/改形修复归 doctor**（`:138`）。
- **破坏性修复 doctor-gated**：`assertCanonicalStateSchemaShape()`（`:248`）在遇旧 PK 时抛"run openclaw doctor --fix"；`repairOpenClawStateDatabaseSchema()`（`:275`）做复合 PK 重建；更高 `user_version` → 硬错误。
- 路径：`openclaw-state-db.paths.ts` 的 `resolveOpenClawStateSqlitePath()`（`:39`）→ `<stateRoot>/state/openclaw.sqlite`。
- 表（`openclaw-state-schema.generated.ts`，约 60 张）：`auth_profile_stores`、`agent_databases`（per-agent 库登记）、`plugin_state_entries`（**插件 KV**）、`plugin_blob_entries`、`media_blobs`、`cron_jobs`、`cron_run_logs`、`delivery_queue_entries`、`commitments`、`task_runs`、`subagent_runs`、`acp_sessions`、pairing 表、`installed_plugin_index`、`channel_ingress_events`、`state_leases`、`exec_approvals_config`、`sandbox_registry_entries`、`migration_runs` 等。Kysely 类型在 `openclaw-state-db.generated.d.ts`。

### 2.2 Per-agent 库 —— `agents/<id>/agent/openclaw-agent.sqlite`

`src/state/openclaw-agent-db.ts`（schema 版本 `= 1`，`:37`）：

- `openOpenClawAgentDatabase({agentId,...})`（`:227`）：归一 agent id、按路径缓存打开、**校验属主**（`assertExistingSchemaOwner:115` —— role 必须 `"agent"` 且 id 匹配，否则抛错）、应用 `OPENCLAW_AGENT_SCHEMA_SQL`、写 `schema_meta`（role `"agent"`）、**在共享库登记自己**（`registerAgentDatabase:187`，upsert on `(agent_id, path)`）。
- 路径：`openclaw-agent-db.paths.ts` 的 `resolveOpenClawAgentSqlitePath({agentId})`（`:20`）→ `<stateRoot>/agents/<agentId>/agent/openclaw-agent.sqlite`。
- 表（`openclaw-agent-schema.generated.ts`）：`cache_entries`、**`auth_profile_store` / `auth_profile_state`**（凭证，见 §3）、**记忆索引** `memory_index_meta` / `memory_index_sources` / `memory_index_chunks` / `memory_embedding_cache` / `memory_index_state`（呼应 phase4 §4.2）。

### 2.3 库选择规则（呼应根 AGENTS.md）

```
全局运行时状态 / 插件 KV      → 共享库 state/openclaw.sqlite
agent 级状态/缓存/记忆索引/凭证 → per-agent 库 openclaw-agent.sqlite
schema/volume/生命周期都不匹配 → 才考虑专用 SQLite 库
```

### 2.4 插件 KV（`src/plugin-state/`）

`plugin-state-store.ts` 是共享库 `plugin_state_entries` 之上的门面：

- 工厂 `createPluginStateKeyedStore<T>(pluginId, options)`（`:446`，async）/ `createPluginStateSyncKeyedStore<T>`（`:457`）；核心专用 `createCorePluginStateSyncKeyedStore`（`:468`，`core:` 前缀 id 拒绝非核心调用者，`:450`/`:461`）。
- 操作（`register`/`update`/`lookup`/`consume`/`delete`/`entries`/`clear`）校验命名空间（`NAMESPACE_PATTERN:48`）、key/命名空间字节上限（`:49-50`）、TTL、JSON 可序列化（`assertPlainJsonValue:126`，`MAX_JSON_DEPTH=64`）、64KB 值上限（`assertValueSize:200`）。命名空间是共享契约：以不同 `maxEntries`/`defaultTtlMs` 重开抛错（`assertConsistentOptions:249`）。
- SQLite 层 `plugin-state-store.sqlite.ts`（`pluginStateRegister` / `pluginStateLookup` / `sweepExpiredPluginStateEntries`）；SDK 绑定 `src/plugin-sdk/plugin-state-runtime.ts`。

---

## 3. 凭证（`src/secrets/` + `src/agents/auth-profiles/`）

### 3.1 `SecretRef` 契约（`src/config/types.secrets.ts`）

配置里**不直接存明文**，而是存 `SecretRef` 间接引用：

- `SecretRefSource = "env" | "file" | "exec"`（`:5`）；`SecretRef = { source, provider, id }`（`:14`）；`SecretInput = string | SecretRef`（`:21`）；默认 provider 别名 `"default"`（`:23`）。
- 守卫/强制：`isSecretRef`（`:54`）、`coerceSecretRef`（`:133`，处理 canonical + 旧标记 + `$NAME`/`${NAME}` 简写）、`parseEnvTemplateSecretRef`（`:85`）。
- 严格读：`resolveSecretInputString`（`:225`）返回 `{status: "available"|"configured_unavailable"|"missing"}`；`assertSecretInputResolved`（`:207`）在缺活跃运行时快照的读点抛 `UnresolvedSecretInputError`（`:183`）。
- provider 配置：`SecretProviderConfig` 联合（`:343`，env/file/exec）；`SecretsConfig`（`:348`，`{ providers, defaults, resolution }`）。
- 语法/校验共享 `src/secrets/ref-contract.ts`：`secretRefKey(ref)`（`:60`，`source:provider:id`）、`isValidSecretRef`（`:138`）、每源校验器（`isValidFileSecretRefId:97`、`isValidExecSecretRefId:133`）。

### 3.2 运行时快照（`src/secrets/runtime-state.ts`）

持有活跃 secrets 快照，供**无副作用**快速解析：

- `PreparedSecretsRuntimeSnapshot`（`:25`）= `{ sourceConfig, config, authStores[], warnings, webTools }`。
- `activateSecretsRuntimeSnapshotState(...)`（`:131`）原子设置配置快照 + auth-store 快照 + web-tools 元数据；`getActiveSecretsRuntimeSnapshot()`（`:154`，克隆）、热路径读 `getActiveSecretsRuntimeConfigSnapshot()`（`:171`）、`getLiveSecretsRuntimeAuthStores()`（`:187`）、`clearSecretsRuntimeSnapshot()`（`:200`）。
- prepare/activate 管线在 `runtime.ts` / `runtime-prepare.runtime.ts` / `runtime-config-collectors*.ts`。

### 3.3 凭证解析（`src/secrets/resolve.ts`）

`resolveSecretRefValues(refs, options)`（`:890`）：校验每个 ref、去重、**按 `source:provider` 批处理**、有界并发（`runTasksWithConcurrency`）。每源解析器：

| 源   | 解析器（行）                | 机制                                                                                                                 |
| ---- | --------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| env  | `resolveEnvRefs`（`:389`）  | 可选 allowlist                                                                                                       |
| file | `resolveFileRefs`（`:422`） | `singleValue` 或 JSON-pointer（`readJsonPointer`），安全文件读 `readSecureFile`                                      |
| exec | `resolveExecRefs`（`:697`） | spawn 命令，`protocolVersion:1` stdin/stdout JSON 协议，超时/`maxOutputBytes`、安全路径 `assertSecurePath`（`:265`） |

单 ref helper：`resolveSecretRefValue`（`:998`，in-flight 缓存）、`resolveSecretRefString`（`:1031`）。上限来自 `config.secrets.resolution`（`resolveResolutionLimits:190`）。

### 3.4 凭证存放位置

- **`~/.openclaw/credentials/`** —— channel/provider 凭证 + `oauth.json`（`resolveOAuthDir`/`resolveOAuthPath`，`paths.ts:299/310`）。
- **auth profiles 现在 SQLite-first**（per-agent 库），`auth-profiles.json` 仅作**旧/迁移输入**：
  - `auth-profiles/path-constants.ts`：`AUTH_PROFILE_FILENAME = "auth-profiles.json"`（`:2`）、`AUTH_STATE_FILENAME`（`:4`）、`LEGACY_AUTH_FILENAME = "auth.json"`（`:6`）。
  - `auth-profiles/path-resolve.ts`：旧 JSON 路径 `resolveAuthStorePath()`（`:18`）；canonical DB 展示路径 `resolveAuthStorePathForDisplay()`（`:36`）→ `resolveAuthProfileDatabasePath()`。
  - `auth-profiles/sqlite.ts`：`resolveAuthProfileDatabasePath()`（`:64`）→ agent 目录的 `openclaw-agent.sqlite`，读写 `auth_profile_store` / `auth_profile_state`。
  - 类型 `auth-profiles/types.ts`：`AuthProfileCredential = ApiKeyCredential | TokenCredential | OAuthCredential`（`:75`，`keyRef?/tokenRef?: SecretRef` 间接）；`AuthProfileStore`（`:140`）。
  - 跨 agent OAuth 刷新锁（单飞防 `refresh_token_reused`）：`<stateDir>/locks/oauth-refresh/...`。

### 3.5 env key 与 model auth

- `src/llm/env-api-keys.ts`：provider→env 映射与查找。`getApiKeyEnvVars(provider)`（`:146`，含优先级如 `ANTHROPIC_OAUTH_TOKEN` 先于 `ANTHROPIC_API_KEY`，`envMap:164`）、`getEnvApiKey`（`:220`，处理 Vertex ADC + Bedrock 凭据链）。
- `src/agents/model-auth.ts`：合并 config / env / auth profiles / 合成 provider auth 的鉴权边界。`resolveApiKeyForProvider(...)`（`:1009`）→ `ResolvedProviderAuth`（`{apiKey, source, mode, profileId?}`，含 `env-first`/`profile-first` 优先级、锁定 profile、AWS-SDK 模式）；`getApiKeyForModel`（`:1521`）、`hasRuntimeAvailableProviderAuth`（`:783`，热路径）、`resolveModelAuthMode`（`:1379`）。呼应 phase4 §2.6。

---

## 4. 存储策略与用户态路径

### 4.1 存储策略（根 `AGENTS.md`）

- **SQLite only**：不为 OpenClaw 自有运行时状态/缓存/队列/注册表/索引/游标/检查点/插件 scratch 新增 JSON/JSONL/TXT/sidecar。
- **Kysely only**：SQLite 运行时访问用 Kysely，不用裸 SQL 串 —— 除 schema DDL、迁移、低层 bootstrap、少数正当 primitive（观察：`openclaw-state-db.ts` DDL/PRAGMA/回填用裸 SQL，行操作用 Kysely）。
- **迁移 database-first / doctor 拥有**：运行时只读写 canonical store 与 canonical 配置形状；旧文件 store / sidecar / alias / 兜底读只在 `openclaw doctor --fix` 里；持久用户态单一迁移 owner（无 dual-write / read-through 兜底）。
- **缓存/瞬态**无 compat 迁移（除非引用已发布用户契约），优先 delete/drop/rebuild。
- **文件存储必须是命名产品工件**（import/export、用户附件、日志、备份、外部工具契约），否则归 SQLite。
- **已知 JSONL 例外（迁移债）**：会话转录存为 `.jsonl`（`sessions/paths.ts` 的 `resolveSessionTranscriptPath` + `sessions/transcript-jsonl.ts`），旧 `sessions.json` 会话 store 仍在 —— 这是对 SQLite-only 默认的公开保留项 / 迁移债（AGENTS.md 明确称"migration debt"，呼应 phase4 §5.2 的更正）。

### 4.2 用户态路径速查

| 路径                                                                         | 用途                                      |
| ---------------------------------------------------------------------------- | ----------------------------------------- |
| `~/.openclaw/openclaw.json`                                                  | 主配置（override `OPENCLAW_CONFIG_PATH`） |
| `~/.openclaw`（状态根）                                                      | override `OPENCLAW_STATE_DIR`             |
| `~/.openclaw/workspace`                                                      | Agent 工作区                              |
| `~/.openclaw/credentials/`（+ `oauth.json`）                                 | 凭证（override `OPENCLAW_OAUTH_DIR`）     |
| `~/.openclaw/state/openclaw.sqlite`                                          | 共享状态库                                |
| `~/.openclaw/agents/<id>/agent/openclaw-agent.sqlite`                        | per-agent 库（凭证 + 记忆索引 + 缓存）    |
| `~/.openclaw/agents/<id>/sessions/`（`sessions.json` + `<sessionId>.jsonl`） | 会话索引 + 转录（迁移债）                 |
| `~/.openclaw/locks/oauth-refresh/`                                           | OAuth 刷新锁                              |
| `/tmp/openclaw/`                                                             | 运行时日志                                |

---

## 5. 关键源码索引

| 主题               | 路径                                                                               |
| ------------------ | ---------------------------------------------------------------------------------- |
| 配置 Zod schema    | `src/config/zod-schema.ts`（`OpenClawSchema`）                                     |
| 配置 TS 类型       | `src/config/types.openclaw.ts`（`OpenClawConfig`）、`types.ts`                     |
| JSON schema 构建   | `src/config/schema.ts:568`、`schema-base.ts`                                       |
| 配置 IO            | `src/config/io.ts:1409/2722/2859/2716`                                             |
| 配置路径           | `src/config/paths.ts:58/152/299`                                                   |
| 热重载（控制面）   | `src/gateway/config-reload.ts:113`（详见 phase5 §6）                               |
| session key / 路径 | `src/config/sessions/session-key.ts:38`、`paths.ts:263`                            |
| doctor 配置迁移    | `src/commands/doctor/shared/legacy-config-core-migrate.ts`                         |
| doctor 状态迁移    | `src/commands/doctor-state-migrations.ts` → `src/infra/state-migrations.ts`        |
| 共享状态库         | `src/state/openclaw-state-db.ts:862/665/275`、`openclaw-state-schema.generated.ts` |
| per-agent 库       | `src/state/openclaw-agent-db.ts:227/187`、`openclaw-agent-schema.generated.ts`     |
| DB 路径            | `openclaw-state-db.paths.ts:39`、`openclaw-agent-db.paths.ts:20`                   |
| Kysely / WAL       | `src/infra/kysely-sync.ts`、`sqlite-wal.ts`                                        |
| 插件 KV            | `src/plugin-state/plugin-state-store.ts:446`、`plugin-state-store.sqlite.ts`       |
| SecretRef          | `src/config/types.secrets.ts:14`、`src/secrets/ref-contract.ts:60`                 |
| secrets 运行时快照 | `src/secrets/runtime-state.ts:131`                                                 |
| secret 解析        | `src/secrets/resolve.ts:890`                                                       |
| env key            | `src/llm/env-api-keys.ts:220`                                                      |
| model auth         | `src/agents/model-auth.ts:1009`                                                    |
| auth profile 存储  | `src/agents/auth-profiles/{sqlite.ts:64,path-resolve.ts,types.ts:140}`             |

---

## 6. 结论

1. **配置双轨单一 canonical**：Zod（运行期）+ TS 类型（编译期）互校，JSON5 落盘、原子写、last-known-good 恢复；改配置面需同步 schema/help/types/defaults/version。
2. **运行时只读 canonical，doctor 迁移旧形状**：核心 doctor 修核心/auth，插件 doctor 契约修插件自有配置；状态迁移集中在 `infra/state-migrations.ts`。
3. **SQLite 优先、双库分工**：共享库存全局状态 + 插件 KV，per-agent 库存 agent 状态/缓存/记忆索引/凭证；Kysely 访问，附加式迁移，破坏性修复 doctor-gated。
4. **凭证间接化**：配置存 `SecretRef`（env/file/exec）而非明文，运行时快照无副作用解析；auth profiles 已 SQLite-first，JSON 仅迁移输入。
5. **已知迁移债**：会话转录 JSONL + `sessions.json` 是对 SQLite-only 的公开保留项（呼应 phase4 §5.2）。

_文档版本：Phase 7 — 配置/状态/凭证持久化契约专题；是五层脊柱 ③ Core Runtime 的持久化底座，被 phase4/phase5/phase6 反复引用。_
