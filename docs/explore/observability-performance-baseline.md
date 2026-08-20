# Explore：Observability 與 Performance Baseline

## 結論

現有系統已具備穩定的ErrorResponse、Fastify operation ID、SQLite immediate transaction、全域filesystem mutation coordinator，以及真實128 MiB streaming／RSS測試；但production composition沒有啟用Fastify logger，也沒有application-owned metrics registry或Audit資料模型。

實作重點不是在service成功後補寫另一筆Audit，而是把Audit insert放進既有repository transaction。Metrics、sampler與第三個loopback listener則由`Application`統一擁有與清理。

## Runtime 與 Logging 邊界

- `apps/server/src/app.ts`
  - 組合database、repositories、services、Management／Artifact Fastify與retention scheduler。
  - `Application.start()`／`close()`已有partial-start與idempotent lifecycle，是metrics listener、sampler與Audit cleanup scheduler的owner。
  - production目前建立Fastify時沒有logger options；現有測試中看到的logger不是production證據。
- `apps/server/src/main.ts`
  - config、startup、signal與fatal failure仍用human `console`輸出；bootstrap logger要在`loadConfig()`前可用。
- `apps/server/src/controllers/site-controller.ts`
  - 每條Management route已有`managementOperationId`。
  - scoped API error handler已區分domain／unexpected error；需把errorCode、outcome與retryable寫入request context，供單一completion log使用。
- `apps/server/src/controllers/artifact-controller.ts`
  - Artifact route需補固定operation metadata。
  - `ReadArtifact.size`可用於GET bytes metric；HEAD不計transmitted bytes。
- `apps/server/src/services/retention-scheduler.ts`
  - 已有startup sweep、non-overlap、periodic retry與stop等待，可抽共用scheduler observer記last-run、last-success與consecutive failures。
- `apps/server/src/services/data-mutation-coordinator.ts`
  - `runExclusive()`是queue depth與wait duration的單一量測邊界，不在各service重複估算。

建議以application-owned `AsyncLocalStorage<OperationContext>`傳遞固定`operation`、唯一`correlationId`、HTTP `requestId`與actor。HTTP hook建立context；scheduler／Demo script顯式建立system context。

## SQLite 與 Audit 邊界

`apps/server/src/repositories/site-repository.ts`的產品metadata mutation已各自在`BEGIN IMMEDIATE`內完成：

- create：Site、initial Deployment、Retention。
- publish：Deployment、active pointer、Retention touch。
- rollback：active pointer、Retention touch。
- retention／restore：Site與Retention。
- expire：bulk update。
- purge／manual delete：Site cascade delete。

應新增同步`SqliteAuditWriter`並與`SqliteSiteRepository`共用同一個`better-sqlite3` connection。成功的Audit input成為mutation repository method的required參數，在原transaction return前insert；throw會讓metadata rollback。Create／publish既有filesystem compensation可清除已promote產物。

特殊點：

- `expireDueSites()`目前只回count，需在同一transaction取得實際Site rows、逐筆寫Audit，再整批commit。
- Audit resource不能以cascade FK連到Site；delete／purge後證據仍保留。
- Metadata 4 KiB是UTF-8 bytes，SQLite constraint使用`length(CAST(metadata_json AS BLOB))`，application用`Buffer.byteLength`。
- Delete／purge的Audit success表示metadata deletion committed；後續filesystem cleanup failure只記operational error／metric，由reconcile處理。
- Controller只記service尚未被呼叫的rejected attempt；service負責開始執行後的rejected／failed；成功由repository同transaction寫入，避免重複。
- Artifact GET／HEAD的activity touch不寫Audit。
- System Demo unchanged不寫Audit；seed／update由caller顯式指定action。

## Audit Query 與 Cleanup

Migration至少新增：

- `audit_events`
- `audit_snapshot_leases`
- singleton `audit_cleanup_state`

索引涵蓋`(occurred_at DESC, id DESC)`及resource／action／outcome filters。首次查詢以短immediate transaction建立不可續期的10分鐘lease並保存snapshot upper tuple；cursor只持identity，DB lease是判定依據，不能信任base64 payload。

Cleanup以短transaction標pending，停止新lease；等待既有lease時不持有SQLite transaction或filesystem coordinator。最後lease完成／到期後立即delete cutoff rows並解除pending。Startup需恢復crash留下的pending state。

Route contract目前沒有querystring schema，需先擴充。建議GET Audit endpoint固定page size 100、最大500；CLI支援`--limit`／`--cursor`並只render一頁與`nextCursor`，不把整個90天snapshot載入RAM。

現有CLI server error exit code是7；exit 5已保留Authentication。503 `AUDIT_QUERY_TEMPORARILY_UNAVAILABLE`維持exit 7，`retryable=true`只屬operational event；client details只需數值`retryAfterMs`。

## Metrics 與 Process Sampling

採`prom-client` 15.1.3：npm metadata標示Node `^16 || ^18 || >=20`，符合Node 24。官方文件支援custom `Registry`、Counter／Gauge／Histogram及Prometheus exposition；每個Application必須使用獨立Registry，不能使用global default registry，否則同process多個test application會重複註冊或洩漏值。

參考：

- [prom-client official repository](https://github.com/siimon/prom-client)
- [Node 24 process.cpuUsage](https://nodejs.org/download/release/v24.11.0/docs/api/process.html#processcpuusagepreviousvalue)
- [Node 24 process.resourceUsage](https://nodejs.org/download/release/v24.16.0/docs/api/process.html#processresourceusage)

Metrics listener使用獨立Node HTTP server，只接受`GET /metrics`，固定bind `127.0.0.1`，不註冊Management／Artifact plugins。`METRICS_ENABLED=false`時不建立listener、registry sampler timers或event-loop monitor。第一版不直接呼叫`collectDefaultMetrics()`；只註冊設計列出的metrics，避免帶入未審核的labels與Linux-only collectors。

CPU sampler每秒取`process.cpuUsage()`與monotonic time，輸出獨立10秒／60秒metric與availability gauge。Ratio定義為CPU microseconds／wall microseconds，因此`1.0`代表一個logical core fully busy，不除以CPU count。RSS、heap、cumulative CPU及event-loop metrics可使用Node process／perf_hooks資料；fd在無portable API的平台標unavailable。

## Performance Harness

既有強證據：

- `apps/cli/test/artifact-memory.test.ts`
  - 真Fastify／SQLite／filesystem、128 MiB HTML與ZIP、1 MiB pause、command pending、peak RSS delta `<64 MiB`、完成後DB／artifact／temp清空。
- `apps/cli/test/fixtures/artifact-memory-check.mjs`
  - child process以`process.resourceUsage().maxRSS`取得peak RSS，避免只看GC後current RSS。
- `packages/artifact-policy/src/artifact-entry-policy.test.ts`
  - public scaling workload防止manifest algorithm退化。

新增harness放在`scripts/performance/**`並由`tsconfig.scripts.json`編譯，避免為第一版增加workspace package，也不把benchmark-only seam放入Server或CLI產品碼。它啟動真built Server／CLI、OS-assigned isolated ports、temp `APP_DATA_DIR`，以固定profile執行deploy、Artifact GET／HEAD與retention sweep。

量測來源：

- latency／throughput：harness monotonic timestamps。
- CPU：child process前後resource usage；per-operation除以completed count。
- peak RSS：定時process sampling加child final maxRSS，高水位不可用current RSS替代。
- event-loop delay：child diagnostic channel或metrics scrape，不新增產品控制route。
- temp／DB／WAL／artifact disk：owned temp root stat。
- fd：Linux `/proc/<pid>/fd`；macOS以`lsof -p`可用時量測，缺工具標unavailable。

Baseline JSON使用strict schema與atomic write；tracked JSON是比較唯一來源。Performance warning不進root `pnpm test` hard gate，quick profile可在專用CI job執行；既有memory／cleanup／scaling tests仍留mandatory root gates。

## Startup／Shutdown Landmines

- `METRICS_ENABLED`不可用`z.coerce.boolean()`，字串`"false"`會被當true。
- metrics port需與Management／Artifact port做啟動前collision validation。
- sampler／event-loop timer所有failure與close path都要stop，不能讓process掛住。
- shutdown先停止accept新HTTP，再drain已接受操作，停止scheduler／Audit cleanup／sampler，最後關SQLite；Audit不能在DB關閉後寫入。
- startup原錯誤與cleanup次要錯誤要同時保留，不能catch-all吞掉cleanup failure。
- Fastify automatic request logs可能帶raw URL／headers；production只發固定schema completion log，error details經root-aware sanitizer處理。
- known path redaction採longest-prefix-first，並處理nested `cause`／`AggregateError`。
- logger output failure不能遞迴呼叫自身。

## Test Reuse

- config：`apps/server/src/config.test.ts`
- application lifecycle：`apps/server/src/app.test.ts`
- scheduler：`apps/server/src/services/retention-scheduler.test.ts`
- coordinator：`apps/server/src/services/data-mutation-coordinator.test.ts`
- repository transaction／multi-connection：`apps/server/test/repositories/site-repository.test.ts`
- filesystem compensation：`apps/server/test/integration/publishing-compensation.test.ts`
- retention races：`apps/server/test/integration/retention-concurrency.test.ts`
- Demo lifecycle：`apps/server/test/integration/demo-seed-lifecycle.test.ts`
- OpenAPI/codegen drift：`scripts/api-generation.mjs`
- CLI exact output／installed binary：`scripts/cli-acceptance.mjs`

核心IT要用真SQLite、filesystem與HTTP；只有clock、timer、logger output adapter、metrics clock與browser／OS resource adapters使用fake。
