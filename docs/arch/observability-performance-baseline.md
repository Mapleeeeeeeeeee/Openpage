# Architecture: 可觀測性、稽核與效能基準

## 實作以既有交易邊界為核心，不新增第二套一致性機制

本功能在現有 MVC、Repository、SQLite 與 filesystem mutation coordinator 上增加四個邊界：application-owned structured logger、顯式 Audit input、獨立 Prometheus registry，以及只用於 benchmark 的 process control。成功 Audit 與產品 metadata 在同一個 `SqliteSiteRepository` immediate transaction 寫入；失敗與拒絕事件由統一 completion observer 以 best effort 寫入，避免 Controller 與 Service 各寫一次。`AsyncLocalStorage` 只傳遞 operation correlation，不取代 Repository method 所需且已驗證的 Audit input。

Audit 查詢使用 SQLite 保存的 10 分鐘 snapshot lease。Cleanup 將 pending state 寫入資料庫後才等待 lease，等待期間不持有 SQLite transaction，也不取得 `DataMutationCoordinator`。Metrics 使用 `prom-client@15.1.3` 的 application-local `Registry`，不碰 global registry，也不呼叫 `collectDefaultMetrics()`。效能 harness 啟動 built Server 與 installed-shape CLI，透過 IPC 收集 child diagnostics；產品 HTTP route 不加入 benchmark 控制能力。

## Files to Create / Modify

### 新建

| File | Purpose |
|---|---|
| `migrations/005-audit-events.sql` | 建立 Audit event、snapshot lease、cleanup state、索引與資料庫 constraints。 |
| `packages/contracts/src/audit-contracts.ts` | 定義 Audit action、actor、outcome、filter、page 與 cursor response schema。 |
| `packages/contracts/test/audit-contracts.test.ts` | 驗證 Audit schema、filter、metadata與 page response邊界。 |
| `apps/server/src/observability/operation-context.ts` | 以 `AsyncLocalStorage` 保存 operation、correlation、request 與 actor context。 |
| `apps/server/src/observability/operation-context.test.ts` | 驗證平行、nested與缺少 context的行為。 |
| `apps/server/src/observability/structured-logger.ts` | 輸出固定 schema 單行 JSON，分流 stdout／stderr 並清理 cause chain。 |
| `apps/server/src/observability/structured-logger.test.ts` | 驗證單行 JSON、logger-owned RFC3339毫秒timestamp、caller注入拒絕、path替換、cause上限與 fallback輸出。 |
| `apps/server/src/observability/error-classification.ts` | 將 client error、infra error與 lifecycle failure映射為 level、component、event、retryable。 |
| `apps/server/src/observability/error-classification.test.ts` | 逐列驗證 operational classification決策表。 |
| `apps/server/src/observability/request-observer.ts` | 建立 HTTP operation context、收集結果，且每個 request 只寫一筆 completion log。 |
| `apps/server/src/observability/request-observer.test.ts` | 驗證 response、error與 abort競態只完成一次。 |
| `apps/server/src/observability/metrics.ts` | 擁有 custom `Registry`、全部 metric instruments 與受控 label API。 |
| `apps/server/src/observability/metrics.test.ts` | 驗證名稱、labels、Registry隔離與 disabled no-op。 |
| `apps/server/src/observability/process-sampler.ts` | 量測 RSS、heap、CPU、event-loop lag與固定 10／60 秒 CPU window。 |
| `apps/server/src/observability/process-sampler.test.ts` | 以 fake clock及手算 deltas驗證 window與 availability。 |
| `apps/server/src/observability/metrics-server.ts` | 提供只接受 `GET /metrics` 的 loopback Node HTTP listener。 |
| `apps/server/src/repositories/audit-repository.ts` | 驗證並寫入 Audit、查詢 snapshot page、管理 lease 與執行 cleanup。 |
| `apps/server/test/repositories/audit-repository.test.ts` | 以真 SQLite驗證 insert、query、lease、cleanup state與 constraints。 |
| `apps/server/src/services/audit-attempt-observer.ts` | 集中處理沒有資料變更的 rejected／failed best-effort Audit。 |
| `apps/server/src/services/audit-attempt-observer.test.ts` | 驗證 record-once、原錯誤保留與 Audit failure fallback。 |
| `apps/server/src/services/audit-cleanup-scheduler.ts` | 啟動時與每 30 分鐘觸發 cleanup，恢復 crash 遺留的 pending state。 |
| `apps/server/src/services/audit-cleanup-scheduler.test.ts` | 以 fake timer驗證 non-overlap、lease等待、retry與 stop。 |
| `apps/server/src/services/audit-query-service.ts` | 驗證 filter、建立或延續 snapshot，回傳單頁結果與 cursor。 |
| `apps/server/src/services/audit-query-service.test.ts` | 驗證 default 100、max 500、cursor expiry與503 details。 |
| `apps/server/test/integration/audit-journeys.test.ts` | 驗證 Audit 交易、失敗政策、System Demo 與 delete 後保留的因果鏈。 |
| `apps/server/test/integration/audit-snapshot-cleanup.test.ts` | 以 controlled clock驗證 cutoff毫秒邊界、deletedCount、cleanup不自產Audit、10分鐘lease、≤40分鐘上界與 concurrency。 |
| `apps/server/test/integration/demo-audit-failure.test.ts` | 專測 anonymous對System Demo immutable操作的 Audit insert failure不改409、request ID、log與metric。 |
| `apps/server/test/integration/observability-journeys.test.ts` | 以真 HTTP／SQLite／filesystem 驗證 log correlation、redaction 與 metrics。 |
| `apps/server/src/controllers/artifact-controller.test.ts` | 驗證 Artifact GET／HEAD成功與錯誤 response都有 `X-Request-Id`。 |
| `apps/cli/src/commands/audit-options.ts` | 解析 `--since`、`--action`、`--resource`、`--outcome`、`--limit`、`--cursor`。 |
| `apps/cli/src/commands/audit-options.test.ts` | 以 fixed clock驗證 duration與選項邊界。 |
| `scripts/performance/schema.ts` | 定義 strict result、baseline、profile 與 comparator schema。 |
| `scripts/performance/profiles.ts` | 固定 quick／full version 1 workload、warmup、samples 與 timeout。 |
| `scripts/performance/process-harness.ts` | 啟動、監控與清理 built Server／CLI child processes及 isolated ports。 |
| `scripts/performance/benchmark-child.ts` | 在 child process 內組合真 Server並經 IPC 回報 event-loop與 final resource usage。 |
| `scripts/performance/resource-sampler.ts` | 實作 portable RSS／CPU／disk與平台特定 fd adapters。 |
| `scripts/performance/workloads.ts` | 執行 deploy、Artifact readers、retention sweep與 read soak。 |
| `scripts/performance/comparator.ts` | 依 fingerprint、profile identity與 20%方向規則產生 warning／incomparable。 |
| `scripts/performance/report.ts` | 原子寫入 raw JSON 與衍生 Markdown。 |
| `scripts/performance/run.ts` | `perf:quick`／`perf:full` 入口與 process-wide cleanup。 |
| `scripts/performance/update-baseline.ts` | 驗證 latest result後原子產生 tracked JSON與Markdown baseline。 |
| `scripts/performance/verify-full.ts` | 執行且獨立驗證 exact full-v1、5分鐘 soak、cleanup與hard gates，供完成／release／scheduled CI使用。 |
| `scripts/test/performance-schema.test.ts` | 驗證 strict schema、fingerprint、comparator與 atomic baseline update。 |
| `scripts/test/performance-harness.test.ts` | 以縮小 profile 驗證真 process、IPC、resource unavailable與 cleanup。 |
| `scripts/test/performance-verify-full.test.ts` | 以 fixture result驗證full workload缺漏、soak時長、hard gate、warning-only與deterministic comparison規則。 |
| `scripts/observability-acceptance.sh` | 啟動真 built Server並以 curl驗證 metrics disabled／enabled、loopback內容與 port collision cleanup。 |

### 修改

| File | Change |
|---|---|
| `package.json` | 加入 `perf:quick`、`perf:full`、`perf:full:verify`、`perf:baseline:update`，並將performance schema／verifier UT接入`test:scripts`；full executable gate不接入 root `test`。 |
| `pnpm-lock.yaml` | 鎖定 Server 新依賴 `prom-client@15.1.3`。 |
| `apps/server/package.json` | 加入 `prom-client@15.1.3`。 |
| `packages/contracts/src/error-contracts.ts` | 增加 `AUDIT_QUERY_TEMPORARILY_UNAVAILABLE`。 |
| `packages/contracts/src/route-contracts.ts` | 讓 JSON route contract支援 `querystring`，加入 `listAuditEvents`。 |
| `packages/contracts/src/index.ts` | 匯出 Audit schemas、types 與 route contract。 |
| `packages/contracts/test/route-contracts.test.ts` | 驗證 querystring、503 mapping與 operation uniqueness。 |
| `packages/contracts/test/error-contracts.test.ts` | 驗證新 error code的固定 response schema。 |
| `apps/server/src/config.ts` | 只解析 metrics listener與 `AUDIT_RETENTION_DAYS`；啟用 metrics時驗證三個 listener ports不衝突。 |
| `apps/server/src/config.test.ts` | 覆蓋 `METRICS_ENABLED` 精確 boolean、Audit retention邊界，並確認不存在 production cleanup interval環境設定。 |
| `apps/server/src/app.ts` | 組合 logger、context、Audit、metrics、sampler與 cleanup scheduler，定義 start／close ordering。 |
| `apps/server/src/app.test.ts` | 覆蓋 metrics bind failure、partial start、idempotent close與 timer cleanup。 |
| `apps/server/src/main.ts` | 在 `loadConfig()` 前建立 bootstrap logger，signal與 fatal path沿用同一 JSON schema。 |
| `apps/server/src/controllers/site-controller.ts` | 註冊 request observer、Audit query route與 route-level Audit intent；所有 Management response加 `X-Request-Id`；移除 raw Fastify request logging。 |
| `apps/server/src/controllers/site-controller.test.ts` | 驗證 completion只記一次、expected error level、query parsing、安全 response與成功／錯誤 request ID header。 |
| `apps/server/src/controllers/artifact-controller.ts` | 加入固定 Artifact operation metadata、request observer、`X-Request-Id`與 bytes served量測。 |
| `apps/server/src/repositories/site-repository.ts` | 所有 metadata mutation要求顯式 `AuditSuccessInput`；在現有 immediate transaction insert Audit。 |
| `apps/server/test/repositories/site-repository.test.ts` | 驗證 mutation與 Audit同 commit／rollback、expire batch atomicity及 UTF-8 4 KiB constraint。 |
| `apps/server/src/services/publishing-service.ts` | 建立 validated success Audit input，並將 storage、coordinator與 metric observer注入。 |
| `apps/server/src/services/site-retention-service.ts` | 建立 retention／restore／delete／expire／purge Audit input與 lifecycle operational events。 |
| `apps/server/src/services/site-retention-service.test.ts` | 驗證 automatic expire／purge success與failed Audit、batch rollback及 cleanup failure不誤記purge failed。 |
| `apps/server/src/services/demo-seed.ts` | seed／update顯式提供 system Audit；unchanged不產生 Audit。 |
| `apps/server/src/services/retention-scheduler.ts` | 透過 observer記錄 last run、last success、consecutive failures與固定 job context。 |
| `apps/server/src/services/data-mutation-coordinator.ts` | 在唯一 queue邊界量測 depth與 wait duration。 |
| `apps/server/src/storage/artifact-storage.ts` | 在 prepare／promote／remove／reconcile邊界記 duration與 failure，不記 path或filename。 |
| `apps/server/test/integration/publishing-compensation.test.ts` | 增加 Audit insert failure後 metadata與 filesystem都回復原狀的案例。 |
| `apps/server/test/integration/retention-concurrency.test.ts` | 驗證 expire逐 Site Audit整批原子、cleanup等待時不占 transaction／coordinator。 |
| `apps/server/test/integration/demo-seed-lifecycle.test.ts` | 驗證 seed／update Audit與 unchanged不記錄。 |
| `apps/server/src/openapi/openapi-document.test.ts` | 驗證 Audit query出現在 OpenAPI 3.1且 response schema完整。 |
| `openapi/openapi.json` | 由 `pnpm api:generate` 更新，不手改。 |
| `packages/api-client/src/generated/page-api.ts` | 由 Orval更新 `listAuditEvents`，不手改。 |
| `apps/cli/src/api/page-api.ts` | 在 `PageApi` 加入單頁 Audit query；從所有 Management response header保存 request ID；保留 server 503 → exit 7。 |
| `apps/cli/src/commands/command-handlers.ts` | 加入 `auditList` handler，只請求與 render一頁。 |
| `apps/cli/src/cli.ts` | 加入 `page audit list` grammar與 filters。 |
| `apps/cli/src/output/renderer.ts` | 加入固定 human columns與 JSON `{events,nextCursor}` document。 |
| `apps/cli/src/cli-error.ts` | 讓 server-originated `CliError`攜帶 validated request ID，不改 ErrorResponse contract。 |
| `apps/cli/src/commands/command-handlers.test.ts` | 驗證 filters透傳、單頁、不自動 retry／paginate。 |
| `apps/cli/src/api/page-api.test.ts` | 驗證 cursor encoding、503 details與 malformed response。 |
| `apps/cli/src/output/renderer.test.ts` | 驗證空列表、next cursor與單一 JSON document。 |
| `apps/cli/test/cli.test.ts` | 驗證 Audit command grammar、limit邊界、互斥 output mode與 exit 7。 |
| `apps/cli/test/real-journeys.test.ts` | 以真 Management response驗證 request ID在human／JSON server error輸出。 |
| `apps/cli/test/artifact-memory.test.ts` | 加入支援平台的 fd前後差值與 residue hard assertion，保留128 MiB／64 MiB RSS gate。 |
| `scripts/cli-acceptance.mjs` | 以 installed-shape CLI走 Audit list與 cleanup-pending 503。 |
| `scripts/acceptance.sh` | 在既有 backend journey後呼叫 `scripts/observability-acceptance.sh`。 |
| `tsconfig.scripts.json` | 納入 performance scripts需要的 workspace path aliases。 |
| `.gitignore` | 忽略 `performance-results/`，保留 `performance-baselines/` tracked。 |

`docs/performance/<name>.md` 與 `performance-baselines/<name>.json` 只由 baseline update command建立；本功能不預先提交沒有實測來源的數值。

## Responsibility Map

| 元件 | 層級 | 負責 | 不碰 |
|---|---|---|---|
| `OperationContextStore` | Infra | 建立與傳遞 operation、correlation、request、actor | 產生 Audit row、決定 client error |
| `StructuredLogger` | Infra | 固定 schema、level routing、redaction、cause serialization | request body、raw Fastify request、file rotation |
| `RequestObserver` | Controller infra | request lifecycle、單次 completion、HTTP metrics、failure Audit觸發 | SQL、產品 mutation、stack回傳 |
| `AuditAttemptObserver` | Service | rejected／failed且無資料變更時 best-effort insert與 write-failure fallback | 成功 Audit、產品 transaction |
| `AuditQueryService` | Service | filter、cursor與 snapshot query流程 | SQL細節、CLI rendering |
| `AuditCleanupCoordinator` | Service | startup／固定30分鐘 trigger、lease completion／expiry wakeup、non-overlap、狀態 metrics | 在等待 lease時持鎖、刪產品資料 |
| `SqliteAuditRepository` | Repository | schema-safe insert、snapshot lease、page query、cleanup state與 delete | HTTP status、log文案、filesystem |
| `SqliteSiteRepository` | Repository | 在既有 immediate transaction內 commit mutation＋success Audit | 從 ALS暗取 Audit、transaction內 `await` |
| `Metrics` | Infra | application-local Registry與受控 instrument API | global Registry、default collectors、任意 label |
| `MetricsServer` | Infra | loopback bind與 `/metrics` exposition | Management／Artifact route、authentication |
| `ProcessSampler` | Infra | process與 event-loop sampling、10／60秒 CPU window | benchmark baseline比較 |
| `PerformanceHarness` | Script | built process、workload、portable量測、cleanup與 report | 產品 route、production tuning |
| `Comparator` | Script | schema、fingerprint與方向性 20%比較 | 將 warning變成 root hard gate |
| CLI Audit command | CLI | 解析選項、呼叫一頁、human／JSON輸出 | 自動翻頁、自動重試、延長 lease |

## Interface Design

### Operation context保持固定 operation並顯式建立新 correlation

```ts
export type ActorContext =
  | { type: "anonymous"; id: null }
  | { type: "system"; id: null };

export type OperationContext = {
  operation: string;
  correlationId: string;
  requestId: string | null;
  actor: ActorContext;
};

export interface OperationContextStore {
  run<T>(context: OperationContext, work: () => T): T;
  require(): OperationContext;
  current(): OperationContext | null;
}

export function createHttpOperationContext(input: {
  operation: string;
  requestId: string;
}): OperationContext;

export function createSystemOperationContext(operation: string): OperationContext;
```

HTTP hook以 route contract的固定 `operationId` 建立一次 UUID correlation。Publishing、storage、database與 completion logger透過 store讀取同一 context；Repository仍從 method argument取得 `AuditSuccessInput`。Scheduler每一輪建立一個 job context；需要逐 Site Audit時，每筆 row保存相同 job correlation，resource ID不同。

### Structured logger不接受 raw error文字或任意 measurement key

```ts
import type { ErrorCode } from "@static-html-publishing/contracts";

export type LogLevel = "debug" | "info" | "warn" | "error" | "fatal";
export type Component =
  | "application" | "http" | "publishing" | "artifact" | "storage"
  | "database" | "retention" | "scheduler" | "audit" | "metrics" | "cli";

export type OperationalEventName =
  | "request.completed" | "request.aborted" | "site.created"
  | "deployment.published" | "deployment.publish.failed"
  | "deployment.rolled_back" | "retention.changed" | "site.expired"
  | "site.restored" | "site.purged" | "site.deleted"
  | "storage.cleanup.failed" | "storage.reconcile.failed"
  | "audit.write.failed" | "audit.cleanup.completed"
  | "audit.cleanup.failed" | "scheduler.run.failed" | "application.start.failed";

export type SafeDiagnosticCode =
  | "EXPECTED_DOMAIN_REJECTION" | "UPLOAD_POLICY_REJECTION"
  | "SQLITE_BUSY" | "SQLITE_OPERATION_FAILED" | "FILESYSTEM_OPERATION_FAILED"
  | "AUDIT_WRITE_FAILED" | "CLEANUP_FAILED" | "RECONCILE_FAILED"
  | "REQUEST_ABORTED" | "STARTUP_FAILED" | "UNEXPECTED_FAILURE";

export type SanitizedStackFrame = {
  file: string;
  line: number | null;
  column: number | null;
};

export type SanitizedError = {
  className: string;
  systemCode: string | null; // errno或SQLite code
  frames: readonly SanitizedStackFrame[];
  cause: SanitizedError | null;
  aggregate: readonly SanitizedError[];
  truncated: boolean;
};

export type OperationalMeasurements = {
  queueDepth: number | null;
  deletedCount: number | null;
  bytes: number | null;
  fileCount: number | null;
  retryAfterMs: number | null;
  consecutiveFailures: number | null;
};

export type Rfc3339UtcMilliseconds = string & {
  readonly __rfc3339UtcMilliseconds: unique symbol;
};

export type OperationalEvent = {
  timestamp: Rfc3339UtcMilliseconds;
  level: LogLevel;
  component: Component;
  event: OperationalEventName;
  diagnostic: SafeDiagnosticCode | null;
  retryable: boolean;
  operation: string;
  correlationId: string;
  requestId: string | null;
  outcome: "succeeded" | "rejected" | "failed";
  durationMs: number | null;
  errorCode: ErrorCode | null;
  statusClass: "2xx" | "3xx" | "4xx" | "5xx" | null;
  method: "GET" | "HEAD" | "POST" | "PATCH" | "DELETE" | null;
  siteId: string | null;
  deploymentId: string | null;
  error: SanitizedError | null;
  measurements: OperationalMeasurements;
};

export type OperationalEventInput = Omit<OperationalEvent, "timestamp">;

export interface StructuredLogger {
  write(event: OperationalEventInput): void;
  dispose?(): void;
}
```

Logger不保存 raw `Error.message`，也不保存 stack第一行，因為兩者可能包含 filename、Site name／label、token、body或絕對路徑。`diagnostic`只接受上列 enum；人類可讀文字由 logger內的 static template map依 enum產生，呼叫端不能傳 message。`sanitizeError(error, roots)`只保留 Error class、errno／SQLite code，以及從第二行起 parse出的 stack frames。Class name只接受已知 built-in／application error classes；其他值寫成 `Error`。System code只從辨識過的 Node errno或SQLite error property取值，且需符合 `[A-Z0-9_]{1,64}`，否則為 `null`。已知 path prefix先按長度由長到短替換成 `$APP_DATA_DIR`、`$APP_ROOT`；其他絕對路徑只保留 package與 basename，不保留 query、URL或原字串。

Cause chain最多 5 層，遇到 cycle即停止並設 `truncated=true`。每個 `AggregateError`最多保存前10個 sanitized child，巢狀 aggregate仍受同一 5 層總深度限制；超出時只設 `truncated`，不記 raw error。`measurements`是固定欄位且未使用值一律為 `null`，不接受 `Record`或 caller自訂 key。同步 write失敗或stream發出非同步`error`時，logger最多向stderr寫一次固定fallback；stderr也失敗時停止輸出，不遞迴也不讓`error`成為未處理事件。共用stream只安裝一個`error` listener，logger結束使用後以`dispose()`解除。

`StructuredLogger`擁有 injected `clock.now(): Date`，每次 `write()` emit前只呼叫一次並以 `toISOString()`產生 `YYYY-MM-DDTHH:mm:ss.sssZ`。Caller型別沒有 `timestamp`，runtime strict validator也拒絕帶 timestamp的 raw object，因此不能覆寫、預算或沿用舊時間。Bootstrap在 `loadConfig()`前建立同一 logger implementation，只注入已知 `$APP_ROOT`與 system clock；config完成後建立帶 `$APP_DATA_DIR`的 child sanitizer，但 timestamp格式不變。UT用 fixed clock逐 byte驗證 production與bootstrap行，並驗證非法日期、非毫秒格式及 caller注入 timestamp都不會成為輸出 event。

`RequestObservationState` 在 request scope保存 start time、classification與 `completionWritten`。`onResponse`與 `onRequestAbort` 都呼叫同一個 compare-and-set `completeOnce()`；`onError`只保存 sanitized cause與分類，不輸出第二筆 completion。Fastify建立時設定 `logger: false` 與 `disableRequestLogging: true`，不產生 raw URL／header logs。

### Request ID走header，不改公開ErrorResponse schema

Management與Artifact Fastify都在最早的 request hook取得 `request.id`，並在所有成功與錯誤 response設定：

```http
X-Request-Id: <fastify-request-id>
```

Header值由 Server產生；不採信 client傳入的同名 header。`ErrorResponse`仍只有既有的 `error.code`、`error.message`與`error.details`，contracts schema不加 request ID。Generated Orval transport已回傳原始 `Response`，`PageApiClient`在 parse body前讀 header並回傳：

```ts
export type PageApiResult<T> = { data: T; requestId: string };

export interface PageApi {
  listAuditEvents(filter: AuditListFilter): Promise<PageApiResult<AuditPage>>;
  // 所有其他Management methods同樣回PageApiResult<T>
}

export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly exitCode: number;
  readonly details: Readonly<Record<string, string | number>>;
  readonly requestId: string | null;
}
```

`PageApiClient`要求 header為去除前後空白後的非空 visible ASCII且不超過128 bytes；缺少或非法 header視為 malformed server response。成功 command handler只使用 `data`；server error建立 `CliError.requestId`。Human error在既有錯誤文案後另列 `Request ID: <id>`；JSON error維持一份 document，將 request ID加入 CLI輸出的 `error.details.requestId`。沒有到達 Server的 local error使用 `requestId=null`且不顯示該列。Cleanup pending 503同時保留 `retryAfterMs`與 request ID，exit code仍為7。

### Audit input以 action與outcome雙重 discriminant限制 metadata

```ts
export type AuditOutcome = "succeeded" | "rejected" | "failed";

export type AuditIdentity = {
  occurredAt: number; // UTC epoch milliseconds
  requestId: string | null;
  correlationId: string;
  actor: ActorContext;
};

export type AuditSuccessMetadataByAction = {
  "site.created": { siteId: string; deploymentId: string; version: number; isSystem: boolean };
  "deployment.published": { siteId: string; deploymentId: string; version: number; expectedActiveDeploymentId: string; actualActiveDeploymentId: string; isSystem: boolean };
  "deployment.rolled_back": { siteId: string; deploymentId: string; expectedActiveDeploymentId: string; actualActiveDeploymentId: string; isSystem: boolean };
  "retention.changed": { siteId: string; retentionDays: number | null; isSystem: boolean };
  "site.restored": { siteId: string; retentionDays: number; isSystem: boolean };
  "site.expired": { siteId: string; retentionDays: number; isSystem: boolean };
  "site.purged": { siteId: string; isSystem: boolean };
  "site.deleted": { siteId: string; isSystem: boolean };
  "system_demo.seeded": { siteId: string; deploymentId: string; version: number; isSystem: true };
  "system_demo.updated": { siteId: string; deploymentId: string; version: number; isSystem: true };
};

export type AuditAttemptMetadataByAction = {
  "site.created": { siteId: string | null; isSystem: false };
  "deployment.published": { siteId: string; expectedActiveDeploymentId: string | null; actualActiveDeploymentId: string | null; isSystem: boolean };
  "deployment.rolled_back": { siteId: string; deploymentId: string | null; expectedActiveDeploymentId: string | null; actualActiveDeploymentId: string | null; isSystem: boolean };
  "retention.changed": { siteId: string; retentionDays: number | null; isSystem: boolean };
  "site.restored": { siteId: string; isSystem: boolean };
  "site.expired": { siteId: string; retentionDays: number; isSystem: boolean };
  "site.purged": { siteId: string; isSystem: boolean };
  "site.deleted": { siteId: string; isSystem: boolean };
  "system_demo.seeded": { siteId: string; isSystem: true };
  "system_demo.updated": { siteId: string; isSystem: true };
};

export type AuditAction = keyof AuditSuccessMetadataByAction;
type AuditResourceId<A extends AuditAction> = A extends "site.created" ? string | null : string;

export type AuditSuccessInput = {
  [A in AuditAction]: AuditIdentity & {
    action: A; outcome: "succeeded"; errorCode: null;
    resourceType: "site"; resourceId: Exclude<AuditResourceId<A>, null>;
    metadata: AuditSuccessMetadataByAction[A];
  }
}[AuditAction];

export type AuditAttemptInput = {
  [A in AuditAction]: AuditIdentity & (
    | { action: A; outcome: "rejected"; errorCode: ErrorCode;
        resourceType: "site"; resourceId: AuditResourceId<A>;
        metadata: AuditAttemptMetadataByAction[A] }
    | { action: A; outcome: "failed"; errorCode: ErrorCode;
        resourceType: "site"; resourceId: AuditResourceId<A>;
        metadata: AuditAttemptMetadataByAction[A] }
  )
}[AuditAction];

export type AuditInput = AuditSuccessInput | AuditAttemptInput;

export interface AuditWriter {
  insertSuccess(input: AuditSuccessInput): void;
  insertAttempt(input: AuditAttemptInput): void;
}
```

`AuditInput.errorCode`的完整型別是 `ErrorCode | null`：success固定 `null`，rejected／failed固定 contracts `ErrorCode`，未預期 failure使用 `INTERNAL_ERROR`。`AuditAttemptObserver.recordOnce(token, input)`是 rejected／failed insert的唯一入口。HTTP request建立一個 `AuditAttemptToken`，error boundary只分類錯誤，completion observer再呼叫一次 `recordOnce`；automatic lifecycle也在 job wrapper建立 token並經同一入口。Service與Controller都不直接 `insertAttempt()`。Controller只建立不含 body／filename的安全 Audit intent，Service成功回傳後標記 `mutationCommitted`；若 response serialization之後失敗，既有 success Audit仍是唯一 Audit event，不再補一筆 failed event。

Constructors／factory functions以 Zod strict schema驗證 metadata，再用 `Buffer.byteLength(json, "utf8") <= 4096` 驗證 UTF-8 bytes。`SqliteSiteRepository` mutation signatures改為 required input；例如：

```ts
createWithInitialDeployment(input: CreateSiteRecord, audit: AuditSuccessInput): SiteDetail;
addAndActivateDeployment(input: AddDeploymentRecord, audit: AuditSuccessInput): DeploymentMutationResult;
activateDeployment(input: ActivateDeploymentRecord, audit: AuditSuccessInput): ActiveMutationResult;
updateRetention(input: UpdateRetentionRecord, audit: AuditSuccessInput): ActiveMutationResult;
restore(input: RestoreRecord, audit: AuditSuccessInput): RestoreResult;
expireDueSites(input: { expiredAt: string; purgeAfter: string; audit: AuditIdentity }): number;
deleteExpiredIfDue(input: DeleteExpiredRecord & { audit: AuditSuccessInput }): boolean;
delete(input: DeleteSiteRecord & { audit: AuditSuccessInput }): DeleteSiteResult;
```

每個 method在進 transaction前完整驗證 Audit input。Transaction callback保持同步，不在 SQLite transaction內 `await`。若 mutation回傳 `missing`、`system`、`conflict` 等未變更結果，就不寫 success Audit；統一 completion observer依 route Audit intent寫一次 rejected event。

Automatic expire先以 read query取得本輪 due Site IDs作為 attempt intents，再由 `expireDueSites`在同一 immediate transaction重新檢查 due條件、逐 Site update並 insert success Audit；任一 mutation或 Audit insert失敗時整批 rollback，Service在 transaction外對原候選逐筆 best-effort寫 `site.expired` failed Audit。Purge沿用既有 candidate list；metadata delete commit前失敗時在 transaction外寫 `site.purged` failed Audit。Delete commit後的 filesystem remove失敗代表 purge已成功，只記 cleanup operational error與metric，不寫第二筆 failed purge。System Demo unchanged不呼叫 mutation，也不呼叫 Audit writer。

### Audit query一頁最多 500 筆

```ts
export type AuditListFilter = {
  since: number | null;
  action: AuditAction | null;
  resourceId: string | null;
  outcome: AuditOutcome | null;
  limit: number;       // default 100, range 1..500
  cursor: string | null;
};

export type AuditCursorV1 = {
  v: 1;
  leaseId: string;
  upper: { occurredAt: number; id: string };
  after: { occurredAt: number; id: string } | null;
};

export type AuditPage = {
  events: AuditEvent[];
  nextCursor: string | null;
};

export type AuditContinuationResult =
  | { kind: "page"; page: AuditPage }
  | { kind: "expired"; cleanupReady: boolean; nextExpiryAt: number | null };

export interface AuditRepository {
  insertAttempt(input: AuditAttemptInput): void;
  startSnapshot(input: Omit<AuditListFilter, "cursor">, now: number): AuditPage;
  continueSnapshot(cursor: AuditCursorV1, limit: number, now: number): AuditContinuationResult;
  finishSnapshot(leaseId: string, now: number): { cleanupReady: boolean };
  expireSnapshotLeases(now: number): { cleanupReady: boolean; nextExpiryAt: number | null };
  requestCleanup(cutoff: number, now: number): AuditCleanupDecision;
  completeCleanup(now: number): AuditCleanupResult;
}

export interface AuditCleanupCoordinator {
  requestRunNow(): void; // idempotent、coalescing、回傳前不等待cleanup
  start(): Promise<void>;
  stop(): Promise<void>;
}

export const AUDIT_CLEANUP_INTERVAL_MS = 30 * 60 * 1_000;
```

Cursor是 versioned base64url JSON，但 API與 CLI只視為 opaque string。Server以 strict schema parse後，確認 lease存在、未過期、`upper`與 DB完全相同，並以 exclusive `(occurred_at, id) < (?, ?)` page boundary查詢。首次查詢在短 immediate transaction檢查 cleanup state、取得最大 tuple並建立不可續期 lease；空 snapshot也建立 lease並在同次 response結束。Filter保存在 lease row；提供 `cursor` 時只能另給 `limit`，不能同時給 `since`、`action`、`resource`或`outcome`，API與 CLI都在查詢前拒絕混用。

最後一頁由 Repository在短 transaction刪除 lease，`finishSnapshot()`回傳當下 persisted cleanup為 pending且已無 active lease時的 `cleanupReady=true`。`AuditQueryService`離開 transaction後才呼叫 idempotent `AuditCleanupCoordinator.requestRunNow()`；空 snapshot使用相同流程。提早完成會立即喚醒 cleanup，不等待原10分鐘 expiry。`continueSnapshot()`若發現 lease已到期，會在該短 transaction移除 lease並回 `kind="expired"`與 cleanup readiness；Service同樣先在 transaction外喚醒 cleanup，再把本次 request映射為400 `INVALID_INPUT`。

Coordinator等待 lease期間只保存 timer deadline。Expiry timer觸發時呼叫 `expireSnapshotLeases(now)`短 transaction刪除到期 lease；若回 `cleanupReady=true`，離開 transaction後立即 coalesce一次 cleanup run；否則依 `nextExpiryAt`重設 timer。Process crash留下 pending時，`start()`先讀 persisted state並 `requestRunNow()`，run先清掉已到期 lease再決定完成 cleanup或等待最早 expiry。Repository或 cleanup失敗時 pending與 cutoff保持原值，logger寫 `audit.cleanup.failed`、failure counter增加，Coordinator安排下一個固定30分鐘 tick重試。`requestRunNow()`在 running／queued時只合併一次，不拋到 request path；request path只因本身 query transaction失敗而失敗。上述等待、timer callback與重試都不持 SQLite transaction或 `DataMutationCoordinator`。

Production cleanup cadence只使用 `AUDIT_CLEANUP_INTERVAL_MS`常數。Audit cleanup相關環境設定只有 `AUDIT_RETENTION_DAYS`；沒有 `AUDIT_CLEANUP_INTERVAL`或同義 env。Clock與 timer可由 `ApplicationRuntimeAdapters` test-only注入，interval override也只存在 test adapter type且 `main.ts`無法從 environment傳入。

Management API：

```http
GET /api/audit/events?since=<UTC-ms>&action=<action>&resource=<uuid>&outcome=<outcome>&limit=<1..500>&cursor=<opaque>
```

OpenAPI operation ID為 `listAuditEvents`。Response為 `200 AuditPage`；invalid filter／expired cursor為 `400 INVALID_INPUT`；cleanup pending首查為 `503 AUDIT_QUERY_TEMPORARILY_UNAVAILABLE`，`details.retryAfterMs`是整數。既有 cursor在 pending期間仍可讀。API client由 Orval產生，`PageApi.listAuditEvents(filter)`執行一次 request。

CLI grammar：

```text
page audit list [--since <duration>] [--action <action>] [--resource <site-id>]
                [--outcome <succeeded|rejected|failed>] [--limit <1..500>]
                [--cursor <opaque>] [--json]
```

`--since`沿用使用者介面 `24h` 類型並在 CLI轉成 UTC毫秒；API只接收絕對 UTC毫秒。每次命令只 render一頁，human輸出最後加可複製的 next cursor；JSON固定為 `{ "events": [...], "nextCursor": string | null }`。503不 retry、不延長等待，沿用 server error exit 7。

## Migration讓 Audit獨立於 Site生命週期

`005-audit-events.sql` 建立以下 STRICT tables。Action constraint同時涵蓋 success、rejected與failed attempt使用的固定集合，不另存自由字串：

```sql
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  request_id TEXT,
  correlation_id TEXT NOT NULL CHECK (length(correlation_id) = 36),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('anonymous', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL CHECK (action IN (
    'site.created', 'deployment.published', 'deployment.rolled_back',
    'retention.changed', 'site.restored', 'site.expired',
    'site.purged', 'site.deleted', 'system_demo.seeded', 'system_demo.updated'
  )),
  resource_type TEXT NOT NULL CHECK (resource_type = 'site'),
  resource_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'rejected', 'failed')),
  error_code TEXT,
  metadata_json TEXT NOT NULL CHECK (
    json_valid(metadata_json)
    AND json_type(metadata_json) = 'object'
    AND length(CAST(metadata_json AS BLOB)) <= 4096
  ),
  CHECK ((outcome = 'succeeded' AND error_code IS NULL)
      OR (outcome <> 'succeeded' AND error_code IS NOT NULL)),
  CHECK (error_code IS NULL OR error_code IN (
    'INVALID_INPUT', 'SLUG_CONFLICT', 'SITE_NOT_FOUND', 'SITE_EXPIRED',
    'SITE_NOT_EXPIRED', 'SYSTEM_SITE_IMMUTABLE', 'DEPLOYMENT_NOT_FOUND',
    'STALE_DEPLOYMENT', 'LIMIT_EXCEEDED', 'INVALID_ARTIFACT',
    'INTERNAL_ERROR', 'AUDIT_QUERY_TEMPORARILY_UNAVAILABLE'
  )),
  CHECK ((actor_type IN ('anonymous', 'system') AND actor_id IS NULL))
) STRICT;

CREATE INDEX audit_events_order ON audit_events (occurred_at DESC, id DESC);
CREATE INDEX audit_events_resource_order
  ON audit_events (resource_id, occurred_at DESC, id DESC);
CREATE INDEX audit_events_action_order
  ON audit_events (action, occurred_at DESC, id DESC);
CREATE INDEX audit_events_outcome_order
  ON audit_events (outcome, occurred_at DESC, id DESC);
```

`audit_events.resource_id`沒有 foreign key，也沒有 cascade；Site delete／purge後 row保留。UUID格式的完整驗證留在 application schema，SQLite的長度 constraint只攔明顯破損資料。

```sql
CREATE TABLE audit_snapshot_leases (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  upper_occurred_at INTEGER,
  upper_id TEXT,
  filter_since INTEGER,
  filter_action TEXT,
  filter_resource_id TEXT,
  filter_outcome TEXT,
  CHECK ((upper_occurred_at IS NULL) = (upper_id IS NULL))
) STRICT;

CREATE INDEX audit_snapshot_leases_by_expiry
  ON audit_snapshot_leases (expires_at, id);

CREATE TABLE audit_cleanup_state (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
  requested_at INTEGER,
  cutoff_at INTEGER,
  CHECK ((pending = 0 AND requested_at IS NULL AND cutoff_at IS NULL)
      OR (pending = 1 AND requested_at IS NOT NULL AND cutoff_at IS NOT NULL))
) STRICT;
```

Migration插入 singleton row `(1, 0, NULL, NULL)`。Cleanup每輪先以短 immediate transaction刪除已到期 lease並將 singleton設為 pending。若仍有 active lease，transaction立即結束並以 timer等待最早 expiry；等待時不持 DB transaction或 mutation coordinator。最後一個 lease完成或到期後，另一個短 immediate transaction執行 `DELETE FROM audit_events WHERE occurred_at <= cutoff_at` 並清除 pending。Cleanup失敗保留 pending與 cutoff，startup讀取並恢復；新首查在 pending時維持503。每 Site產品 retention與 Audit cleanup使用不同 repository operation，Audit event刪除不 cascade也不產生 Audit。

## Metrics名稱與定義固定，labels不得由呼叫端任意組合

所有名稱以 `page_` 開頭。`Metrics`公開具名 methods，不公開原始 `labels()`；TypeScript union限制 label value。Duration histogram共用 buckets：`[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]` 秒；queue wait使用 `[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]` 秒。未列 label的 metric沒有 labels。

| Metric | Type | Labels | Definition |
|---|---|---|---|
| `page_http_requests_total` | Counter | `plane,operation,method,status_class,outcome` | Management與Artifact完成 request數。 |
| `page_http_request_duration_seconds` | Histogram | `plane,operation,method,status_class,outcome` | 單次 request monotonic duration。 |
| `page_http_requests_in_flight` | Gauge | `plane,operation,method` | 已接受但未完成 request數。 |
| `page_artifact_requests_total` | Counter | `method,outcome` | Artifact GET／HEAD完成數。 |
| `page_artifact_request_duration_seconds` | Histogram | `method,outcome` | Artifact GET／HEAD duration。 |
| `page_artifact_bytes_served_total` | Counter | `method` | 實際 GET response bytes；HEAD不增加。 |
| `page_publish_operations_total` | Counter | `source_kind,outcome` | create／publish operation數。 |
| `page_publish_duration_seconds` | Histogram | `source_kind,outcome` | prepare至 metadata結果的 duration。 |
| `page_publish_upload_bytes_total` | Counter | `source_kind` | 接受的 upload bytes。 |
| `page_mutation_queue_depth` | Gauge | 無 | 等待加執行中的 mutation數。 |
| `page_mutation_wait_duration_seconds` | Histogram | `operation` | 進入 coordinator到取得 exclusive lock。 |
| `page_storage_operation_duration_seconds` | Histogram | `operation,outcome` | prepare／promote／remove／reconcile。 |
| `page_storage_failures_total` | Counter | `operation` | Storage operation failure數。 |
| `page_cleanup_failures_total` | Counter | `component,operation` | compensation／cleanup／reconcile failure數。 |
| `page_sqlite_transaction_duration_seconds` | Histogram | `operation,outcome` | 產品與 Audit immediate transaction duration。 |
| `page_sqlite_busy_total` | Counter | `operation` | 明確辨識的 SQLite busy次數。 |
| `page_audit_writes_total` | Counter | `operation,outcome` | success／rejected／failed Audit insert結果。 |
| `page_audit_write_failures_total` | Counter | `operation,outcome` | Audit insert自身失敗數。 |
| `page_retention_sweep_duration_seconds` | Histogram | `outcome` | 完整 retention sweep duration。 |
| `page_retention_site_transitions_total` | Counter | `operation,outcome` | expired／restored／purged transition數。 |
| `page_audit_cleanup_duration_seconds` | Histogram | `outcome` | 真正 delete transaction duration。 |
| `page_audit_cleanup_deleted_total` | Counter | 無 | 已刪 Audit row數。 |
| `page_retention_last_run_timestamp_seconds` | Gauge | 無 | 最近一次 sweep開始時間，0代表從未執行。 |
| `page_retention_last_success_timestamp_seconds` | Gauge | 無 | 最近成功完成時間，0代表從未成功。 |
| `page_retention_consecutive_failures` | Gauge | 無 | 連續失敗輪數。 |
| `page_audit_cleanup_last_run_timestamp_seconds` | Gauge | 無 | 最近一次 cleanup要求時間，0代表從未執行。 |
| `page_audit_cleanup_last_success_timestamp_seconds` | Gauge | 無 | 最近成功 cleanup時間，0代表從未成功。 |
| `page_audit_cleanup_consecutive_failures` | Gauge | 無 | 連續 cleanup失敗輪數。 |
| `page_audit_cleanup_pending` | Gauge | 無 | SQLite cleanup state，pending為1。 |
| `page_process_resident_memory_bytes` | Gauge | 無 | `process.memoryUsage().rss`。 |
| `page_process_heap_used_bytes` | Gauge | 無 | `process.memoryUsage().heapUsed`。 |
| `page_process_cpu_user_seconds_total` | Counter | 無 | process lifetime user CPU seconds。 |
| `page_process_cpu_system_seconds_total` | Counter | 無 | process lifetime system CPU seconds。 |
| `page_process_cpu_utilization_10s_ratio` | Gauge | 無 | 最近完整10秒 CPU微秒／wall微秒，可大於1。 |
| `page_process_cpu_utilization_10s_available` | Gauge | 無 | 完整10秒 window可用為1。 |
| `page_process_cpu_utilization_60s_ratio` | Gauge | 無 | 最近完整60秒 CPU微秒／wall微秒，可大於1。 |
| `page_process_cpu_utilization_60s_available` | Gauge | 無 | 完整60秒 window可用為1。 |
| `page_nodejs_event_loop_lag_seconds` | Gauge | 無 | 最近 sampling interval的 mean lag。 |
| `page_nodejs_event_loop_lag_p95_seconds` | Gauge | 無 | 最近 sampling interval的 p95 lag。 |
| `page_process_uptime_seconds` | Gauge | 無 | `process.uptime()`。 |

允許的 label key仍只有 `plane`、`operation`、`method`、`status_class`、`source_kind`、`outcome`、`component`。`operation`由 compile-time固定 union或 route contract取得，不接收 user input。每個 `Application`建立自己的 `Registry`；test可在同 process建立多個 application而不重複註冊。`METRICS_ENABLED=false`時仍可建立 no-op observer供 services使用，但不建立 Registry sampler timer、event-loop monitor或 listener。

CPU sampler每秒取得 `process.cpuUsage(previous)` 與 monotonic elapsed，保留至少61筆 interval sample。10／60秒 ratio都以完整 window內 `user + system` microseconds除以 wall microseconds；不除以 logical CPU數，所以2個 core fully busy約為2。window尚未完整時 availability為0，ratio保留0但只有 availability為1時具有意義。

Production新增的 environment keys只有 `METRICS_ENABLED`、`METRICS_PORT`與`AUDIT_RETENTION_DAYS`。Metrics host固定 `127.0.0.1`，沒有 `METRICS_HOST`；port預設9464。只有 metrics enabled時，config才要求 metrics port與 Management／Artifact port不同。Audit cleanup cadence固定30分鐘，不出現在 `AppConfig`；test透過 `ApplicationRuntimeAdapters.auditCleanupTimer`與 `auditCleanupIntervalMilliseconds`注入 fake clock／interval。

## 五條 Data Flow直接對應 PM Journey

### Journey 1：request ID可串起 deploy失敗

```text
POST createDeployment
  → RequestObserver: operationId + requestId → new correlationId
  → Controller: safe Audit intent
  → PublishingService: coordinator wait metric
  → Storage: prepare/promote operational event + duration metric
  → failure classification: INTERNAL_ERROR, storage, retryable=false
  → AuditAttemptObserver: best-effort failed Audit
  → ErrorResponse: generic message/details only
  → RequestObserver.completeOnce(): one HTTP completion JSON
```

所有內部事件從 ALS取得同一 correlation；client不取得 stack或 path。若 best-effort Audit也失敗，原500不改，另寫 `audit.write.failed` 並增加 counter。

### Journey 2：create、publish、rollback後可讀一致 snapshot

```text
Mutation request
  → Controller / Service建立 validated AuditSuccessInput
  → Storage prepare/promote（需要時）
  → SqliteSiteRepository BEGIN IMMEDIATE
      → product metadata mutation
      → SqliteAuditRepository.insertSuccessOnConnection()
    COMMIT
  ← response

page audit list --resource <id>
  → CLI absolute since/filter/limit
  → GET listAuditEvents
  → AuditQueryService
  → SQLite short transaction: max tuple + 10-minute lease
  → ordered page + opaque nextCursor
  ← CLI renders exactly one page
```

Site delete／purge transaction刪產品資料並先寫 success Audit；Audit row沒有 FK所以保留。Expire sweep在一個 transaction內處理本輪所有 Site與對應 Audit，不能只成功一部分。

### Journey 3：metrics只從 loopback listener讀取

```text
Application.start
  → cleanup startup run
  → retention scheduler
  → Artifact listener
  → Management listener
  → Metrics sampler + 127.0.0.1:9464 listener

requests / jobs → typed Metrics methods → application Registry
curl /metrics → MetricsServer → registry.metrics()
```

Metrics server對非 GET或非 `/metrics`回404／405，不代理其他 plane。Response content type使用 Registry提供的 Prometheus content type。

### Journey 4：quick run產生可比較或明確 incomparable結果

```text
pnpm perf:quick [--baseline name]
  → validate profile + acquire run lock
  → create owned temp root + OS-assigned ports
  → spawn benchmark-child built Server (IPC enabled)
  → run built CLI deploy + HTTP readers + retention workload
  → sample child RSS/CPU/fd/disk + scrape child diagnostics
  → stop child, collect final maxRSS/resourceUsage
  → assert cleanup + remove temp root + release lock
  → validate strict result JSON
  → optional fingerprint/comparator
  → atomic latest.json + derived latest.md
```

IPC只在 `benchmark-child.ts` wrapper存在，production `main.ts`與 HTTP routes不辨識 benchmark command。

Parent與 child只交換 discriminated messages：`ready {managementUrl,artifactUrl,metricsUrl}`、`runRetentionSweep {requestId,siteCount}`、`sample`、`shutdown`、`result`與`failure`。`runRetentionSweep`直接呼叫 child內已組合的 `RetentionService`，用來建立固定 fixture並觸發 sweep；message handler不編譯進 Server package，也不接受 network input。

### Journey 5：full result經人工選擇後才成為 tracked baseline

```text
pnpm perf:full → schema-valid performance-results/latest.json
  → maintainer reviews environment and completeness
  → pnpm perf:baseline:update -- --name <name>
  → validate name, profile, samples, availability and completion
  → atomic performance-baselines/<name>.json
  → derived docs/performance/<name>.md
```

Comparator只讀 tracked JSON，不解析 Markdown。不同 fingerprint或 override profile回 `incomparable`，不計算百分比。

## Startup／Shutdown順序保留原始錯誤與次要 cleanup錯誤

### Startup

1. `main.ts`先建立 bootstrap `StructuredLogger`，再載入 config；config failure記 fatal後結束。
2. `createApplicationResources()`開 DB、跑 migration、建立 application Registry與 repositories。
3. Reconcile在固定 system operation context內完成；失敗時關 DB並保留原錯誤。
4. 建立 Management／Artifact／Metrics servers與 schedulers，但尚未 listen或啟 timer。
5. `Application.start()`先恢復並執行 Audit startup cleanup，再啟 retention scheduler。
6. 依序 listen Artifact、Management、Metrics；metrics port不能自動改用隨機值。
7. Metrics listen成功後才啟動 sampler與 event-loop monitor，最後標記 started。

若任一步失敗，逆序停止已啟動的 timer與 listeners，最後關 DB。每個startup boundary以typed error保存component與原始cause：migration／DB為`database`、Audit cleanup為`audit`、retention startup為`retention`、Artifact bind為`artifact`、Management bind為`http`、Metrics bind與sampler為`metrics`，config等其他bootstrap failure為`application`。`ApplicationLifecycleError`保存 primary startup error與所有 cleanup errors；fatal log以 primary為主並列 sanitized causes，不能用 broad catch吞掉次要失敗。

### Shutdown

1. 設定 closing，Management、Artifact與Metrics停止接受新 connection。
2. Fastify close等待已接受 request完成；metrics listener只完成當前 scrape。
3. 停 retention scheduler與 Audit cleanup scheduler，等待正在執行的輪次；等待 lease的 cleanup可取消 timer但保留 persisted pending state。
4. 停 CPU sampler與 event-loop monitor並清除所有 timer。
5. 關 SQLite。

第二次 `close()`回同一 promise。若 shutdown與 startup重疊，start在每個 await後檢查取消狀態；所有已建立 resource仍走相同逆序 cleanup。

Delete／purge的 metadata transaction commit後才移除 filesystem。Filesystem remove失敗不撤回已提交 delete與 success Audit，記 `cleanup` operational error與 metric，交由 reconcile處理。Create／publish在 metadata transaction或 Audit insert失敗時執行既有 compensation，清除這次 prepare／promote的資料。

## Performance result與baseline使用同一份 strict schema

```ts
type Availability<T> =
  | { available: true; value: T }
  | { available: false; reason: "unsupported-platform" | "source-missing" | "tool-unavailable" | "measurement-failed" };

type MachineIdentity = {
  platform: string;
  architecture: string;
  machineModel: Availability<string>;
  cpuModel: string;
  logicalCpuCount: number;
  totalRamBytes: number;
  nodeMajor: number;
  profileName: "quick" | "full";
  profileVersion: 1;
};

type ProfileWorkloadId =
  | "quick.deploy.html-1m.c1" | "quick.deploy.html-1m.c2" | "quick.deploy.html-1m.c4"
  | "quick.read.c1" | "quick.read.c10" | "quick.read.c50"
  | "quick.retention.100" | "quick.retention.1000"
  | "full.deploy.html-1m.c1" | "full.deploy.html-1m.c2" | "full.deploy.html-1m.c4"
  | "full.deploy.html-25m.c1" | "full.deploy.zip-25m-expanded-100m.c1"
  | "full.deploy.dir-10.c1" | "full.deploy.dir-100.c1"
  | "full.deploy.dir-100.c2" | "full.deploy.dir-100.c4"
  | "full.deploy.dir-1000.c1" | "full.read.c1" | "full.read.c10"
  | "full.read.c50" | "full.retention.100" | "full.retention.1000"
  | "full.retention.10000" | "full.soak.c50";

type ComparisonMetric =
  | "latency_p95" | "cpu_per_operation" | "throughput"
  | "throughput_mib" | "peak_rss" | "event_loop_p95" | "queue_wait_p95";

type ComparisonUnit =
  | "milliseconds" | "seconds_per_operation" | "requests_per_second"
  | "mibibytes_per_second" | "bytes";

type ComparisonDirection = "increase_is_regression" | "decrease_is_regression";

type ComparableComparison = {
  workloadId: ProfileWorkloadId;
  metric: ComparisonMetric;
  unit: ComparisonUnit;
  direction: ComparisonDirection;
  status: "ok" | "warning";
  baseline: number;
  current: number;
  changePercent: number;
  thresholdPercent: 20;
};

type IncomparableReason =
  | "no_baseline" | "fingerprint_mismatch" | "profile_mismatch"
  | "current_unavailable" | "baseline_unavailable"
  | "below_resolution_floor" | "insufficient_samples";

type IncomparableComparison = {
  workloadId: ProfileWorkloadId;
  metric: ComparisonMetric;
  unit: ComparisonUnit;
  direction: ComparisonDirection;
  status: "incomparable";
  baseline: number | null;
  current: number | null;
  changePercent: null;
  reason: IncomparableReason;
};

type ComparisonResult = ComparableComparison | IncomparableComparison;

type PerformanceResultV1 = {
  schemaVersion: 1;
  runId: string;
  status: "complete" | "incomplete";
  startedAt: string;
  completedAt: string;
  gitCommit: string;
  environment: MachineIdentity & {
    fingerprint: string;
    osVersion: string;
    nodeVersion: string;
    pnpmVersion: string;
  };
  profile: {
    name: "quick" | "full";
    version: 1;
    identity: string;
    overridden: boolean;
    commandTimeoutMs: number;
  };
  workloads: WorkloadResult[];
  cleanup: {
    childExited: boolean;
    listenersClosed: boolean;
    tempRootRemoved: boolean;
    residueBytes: number;
  };
  comparisons: readonly ComparisonResult[];
  failure: { stage: string; message: string } | null;
};

type DeployParameters = {
  artifact:
    | { kind: "html"; sourceBytes: 1_048_576 | 26_214_400; expandedBytes: 1_048_576 | 26_214_400; fileCount: 1 }
    | { kind: "zip"; sourceBytes: 26_214_400; expandedBytes: 104_857_600; fileCount: 100 }
    | { kind: "directory"; sourceBytes: 10_240 | 102_400 | 1_024_000; expandedBytes: 10_240 | 102_400 | 1_024_000; fileCount: 10 | 100 | 1_000 };
  concurrency: 1 | 2 | 4;
};

type ArtifactReadParameters = {
  artifactBytes: 1_048_576;
  concurrency: 1 | 10 | 50;
  getPerBatch: 9;
  headPerBatch: 1;
  measuredSeconds: 30 | null;
};

type RetentionParameters = {
  siteCount: 100 | 1_000 | 10_000;
  activeDueExpirePercent: 50;
  expiredDuePurgePercent: 25;
  activeNotDuePercent: 25;
  cloneTemplatePerSample: true;
};

type ReadSoakParameters = {
  artifactBytes: 1_048_576;
  concurrency: 50;
  getPerBatch: 9;
  headPerBatch: 1;
  measuredSeconds: 300;
};

type WorkloadParametersByKind = {
  "deploy": DeployParameters;
  "artifact-read": ArtifactReadParameters;
  "retention-sweep": RetentionParameters;
  "read-soak": ReadSoakParameters;
};

type WorkloadResult = {
  [K in keyof WorkloadParametersByKind]: {
    id: string;
    kind: K;
    parameters: WorkloadParametersByKind[K];
    warmupCompleted: number;
    completedSamples: number;
    requiredSamples: number;
    wallDurationMs: number;
    metrics: {
      latencyMs: { p50: number; p95: number; p99: number };
      throughputPerSecond: number;
      throughputMiBPerSecond: Availability<number>;
      cpuUserSeconds: Availability<number>;
      cpuSystemSeconds: Availability<number>;
      cpuSecondsPerOperation: Availability<number>;
      peakRssBytes: Availability<number>;
      peakHeapUsedBytes: Availability<number>;
      eventLoopDelayMeanMs: Availability<number>;
      eventLoopDelayP95Ms: Availability<number>;
      mutationWaitP95Ms: Availability<number>;
      tempDiskPeakBytes: Availability<number>;
      sqliteBytes: Availability<number>;
      walBytes: Availability<number>;
      openFileDescriptorsPeak: Availability<number>;
    };
  }
}[keyof WorkloadParametersByKind];

type PerformanceBaselineV1 = {
  schemaVersion: 1;
  name: string;
  sourceRunId: string;
  recordedAt: string;
  environment: PerformanceResultV1["environment"];
  profile: PerformanceResultV1["profile"];
  workloads: WorkloadResult[];
};
```

Profile version 1的 workload固定如下；diagnostic override會產生不同 `profile.identity`：

| Profile | Deploy | Artifact read | Retention | Soak / timeout |
|---|---|---|---|---|
| quick-v1 | 1 MiB HTML分別以 concurrency 1、2、4；各 warmup 1、至少5次完成 | 固定讀1 MiB artifact，concurrency 1、10、50；每批固定9 GET＋1 HEAD；各 warmup 20 requests、至少200次完成 | 100與1,000 Sites；每份 template固定50% active-due-expire、25% expired-due-purge、25% active-not-due；各 warmup 1、3次完成 | 無 soak；command 20分鐘 |
| full-v1 | 精確 matrix：1 MiB HTML c1／c2／c4；25 MiB HTML c1；25 MiB ZIP且100 MiB expanded c1；directory 10 files c1、100 files c1／c2／c4、1,000 files c1；各 warmup 2、至少20次完成 | 固定讀1 MiB artifact，GET／HEAD concurrency 1、10、50；每批固定9 GET＋1 HEAD；各 warmup 5秒、量測30秒且至少1,000次完成 | 100、1,000與10,000 Sites；同樣固定50%／25%／25%；各 warmup 1、5次完成 | 固定1 MiB artifact、concurrency 50、9 GET＋1 HEAD、5分鐘 |

Retention template以固定 seed建立，due時間與 injected clock對齊。每個 warmup或 measured sample開始前都從同一 template clone新的 SQLite與必要 filesystem fixture，sample完成即丟棄；不能重用上一輪已被 expire／purge的資料。Read request scheduler以10次為一批發出9 GET與1 HEAD；即使 concurrency切批，整個 measured sample的完成數仍維持9:1。

Size常數採 binary MiB：1 MiB = 1,048,576 bytes、25 MiB = 26,214,400 bytes、100 MiB = 104,857,600 bytes。Fixture generator完成後以 stat與 ZIP manifest assertion核對這些值；不符合就讓 run incomplete。Directory matrix的 file count包含 `index.html`，每個檔案固定1,024 bytes，路徑與內容由固定 seed生成。

所有 Zod objects使用 `.strict()`；`parameters`依 `kind`選擇上列 closed schema，不接受任意 key。Schema另以 profile matrix做跨欄位 refine，例如25 MiB HTML與ZIP只接受 concurrency 1，directory 100 files才接受1／2／4；type union本身不能放寬 matrix。Unknown field、非有限數字、負 duration、sample不足或 workload集合不符 profile都使 run incomplete並以非零結束。Machine fingerprint是以下 canonical JSON的 SHA-256：platform、architecture、trim後CPU model、logical CPU count、total RAM bytes、Node major、profile name與version。`machineModel`另存但不進 fingerprint：Darwin執行 `sysctl -n hw.model`，Linux讀 `/sys/class/dmi/id/product_name`，空值或其他平台記 availability reason；`cpuModel`仍由 Node OS API獨立取得。OS patch、Node patch、pnpm與git commit只記錄，不進 fingerprint。任何 override令 `profile.identity`不同於 `quick-v1`／`full-v1`，不能與標準 baseline比較。

量測來源：latency與throughput用 harness monotonic clock；CPU用 child `process.cpuUsage()`差值；peak RSS同時取定時 child sampling與 final `process.resourceUsage().maxRSS`較大值，並依平台正規化 bytes；event-loop由 benchmark child IPC每秒傳送；disk以 owned temp root recursive stat；Linux fd讀 `/proc/<pid>/fd`，macOS在 `lsof -p <pid>`可用時讀取，其他情況回 unavailable。量測 adapter失敗只讓該欄位 unavailable；child、workload、minimum sample或 cleanup失敗則整次 run incomplete。

Comparator先比 schema、profile identity、workload ID與 fingerprint。只有兩邊完整、同 fingerprint、同 profile且 metric available，才計算：

Metric mapping固定為：`latency_p95 → milliseconds／increase_is_regression`、`cpu_per_operation → seconds_per_operation／increase_is_regression`、`throughput → requests_per_second／decrease_is_regression`、`throughput_mib → mibibytes_per_second／decrease_is_regression`、`peak_rss → bytes／increase_is_regression`、`event_loop_p95 → milliseconds／increase_is_regression`、`queue_wait_p95 → milliseconds／increase_is_regression`。Strict schema refine拒絕其他 unit／direction組合。

```text
increase = (current - baseline) / baseline
decrease = (baseline - current) / baseline
```

- latency p95、CPU seconds per operation、peak RSS、event-loop p95、mutation wait p95：`increase > 0.20`為 warning。
- throughput per second或 MiB per second：`decrease > 0.20`為 warning。
- 固定 resolution floor為：latency p95、event-loop p95與queue wait p95各1 ms；CPU 100 µs／operation；throughput 0.01 request／second或0.01 MiB／second；peak RSS 1 MiB。Baseline值低於對應 floor、sample不足或任一側 unavailable時，該 metric為 incomparable且不產生 percentage。
- 剛好20%不警告；只有大於20%警告。

每個 profile workload對每個上述 metric固定產生一筆 `ComparisonResult`，即使沒有 baseline也產生 `reason="no_baseline"`，不以 `null`陣列省略。`no_baseline`／`baseline_unavailable`的 baseline為null；`current_unavailable`的 current為null；fingerprint／profile mismatch、floor與sample不足在數值可取得時仍保存 baseline／current，否則對應側為null，但 `changePercent`固定null。Schema拒絕重複或缺少的 `(workloadId, metric)` pair。輸出先依 `profiles.ts`的 workload宣告順序，再依上述 metric順序排序；JSON與Markdown共用此排序，不依 object key、filesystem或完成時間排序。`changePercent`是依 direction正規化的 signed regression百分比：正值代表退化、負值代表改善；`changePercent > 20`才是 warning。

`perf:quick`與`perf:full`即使有 warning仍以0結束；invalid baseline、incomplete run或 cleanup failure以非零結束。既有 128 MiB／64 MiB memory、residue、atomicity與 scaling tests留在 root hard test，不改用 performance comparator重寫。

### Full verification是一條獨立可執行gate

`package.json`固定映射為 `"perf:full:verify": "pnpm build && node --experimental-strip-types scripts/performance/verify-full.ts"`。

```text
pnpm perf:full:verify
  → pnpm build
  → scripts/performance/verify-full.ts
      → 執行exact full-v1且拒絕profile override
      → 驗證full-v1全部17個workload IDs、warmup與minimum samples
      → 驗證25 MiB HTML、25 MiB ZIP／100 MiB expanded、1,000 files、c4、50 readers
      → 驗證固定9:1 GET／HEAD與concurrency 50的300秒soak
      → 驗證child exit、listeners close、temp root remove、residueBytes=0與fd/temp hard checks
      → 執行既有128 MiB／64 MiB memory、atomicity與artifact scaling targeted suites
      → 驗證latest.json strict schema與status=complete
```

`verify-full.ts`使用 argument array spawn，不經 shell，任何 child nonzero、workload缺漏、sample不足、cleanup失敗或hard suite失敗都以非零結束。Comparison `status="warning"`只寫入 report並保持exit 0；效能20% warning不轉成hard failure。這條命令不加入 root `pnpm test`，但 Phase 6 implementation completion、每次release candidate與scheduled CI都要執行；release／CI保存 `performance-results/latest.json`與Markdown為artifact，只有人工確認後才更新tracked baseline。

## Build Sequence保持每個 phase可獨立通過

### Phase 1：operation context與 structured logging（additive）

- 建立 logger、sanitizer、error classification與 request observer。
- 從 bootstrap、Application、Controller到 services注入 logger。
- 關閉 raw Fastify request logs，確保每 request只出現一筆 completion。
- 加入 logger／context UT、`X-Request-Id` header、CLI error rendering與真 HTTP correlation IT。
- 綠燈：Server tests、typecheck、現有 acceptance；提交 `feat(server): add structured operation logging`。

### Phase 2：Audit schema與 transaction一致性（內部 signature同步變更）

- 加入 migration、Audit contracts、repository與 action-specific input。
- 同步修改 SiteRepository與所有 callers，成功 insert放在既有 immediate transaction。
- 加入 centralized rejected／failed observer與 System Demo lifecycle。
- 綠燈：repository transaction、publishing compensation、retention concurrency、Demo integration；提交 `feat(server): persist transactional audit events`。

### Phase 3：snapshot query、cleanup與 CLI（additive public API）

- 實作 leases、`finishSnapshot.cleanupReady`、transaction外 wakeup、persisted cleanup state、startup recovery與固定30分鐘 scheduler。
- 擴充 route querystring、OpenAPI、generated client與 CLI `audit list`。
- 執行 `pnpm api:generate`，提交 generated artifacts與 source同一 logical unit。
- 綠燈：contracts、api drift、Server snapshot IT、CLI tests與 installed CLI acceptance；提交 `feat(cli): query paginated audit history`。

### Phase 4：custom metrics與第三個 listener（additive、default disabled）

- 加入 prom-client custom Registry、typed instruments、sampler與 metrics server。
- 接上 HTTP、Artifact、publishing、coordinator、storage、SQLite、retention與 Audit boundaries。
- 完成 Application partial-start與 shutdown tests，新增 `scripts/observability-acceptance.sh`並接入 `scripts/acceptance.sh`。
- 綠燈：unit／integration tests與真 built Server＋curl acceptance都驗證 metrics disabled parity、loopback exposition、planes、labels、port collision cleanup與 timer leak；提交 `feat(server): expose loopback operational metrics`。

### Phase 5：performance harness與 schema（tooling additive）

- 建立 strict profile／result／baseline／ComparisonResult schema、process harness、portable adapters與 workloads。
- 加入 commands與 ignored raw output。
- 先用縮小 test profile驗證 lifecycle，再實跑 quick；不提交虛構 baseline。
- 綠燈：scripts tests、typecheck、quick完成且 cleanup為零 residue；提交 `perf: add repeatable resource benchmark harness`。

### Phase 6：hard gates與全系統驗證（既有 gates維持 blocking）

- 確認 128 MiB peak RSS、fd、temp、SQLite、Artifact residue、atomicity與 scaling測試仍屬 root mandatory suite。
- 實作 `verify-full.ts`與 `perf:full:verify`，warning保持非阻擋，incomplete／cleanup／hard gate為阻擋。
- 執行 build、typecheck、coverage、root tests、API drift、pack check、acceptance、Audit CLI acceptance、quick performance與 `pnpm perf:full:verify`。
- 只在實測結果經人工確認後另作 baseline commit；提交 `test: lock observability and performance regressions`。

## Infra Reuse

- `apps/server/src/app.ts`：沿用 partial-start、idempotent `start()`／`close()`與 application ownership。
- `apps/server/src/repositories/site-repository.ts`：沿用 `better-sqlite3`同步 immediate transaction；不新增 async transaction abstraction。
- `apps/server/src/services/data-mutation-coordinator.ts`：仍是 filesystem mutation唯一序列化點，也是 queue depth／wait唯一量測點。
- `apps/server/src/services/retention-scheduler.ts`：沿用 startup、non-overlap、periodic retry與 stop等待模式，Audit cleanup另有同型 scheduler但不共用狀態。
- `apps/server/src/controllers/site-controller.ts`：沿用 route contract、scoped error mapping與 operation ID。
- `scripts/api-generation.mjs`：OpenAPI與 Orval artifacts仍由 deterministic generation更新。
- `apps/cli/src/api/page-api.ts`：沿用 generated fetch、credential seam、timeout與 server error → exit code mapping。
- `apps/cli/test/artifact-memory.test.ts` 與 fixture：保留真 Fastify／SQLite／filesystem及 child maxRSS hard gate。
- `scripts/lib/process-cleanup.sh` 與 retention QA control：參考 signal、child與 temp cleanup，但 performance control只走 IPC。

## Test Strategy

架構只定義開發者 UT與 IT。QA仍從 PM文件獨立驗證使用者行為。

### Unit Test保護契約，不用 SUT公式自證

| 目標 | 測試行為與 expected value來源 |
|---|---|
| `sanitizeError` | 手工建立含 root path、nested cause、AggregateError與控制字元的 errors；assert明確替換結果與上限。 |
| Structured log timestamp | Fixed clock驗證production／bootstrap皆為RFC3339 UTC毫秒；caller帶timestamp、非法raw object或invalid clock不能注入輸出時間。 |
| `classifyOperationalError` | PM分級決策表逐列 parameterized測試，expected level／retryable直接來自設計文件。 |
| `OperationContextStore` | nested async chain維持 context；平行 operation不互串；repository沒有 context仍只接受顯式 input。 |
| `RequestObserver` | onError＋onResponse、abort＋close各只輸出一次 completion，不 assertion private call count。 |
| Request ID | Management／Artifact成功、domain error、unexpected error都有相同 request scope的 `X-Request-Id`；不修改 ErrorResponse body。 |
| Audit metadata schema | ASCII與 multibyte UTF-8在 4096／4097 bytes邊界；unknown key、secret-shaped fields拒絕。 |
| Audit cursor codec | 固定手寫 cursor decode／encode、version與 tuple boundary；tampered lease upper拒絕。 |
| `AuditAttemptObserver` | Best-effort insert failure保留原 response classification，且 `audit.write.failed`與 failure metric各增加一次；success path不重複寫。 |
| Audit lifecycle attempt | automatic expire／purge失敗各建立一筆 system failed Audit；該 Audit insert再失敗時只記 operational event與 metric。 |
| Audit cleanup wakeup | `finishSnapshot.cleanupReady`、expiry與 crash pending只在 transaction外 coalesce一次 `requestRunNow()`；cleanup error保留 pending並安排重試。 |
| Metrics typed API | 只產生列出的 metric names／labels；兩個 Registry互不共享；disabled adapter沒有 timer。 |
| CPU window | fake monotonic clock與手算 CPU deltas驗證10／60秒、availability與 ratio可大於1。 |
| Performance schema | unknown field、NaN、negative、sample不足、profile workload缺漏都拒絕。 |
| Comparator | 用手算基準驗證20%、20.1%、反方向、fixed floors、七個closed incomparable reasons、metric-unit-direction refine、pair completeness與 deterministic ordering。 |
| CLI option parser | since、limit 1／500與非法 cursor；不依 wall clock，注入 fixed clock。 |
| CLI request ID rendering | Server error human mode多一列 request ID；JSON只在 `error.details.requestId`加入同值；local error不輸出。 |

UT只 fake clock、timer、logger output adapter、metrics monotonic clock、process／OS resource adapter。UT不連 SQLite、HTTP或 filesystem。

### Integration Test驗證五條 Journey因果鏈

| PM Journey | 真實 Test Chain |
|---|---|
| Journey 1：追查 deploy失敗 | POST真 multipart → storage fault adapter在真 service boundary失敗 → 500安全 ErrorResponse → capture JSON lines以 requestId找出 storage與單一 HTTP completion → assert同 correlation且無 path／stack外洩。 |
| Journey 1：privacy | 以 filename、Site name、label、token、body與 thrown `Error.message`各放唯一 marker → 觸發 success、rejected、unexpected failure → 掃描全部 JSON lines，任何 marker、raw message、stack第一行或未遮罩 root出現都使測試失敗；safe diagnostic enum與 sanitized frames仍存在。 |
| Journey 1：request ID | 真 HTTP成功與500 response讀 `X-Request-Id` → installed CLI觸發同一 server error → human與JSON各顯示 header值，ErrorResponse body schema維持原樣。 |
| Journey 2：查詢 Audit | 真 CLI create → publish → rollback → `page audit list --resource --limit` → follow nextCursor → delete → 再查仍見舊 rows → fixed clock cleanup後 rows消失。 |
| Journey 2：fail closed | 真 filesystem prepare／promote → SQLite Audit constraint trigger失敗 → repository transaction rollback → compensation完成 → active deployment、DB與files保持原值。 |
| Journey 2：best effort failure | 讓 rejected request的 Audit insert失敗 → assert原400／404／409／413／422或500與 body不變 → assert `page_audit_write_failures_total`和單一 `audit.write.failed`增加。 |
| Journey 2：automatic failure | fixed clock建立 due expire與purge → 在各 lifecycle mutation前注入 failure → 查 system failed Audit action／resource／errorCode；再讓 Audit writer失敗時產品原錯誤不被取代。 |
| Journey 2：snapshot cleanup | 建立多頁 rows → 取第一頁 lease → 插入新 row並啟 cleanup pending → 舊 cursor讀完無重複／漏列 → 新首查503／CLI exit 7 → lease到期或結束後 cleanup立即完成。 |
| Journey 2：cleanup wakeup | pending時讀完最後一頁 → `finishSnapshot.cleanupReady=true` → transaction關閉後立即cleanup；另測 lease expiry timer與 process restart讀 persisted pending，期間另一 SQLite connection與 coordinator可正常完成 mutation。 |
| Journey 2：cleanup毫秒邊界 | 建立事件時間T與T+1 ms → controlled cleanup cutoff=T−1 ms時兩筆都保留 → cutoff=T時只刪T且保留較新的T+1 → assert completion log `deletedCount=1`、Audit row淨減1且沒有cleanup action row；不使用wall clock。 |
| Journey 2：40分鐘上界 | 在固定30分鐘tick前建立10分鐘active lease → tick時進pending → fake timer推進9分59秒仍保留 → 推進至10分整立即expiry＋cleanup → assert從該retention cutoff起不超過40分鐘，且等待全程另一DB connection與coordinator可mutation。 |
| Journey 2：System Demo | seed → update → unchanged → immutable rollback拒絕 → Audit依序為 system success、system success、無 row、anonymous rejected。 |
| Journey 2：System Demo Audit failure | Dedicated `demo-audit-failure.test.ts`以anonymous rollback System Demo並注入best-effort Audit insert failure → 原409 code／body與`X-Request-Id`完全不變 → Audit row為0 → 恰一筆`audit.write.failed`與`page_audit_write_failures_total`增加1；不由generic rejected測試代替。 |
| Journey 3：本機 metrics | 啟用第三 listener → create、GET／HEAD、retention與 Audit query → 真 `GET /metrics` parse exposition → assert counters與 histogram增加、HEAD bytes不增加、無禁止 labels。 |
| Journey 3：partial startup | 占用 metrics port → `Application.start()`失敗 → Management／Artifact不再接受 connection、scheduler與sampler停止、DB可重新開啟。 |
| Journey 3：built curl acceptance | `scripts/observability-acceptance.sh`以 built Server驗證 disabled時指定metrics port無 listener；enabled時只可由127.0.0.1讀 `/metrics`，內容含 Management、Artifact與process series且沒有禁止 labels；占用metrics port時 startup失敗並確認其他 listeners關閉、data directory可再次啟動。 |
| Journey 4：quick harness | 啟動 built child與 installed CLI、縮小但結構相同 profile → 完成 deploy／read／retention → schema-valid result → child／ports／temp全部清除。 |
| Journey 5：baseline | complete result → baseline update → tracked-shape JSON與 derived Markdown → 相同 fingerprint compare warning；不同 fingerprint為 incomparable。 |

### Real／Mock Boundary

| 邊界 | Real / Fake | 原因 |
|---|---|---|
| SQLite與 migration | Real temp file DB | 驗證 immediate transaction、STRICT constraints、index query與 crash-persisted state。 |
| Filesystem storage與 coordinator | Real owned temp directory | 驗證 promote、compensation、residue與 lock等待。 |
| Management／Artifact／Metrics HTTP | Real listeners on OS-assigned ports | 驗證 plane隔離、streaming、Prometheus exposition與 close。 |
| CLI | Built installed-shape process | 驗證 Commander grammar、generated client、exit code與 stdout／stderr。 |
| Performance child／IPC | Real child process | RSS、CPU、event-loop與 cleanup不能由 in-process mock證明。 |
| Clock／timer | Fake於 deterministic tests；real於 benchmark | 避免 wall-clock脆弱門檻，同時保留真量測。 |
| Logger destination | In-memory line collector | 精確驗證 JSON與 redaction，不依 process supervisor。 |
| Metrics clock／process resource adapter | Fake於 UT；real於 IT／benchmark | UT可手算，IT驗證 Node與OS接線。 |
| OS fd adapter | Real支援平台；明確 unavailable adapter | 不把缺少工具誤判成0。Linux CI使用 `/proc`，macOS使用 `lsof`。 |

Performance test不以當次 SUT公式計算 expected value；percentile與 comparator fixture使用手排 samples和手算結果。一般 CI不以窄 wall-clock threshold判定效能；20分鐘 command timeout只防止 job卡住。Hard memory test繼續使用 child peak RSS delta與寬鬆64 MiB上限。Linux與macOS的 root hard test若無法取得 fd count會失敗，不會把 unavailable當成通過；其他平台的 performance report仍可標 unavailable。

### Coverage Requirements

- 核心邏輯 `observability/**`、Audit repositories／services、performance schema／comparator與 CLI Audit parser行覆蓋率皆至少90%。
- Server與 CLI整體維持至少80%。
- Coverage不能取代五條 Journey IT、真 curl metrics檢查、installed CLI acceptance或 performance cleanup驗證。

## PM Journey與Acceptance Criteria都有對應實作及證據

| PM要求 | 實作邊界 | 開發者證據 |
|---|---|---|
| Management／Artifact單一 completion JSON與UTC毫秒timestamp | `RequestObserver.completeOnce`、logger-owned clock、typed event | Request observer／timestamp UT、Journey 1 IT |
| 400／404／409維持 client contract且 log為info | error classification、原 ErrorResponse | 決策表 UT、真 HTTP error IT |
| Cleanup／reconcile／500／startup分級與 sanitized cause | static diagnostic、sanitized frames、operation context | privacy IT、partial-start IT |
| create／publish／rollback／retention／restore／delete Audit | action-specific Audit input＋SiteRepository transaction | Journey 2 Audit chain |
| 資料變更時 Audit fail closed與 filesystem compensation | 同一 immediate transaction＋既有 compensation | fail-closed IT |
| 無資料變更時 Audit best effort | `AuditAttemptObserver.recordOnce` | best-effort response＋metric IT |
| expire／purge／Demo seed／update system Audit | lifecycle candidate intents＋system job context | automatic failure與Demo IT |
| System Demo管理拒絕記 anonymous rejected且Audit failure不改409 | route Audit intent＋immutable error classification＋best effort observer | Demo IT＋dedicated Demo Audit failure IT |
| Site刪除後 Audit保留90天 | Audit無 FK／cascade、獨立 cutoff | delete後查詢＋fixed-clock cleanup IT |
| Cutoff `<=`毫秒邊界、deletedCount、cleanup不自產Audit、10分鐘lease、最晚40分鐘cleanup | persisted pending、fixed 30分鐘 cadence、expiry／early wakeup | controlled-clock boundary、snapshot cleanup與wakeup IT |
| Audit filter、snapshot cursor、503、CLI exit 7 | query service、cleanup coordinator、單頁 CLI | cursor／pending／installed CLI IT |
| Metrics disabled不建立 listener | disabled no-op metrics composition | app lifecycle IT＋built curl acceptance |
| Metrics enabled提供低基數 series | custom Registry、typed label methods、loopback server | Journey 3 metrics IT＋built curl acceptance |
| Retention／Audit freshness與10／60秒 CPU | scheduler observers、process sampler | fake-clock UT＋metrics exposition IT |
| Metrics port collision fail fast且cleanup | Application reverse-order cleanup | partial-start IT＋built curl acceptance |
| Quick report | quick-v1 fixed matrix、strict result | quick harness IT |
| Full report與最大 workloads | full-v1 exact matrix、resource sampler、`perf:full:verify` | implementation completion／release／scheduled CI executable gate |
| 同機超過20%只 warning | closed `ComparisonResult`、fingerprint＋directional comparator＋fixed floors | comparator手算 UT；full verify不因warning失敗 |
| 無 baseline或不同 fingerprint不比較 | explicit baseline selection、incomparable result | comparator與harness tests |
| Sample不足或中止為 incomplete | strict profile sample counts | schema／child failure tests |
| Baseline update只從 valid latest JSON產生 | atomic baseline updater | baseline Journey IT |
| Memory／fd／temp／atomicity／scaling維持 hard fail | root mandatory tests | 既有與擴充 hard gate suites |
| 平台量測缺失明確 unavailable | `Availability<T>`與 platform adapters | resource adapter UT／harness IT |

## 開放問題

無。資料一致性、查詢分頁、清理時序、error分級、metric schema、效能profile與 baseline比較規則都已固定。
