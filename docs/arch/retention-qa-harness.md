# Retention QA Harness 架構

## QA 透過獨立程序控制時間，正式服務不增加測試入口

新增 root command `pnpm qa:retention`。它先建置 workspace，再啟動一個前景 QA harness process。該 process 使用既有 `createApplication` 組合正式的 Management API、Artifact API、SQLite、repository、filesystem storage 與 retention service；唯一替換的產品 dependency 是 clock 與 periodic timer。QA 另透過只綁定 loopback 的控制 listener 設定 clock，並明確要求執行一次真實 retention sweep。

控制 listener、mutable clock、token 與暫存目錄生命週期都放在 `scripts/`。`apps/server/src/main.ts`、`apps/server/src/app.ts`、`apps/server/src/config.ts` 和 `apps/server/dist/` 不 import 或註冊 QA 控制程式。正式 `pnpm start` 不認得 QA clock endpoint 或相關環境變數。

Harness 每次自行建立資料目錄、讓作業系統分配三個 ports，並產生新的 bearer token。它不接受 `APP_DATA_DIR` 或固定 port，因此不會連到既有本機資料。Ready file 是本次執行唯一的連線資訊來源；command 只把 ready file path 印到 terminal，不把 token 印進一般 log。

## Files

### 新增

```text
scripts/lib/retention-qa-control.ts
scripts/retention-qa-harness.ts
scripts/test/retention-qa-harness.test.sh
docs/operations/retention-qa-harness.md
```

### 修改

```text
package.json
docs/qa/site-retention-lifecycle.md
```

`scripts/lib/retention-qa-control.ts` 不 import 產品 service。它只提供 mutable clock、control request parser、bearer token 驗證、ready file 寫入與暫存目錄 ownership 檢查。`scripts/retention-qa-harness.ts` 是唯一知道控制介面與 `createApplication` 兩邊的 composition root。

`docs/qa/site-retention-lifecycle.md` 由獨立 QA 在實際走完 Journey 後更新；Implementer 不預先把 WARN 改成 PASS。

## Responsibility Map

| 元件 | 責任 | 不負責 |
|---|---|---|
| `createApplication` | 建立正式 Management/Artifact listeners、SQLite、filesystem、retention service 與 startup sweep | Clock 控制路由、token、QA 暫存目錄 |
| `QaMutableClock` | 回傳 process-local UTC 時間；以單調規則接受新時間 | 自動 sweep、讀寫 SQLite、讀取 wall clock 以外的外部狀態 |
| QA control parser | 驗證 method、path、authorization、content type、body size、JSON shape 與 UTC timestamp | 容錯轉型、忽略未知欄位、產品 error mapping |
| QA control coordinator | 同一時間只接受一個 clock mutation 或 sweep；shutdown 時等待正在執行的操作 | 排程週期、產品 mutation lock |
| QA control listener | 綁定 `127.0.0.1:0`，把已驗證操作交給 clock 或 `SiteRetentionService.sweep()` | Management、Artifact 或靜態檔案服務 |
| Ready publisher | 在 `0700` run directory 內，以 `0600` pending file 加 atomic rename 發布連線資訊 | 將 token 寫入 stdout 或 repository |
| Harness lifecycle | 建立並驗證專用 temp directory、組合服務、安裝 signal handler、依序 shutdown 與清除 | 使用使用者指定的資料目錄 |
| Shell regression | 從 ready file 取得連線資料，用 curl 走完整時間 Journey，唯讀檢查 SQLite/filesystem | 呼叫 repository method 或直接改 timestamp |

## Harness Interfaces

### Mutable clock 只允許時間保持不變或前進

既有產品介面保持不變：

```ts
type ServiceClock = {
  now(): Date;
};
```

Harness 內部實作額外方法，但不把它加入產品 domain：

```ts
type QaMutableClock = ServiceClock & {
  setNow(timestamp: string):
    | { kind: "updated"; now: string }
    | { kind: "backward"; current: string };
};
```

初始值是 harness 啟動時擷取一次的 wall-clock UTC timestamp。`now()` 每次回傳新的 `Date`，避免呼叫端修改 clock 保存的物件。`setNow` 只接受可由 `Date#toISOString()` 原樣 round-trip 的 `YYYY-MM-DDTHH:mm:ss.sssZ`；目標時間早於目前值時拒絕，等於目前值時視為成功但不改值。這個規則讓 QA 可以直接使用 Management response 的 `expiresAt` 或 `purgeAfter`，也能驗證 deadline equality。

Control request 與產品 request 可能同時抵達。Harness 不宣稱跨兩個 listeners 建立新的 distributed transaction；QA 應先完成 clock request，再發 sweep 或產品 request。控制 listener 本身以 single-flight coordinator 排除兩個控制操作互相穿插。

### Control HTTP protocol

Control listener 只綁定 `127.0.0.1` 且 port 設為 `0`。所有 route 都要求：

```http
Authorization: Bearer <本次 ready file 的 controlToken>
```

所有 response 都帶 `Cache-Control: no-store`。

Token 使用 `randomBytes(32)` 產生 256-bit 隨機值並以 base64url 表示。驗證時先將實際值與預期值各自做 SHA-256，再用 constant-time comparison 比對，避免不同長度繞過固定長度比較。缺少、重複、格式錯誤或 token 不符都回 `401`，且不讀 body、不改 clock、不執行 sweep。

| Method and path | Request | Success | Failure |
|---|---|---|---|
| `GET /clock` | 無 body | `200 {"now":"<UTC>"}` | `401` |
| `PUT /clock` | `{"now":"<UTC>"}` | `200 {"now":"<UTC>"}` | `400 INVALID_CONTROL_INPUT`、`409 CLOCK_CANNOT_MOVE_BACKWARD`、`409 CONTROL_BUSY` |
| `POST /sweep` | `{}` | sweep 完成後回 `200 {"now":"<UTC>","sweep":"completed"}` | `400 INVALID_CONTROL_INPUT`、`409 CONTROL_BUSY`、`500 SWEEP_FAILED` |

Mutation request 使用 `application/json` media type。Listener 最多讀取 1 KiB；超過上限就中止讀取並回 `413`。JSON 是 object，key 集合要與表中的 schema 完全相同；缺欄位、未知欄位、array、primitive、無法解析的 JSON、非 canonical UTC timestamp 都回 `400`。失敗 response 固定使用：

```json
{
  "error": {
    "code": "INVALID_CONTROL_INPUT",
    "message": "Control request must contain only a canonical UTC now timestamp"
  }
}
```

不同 failure 使用對應 code 與穩定 message，不附 stack trace。`/sweep` 直接 await 既有 `SiteRetentionService.sweep()`；成功 response 的 `now` 是該次 sweep 使用的 clock 值。Sweep error 會保留在 server log 並回 `500`，不假裝成功。

其他 method/path 回 `404`。Control endpoint 不掛在 Management 或 Artifact Fastify instance，因此兩個產品 origins 即使猜到 `/clock` 或 `/sweep` 也只會得到既有 `404`。

### Ready file 是唯一的連線與資料位置契約

Ready file schema 使用 exact object，第一版如下：

```ts
type RetentionQaReadyState = {
  schemaVersion: 1;
  runId: string;
  pid: number;
  startedAt: string;
  clockNow: string;
  managementOrigin: string;
  artifactOrigin: string;
  artifactPublicBaseUrl: string;
  controlOrigin: string;
  controlToken: string;
  dataDirectory: string;
  databasePath: string;
  artifactsDirectory: string;
};
```

Harness 建立 `${tmpdir}/static-html-retention-qa-<random>/` 後立即設成 mode `0700`。Ready publisher 在該目錄寫入帶 run ID 與 PID 的 pending filename，使用 `flag: "wx"`、mode `0600`，完成 `fsync` 後 rename 成 `ready.json`。Rename 與 ready file 位於同一個 filesystem，因此 consumer 不會讀到半份 JSON。Publisher 再 `stat` 確認 final file 仍是 regular file 且 mode 不寬於 `0600`，最後才印出：

```text
Retention QA ready file: /absolute/path/to/ready.json
```

Ready file 只在三個 listeners 已 listen 且 startup sweep 已完成後發布。QA 看到檔案即可開始，不需要解析 server log 猜測何時 ready。

目前 `createApplication` 在 bind port `0` 前就需要 `artifactPublicBaseUrl`，因此產品 response 中的 `artifactUrl` 仍使用 harness 固定的不可解析 public origin；ready file 同時提供實際的 `artifactOrigin`。QA 以 response URL 的 path 加到 `artifactOrigin` 發 request，與現有 acceptance server 的 mapping 相同。Harness 不為此修改產品 query service，也不把測試 port 寫回產品 aggregate。

## Explicit Opt-in 與 Production Isolation

啟動方式固定為：

```bash
pnpm qa:retention
```

Root script 定義為：

```json
{
  "qa:retention": "pnpm build && node --experimental-strip-types scripts/retention-qa-harness.ts"
}
```

執行一般 `pnpm start`、`pnpm dev`、server package 的 `start` 或直接執行 `apps/server/dist/main.js` 都不會載入 `scripts/retention-qa-harness.ts`。不新增 `QA_MODE`、`CLOCK_CONTROL` 或可由 production env 誤開的 feature flag。

Harness 只從 `apps/server/dist/app.js`、`dist/config.js` 與正式 paths import 已建置的產品 composition。正式 server build 的 `rootDir` 仍是 `apps/server/src`，不包含 `scripts/`；formal `main.ts`、`app.ts`、`config.ts` 和它們的 transitive imports 不反向 import `scripts/lib/retention-qa-control.ts`。Regression 以靜態 import 檢查保護這條邊界。

Harness 若偵測到 `APP_DATA_DIR` 已設定就直接拒絕啟動，避免操作者以為它會使用該目錄。Harness 先把 temp path、loopback hosts、兩個不同的 placeholder ports 與 `.invalid` public origins 交給 `loadConfig`，保留正式 config validation 與 defaults；驗證成功後才像現有 acceptance server 一樣，把兩個 runtime listener ports 覆寫成 `0`。實際 `AppConfig` 只使用：

- 新建 temp root 下的 `data/`。
- `MANAGEMENT_HOST=127.0.0.1`、驗證用 placeholder port `3000`、runtime port `0`。
- `ARTIFACT_HOST=127.0.0.1`、驗證用 placeholder port `3001`、runtime port `0`。
- 互不衝突的固定 `.invalid` public origins。
- 正式 upload limits、default retention 與 sweep interval defaults。

Control listener 也只能是 `127.0.0.1:0`。Config 或 CLI 不提供改成 `0.0.0.0`、固定 port 或既有 data directory 的參數。

## Startup 與 Cleanup 不留下仍可操作資料庫的 listener

### Startup sequence

1. 確認這是專用 harness entry point，且沒有 `APP_DATA_DIR` override。
2. 產生 `runId`、bearer token 與 initial UTC time。
3. 在 canonical OS temp directory 下建立 run directory，記住其 device/inode，寫入只含 run ID 的 `0600` ownership marker。
4. 以 `loadConfig` 驗證 hard-coded safe values，覆寫兩個 listener ports 為 `0`，再以 `QaMutableClock` 和 inert `SchedulerTimer` 呼叫 `createApplication`。
5. `application.start()` 執行真實 startup sweep，再 listen Management 與 Artifact ports。
6. 建立 control listener，綁定 loopback port `0`。
7. 從三個實際 socket addresses 組成 ready state，以 atomic write 發布 `ready.json`。
8. 安裝並等待 `SIGINT`、`SIGTERM`；若 listener 或 ready publication 失敗則進入相同 cleanup path。

Inert timer 只阻止 wall-clock interval 在 QA 步驟之間自行觸發。`RetentionScheduler.start()` 的第一次 sweep 仍會真的執行，之後每次 `POST /sweep` 也走同一個 `SiteRetentionService`。Harness 不 mock repository、database、storage、reader 或 HTTP controller。

### Shutdown sequence

1. 停止 control listener 接受新連線。
2. 等待正在執行的 clock operation 或 sweep 完成。
3. 呼叫 `application.close()`；它先停止 retention scheduler，再關 Management/Artifact listeners，最後關 SQLite。
4. 確認三個 listener sockets 都已關閉。
5. 重新 `lstat` run directory，確認不是 symlink、device/inode 與 startup 記錄相同、real path 仍直接位於 canonical temp directory，且 ownership marker 的 run ID 相同。
6. 條件全部成立才 recursive remove run directory；任一條件不成立就保留資料並將 cleanup failure 寫到 stderr，不擴大刪除範圍。

Signal handler 不直接呼叫 `process.exit()`。它只啟動一次 async shutdown，設定 exit code，讓 Node 等待 close 完成。Startup 部分完成後才失敗也走相同 sequence。Ready file 位於 run directory，所以成功 cleanup 後會一起消失。

作業系統對 sequential `port: 0` 可以再次分配同一個數值，程式無法承諾「下一次數字一定不同」。本功能保證不保存或要求上次的 port；regression 同時啟動兩個 harness，因 listener 同時存在，三組實際 ports 應互不衝突。Token 與 run ID 每次都不同，舊 token 對新 control listener 回 `401`。

## Journey Data Flow

```mermaid
sequenceDiagram
    participant Q as QA client
    participant C as QA control listener
    participant M as Management listener
    participant S as SiteRetentionService
    participant R as SQLite repository
    participant F as Artifact filesystem
    participant A as Artifact listener

    Q->>M: POST Site with HTML and relative asset
    M->>R: Create Site, deployment, retention row
    M->>F: Promote artifact files
    Q->>A: GET HTML and asset
    A->>R: Record valid access activity
    Q->>C: PUT clock to expiresAt
    C-->>Q: Clock updated
    Q->>C: POST sweep
    C->>S: sweep using controlled now
    S->>R: Active to Expired
    Q->>M: GET detail
    M-->>Q: Expired and purgeAfter
    Q->>A: GET artifact
    A-->>Q: Empty 404
    Q->>M: POST restore before purgeAfter
    M->>R: Expired to Active
    Q->>A: GET original asset
    A-->>Q: Original content
```

第二個 Site 延續同一 causal chain，但 clock 前進到 `purgeAfter` equality。Restore 先回 404；`POST /sweep` 再由 repository cascade 刪 metadata/deployments，storage 移除 Site directory。QA 最後用舊 slug 建立新的 Site，並比較 Site ID、deployment ID、version 及內容，不能只看 `201`。

所有產品 mutation 都經 Management 或 Artifact HTTP listener。QA 可用 ready file 中的 `databasePath` 開 SQLite read-only connection，並讀取 `artifactsDirectory`；檢查期間不執行 INSERT、UPDATE、DELETE、migration 或直接改 timestamp。

## Real 與 Test-only Boundaries

| Boundary | Harness 使用 |
|---|---|
| Management/Artifact networking | 真實 Fastify TCP listeners |
| Upload/ZIP validation | 真實 multipart、upload policy 與 ZIP extractor |
| Metadata | 真實 temporary SQLite file、migrations 與 foreign keys |
| Artifact content | 真實 temporary filesystem、storage 與 reader |
| Lifecycle | 真實 repository conditional transactions 與 `SiteRetentionService.sweep()` |
| Mutation ordering | 真實 `DataMutationCoordinator` |
| IDs | 正式 ID generator |
| Clock | Test-only process-local mutable adapter |
| Periodic timer | Test-only inert adapter；startup sweep 與 control-triggered sweep 保持真實 |
| Control listener/token/ready file | Test-only，僅存在 `scripts/` composition |

這個邊界讓 QA 驗證的是公開產品行為與真實 persistence causal chain，不是 fake repository 的預期回傳。同時不需要在 production API 留下改時間的入口。

## Build Sequence

每一步完成後先跑該責任面的測試，再進下一步。

1. **Control primitives**：新增 `QaMutableClock`、strict request parser、constant-time bearer validator 與 single-flight coordinator。用 Node test 驗證 canonical UTC、equality、倒退、未知欄位、oversize、invalid JSON、缺少或錯誤 token。
2. **Owned run directory and ready publication**：新增 `0700` temp root、ownership marker、`0600` atomic ready write、device/inode/realpath cleanup guard。測試 pending file 不會被 consumer 看見，cleanup 不會刪除被替換或 marker 不符的 directory。
3. **Harness composition**：以 built `createApplication` 組合 mutable clock、inert timer 與三個 loopback port `0` listeners；完成 startup/partial-failure/signal shutdown。
4. **Interactive command**：加入 `pnpm qa:retention`，ready 後只印 path，補操作手冊中的 curl 方式與 artifact URL mapping。
5. **Black-box regression**：新增 shell test，啟動真實 harness，從 ready file 讀取 endpoints/token，走 expire、期限前 restore、equality reject、purge、SQLite/filesystem deletion 與 slug reuse。
6. **Root gate and independent QA**：把 regression 納入 `pnpm test`，再由 IamQA-agent 只依 design 與 operations manual 執行 L1–L4，最後更新 QA report。

## Tests and Root Gate

### Control 與 lifecycle tests

- Valid token 的 `GET /clock` 回 initial canonical UTC；missing/wrong/stale token 回 401，clock 不變。
- `PUT /clock` 接受 equality 與 forward timestamp；拒絕 backward、invalid date、offset date、unknown/missing keys、array、malformed/oversize JSON，失敗後 `GET /clock` 不變。
- Invalid clock request 不會執行 sweep。測試先建立 due Site，再送 invalid request，確認仍是 Active。
- 兩個 control mutation 同時抵達時，一個完成、另一個回 `CONTROL_BUSY`；不出現半套 clock/sweep state。
- Ready file 只能在三個 listeners ready 後出現，內容符合 exact schema，mode 是 `0600`；run directory mode 是 `0700`。
- SIGTERM 與 startup partial failure 都會關 listeners/DB 並刪除 owned temp root。替換 directory identity 或 ownership marker 時只回報錯誤，不 recursive delete。
- Production import graph 與 built server artifact 都不包含 QA control module 或 `/clock`、`/sweep` route registration。

### Black-box retention regression

`scripts/test/retention-qa-harness.test.sh` 不 import repository 或 service。它只做以下操作：

1. 啟動 harness，等待 ready file。
2. 發布含 `index.html` 與相對路徑 asset 的 ZIP，透過 actual Artifact listener 讀到兩份 marker。
3. 設為 1 天 retention，前進至 `expiresAt`，要求 sweep，確認 detail 是 Expired、artifact 是空 body 404、SQLite rows 與 Site directory 仍存在。
4. 前進至 `purgeAfter` 前的固定時刻，透過 Management API restore，確認原 Site/deployment IDs 與兩份 artifact markers 不變。
5. 建立第二個 Site，前進至 expiry 並 sweep，再前進到 `purgeAfter` equality。確認 restore 404；sweep 後 Management/Artifact 404，SQLite Site/retention/deployment rows 為零，Site directory 不存在。
6. 以同 slug 建立新 Site，確認 Site/deployment IDs 都不同、version 從 1 開始且內容是新 marker。
7. 啟動第二個 concurrent harness，確認 run ID/token/temp root 和仍在使用的 ports 都不同；舊 token 對第二個 control origin 回 401。
8. 結束兩個 processes，確認 endpoints 無法連線且兩個 run directories 都不存在。

SQLite inspection 用 read-only connection，query 的 expected values 來自 Journey 建立回應中的 Site/deployment IDs；不以產品 query helper 計算 expected result。

Root scripts 調整為：

```json
{
  "test:scripts": "bash scripts/test/process-cleanup.test.sh && pnpm build && bash scripts/test/retention-qa-harness.test.sh"
}
```

因此既有 `pnpm test` 必定執行 harness regression；不能只在手動 QA 時執行。`pnpm typecheck` 仍透過 `tsconfig.scripts.json` 檢查新增 TypeScript scripts。

## QA Acceptance

獨立 QA 使用 `pnpm qa:retention`，只從 [design](/Users/maple/Desktop/self-hosted-page/docs/design/retention-qa-harness.md) 與新增 operations manual 推導情境，不讀本文件或產品程式碼。以下證據齊全後，原 retention QA 報告中的時間 Journey 才可由 WARN 改為 PASS：

- Expiry 是透過 control clock 加真實 sweep 發生，不是直接更新 SQLite。
- Grace 期間 restore 沿用同一 Site、active deployment、HTML 與相對 asset。
- `now == purgeAfter` 的 restore 回產品 `404 SITE_NOT_FOUND`，且 sweep 前檔案仍在。
- Sweep 後 metadata、全部 deployment rows 與 Site artifact directory 都消失。
- 同 slug 新建成功，且 IDs、history 與內容不沿用舊 Site。
- 缺少、錯誤與上一輪 token 都無法改 clock 或 lifecycle。
- Harness 結束後 listeners、SQLite connection 與 owned temp root 都已清除。

AuthN/AuthZ、Private Site、owner/non-owner、System Demo 與 Dashboard Expired UI 不在這個 harness 的驗收範圍，原 QA report 對這些項目維持未覆蓋狀態。

完成前執行：

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm coverage
pnpm acceptance
pnpm demo:check
python3 ~/.claude/hooks/lint_doc.py docs/arch/retention-qa-harness.md
git diff --check
```
