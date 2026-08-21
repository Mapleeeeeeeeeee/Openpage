# 可觀測性、Audit 與效能操作手冊

## 預設會寫 JSON log 與 SQLite Audit，metrics 需手動啟用

服務的三種觀測資料用途不同：

- Structured log：用 request ID／correlation ID追查單次操作，輸出到 stdout或stderr。
- Audit：保存管理操作與automatic lifecycle結果，寫入服務的SQLite database。
- Metrics：查看process與各元件趨勢；預設關閉，啟用後只綁定loopback listener。

第一版沒有登入。Audit只能區分`anonymous`與`system`，不能確認實際是哪一位人員操作。Audit是application-level evidence；擁有主機或database權限的人仍可修改資料。

## Log level描述營運狀態，不等同incident severity

Production每行log都是一個JSON object。Application不輪替檔案；由systemd、launchd、Docker或其他process supervisor保存與輪替。

| Level | 用途 |
|---|---|
| `info` | 成功、預期的400／404／409、Audit cleanup pending等正常產品結果 |
| `warn` | 413／422安全限制、SQLite busy、network timeout等值得觀察但可局部恢復的結果 |
| `error` | cleanup、reconcile、unexpected 500等操作失敗 |
| `fatal` | config、migration、integrity或listener startup failure，process無法正常啟動 |

`component`是事件發生的元件分類，例如`application`、`http`、`publishing`、`storage`、`database`、`retention`、`scheduler`、`audit`、`metrics`。這是常見的低基數分類方式，方便篩選；不是SEV-0／SEV-1 incident等級。啟動失敗會標示實際失敗的元件；config等無法歸到子元件的錯誤使用`application`。

常用欄位：

```text
timestamp
level
component
event
operation
requestId
correlationId
outcome
errorCode
retryable
durationMs
```

API response的`X-Request-Id`可直接對應log的`requestId`。同一操作內的HTTP、publishing、storage與database event共用`correlationId`。

Log不保存Authorization、token、request body、Artifact內容、Artifact URL、filename、Site name／label或未遮罩的workspace/data絕對路徑。Internal error只保留class、辨識過的system code與已遮罩stack frames。

## Audit預設保留90天

設定：

```dotenv
AUDIT_RETENTION_DAYS=90
```

有效值是1到3650的十進位整數。非法值會使Server啟動失敗。到期判定使用UTC毫秒；cleanup每30分鐘執行，啟動時也會執行一次。

查詢一頁Audit：

```bash
page audit list
page audit list --since 24h
page audit list --action deployment.published
page audit list --resource <site-id>
page audit list --outcome failed
page audit list --limit 100 --json
```

`--since`格式為正整數加`s`、`m`、`h`、`d`或`w`，例如`30m`、`24h`、`7d`；duration不能大於目前Unix時間。`--limit`預設100，合法範圍1到500。`--action`與`--outcome`只接受下方列出的固定值。Filters可組合；`--cursor`只能與`--limit`併用，不能再帶`--since`、`--action`、`--resource`或`--outcome`。

回應若有`nextCursor`，以同一組filters取得下一頁：

```bash
page audit list --resource <site-id> --limit 100 --cursor '<next-cursor>' --json
```

Cursor snapshot固定10分鐘，不會滑動延長；恰好到期即失效。Cursor內容被修改、搭配不同limit或filters、或找不到對應lease時回400 `INVALID_INPUT`。Cleanup pending期間新的首查會回503 `AUDIT_QUERY_TEMPORARILY_UNAVAILABLE`與`retryAfterMs`；CLI exit code是7。已建立的cursor可在期限內完成。

Audit actions：

```text
site.created
deployment.published
deployment.rolled_back
retention.changed
site.restored
site.expired
site.purged
site.deleted
system_demo.seeded
system_demo.updated
```

`site.deleted`是使用者manual delete；`site.purged`是retention grace period結束後的永久刪除。Site刪除後，Audit會依自己的保留期限繼續存在。

Audit metadata依action使用固定欄位，UTF-8編碼後最多4096 bytes；4096可接受，4097會拒絕。Metadata不保存token、body、Artifact內容、URL、filename、name、label、完整error message、stack或未遮罩path。

會改變資料的操作若因Audit insert失敗而fail closed，client收到500 `INTERNAL_ERROR`。若底層原因是SQLite busy／locked，operational event標示`warn`與`retryable=true`；其他未分類的insert failure標示`error`與`retryable=false`。已經被產品規則拒絕、且沒有改資料的request，Audit再失敗時仍保留原本的400／404／409／413／422／500 response。

## `/metrics`只在啟用後綁定127.0.0.1

設定：

```dotenv
METRICS_ENABLED=true
METRICS_PORT=9464
```

讀取：

```bash
curl --fail http://127.0.0.1:9464/metrics
```

Management與Artifact origins不提供`/metrics`；metrics listener也不提供Management API或Artifact內容。Port與Management／Artifact port衝突時，Server會停止啟動並清理已建立的resources。

重要metrics：

| 問題 | Metrics |
|---|---|
| HTTP是否變慢或失敗 | `page_http_requests_total`、`page_http_request_duration_seconds`、`page_http_requests_in_flight` |
| Artifact讀取量 | `page_artifact_requests_total`、`page_artifact_request_duration_seconds`、`page_artifact_bytes_served_total` |
| Publish與storage | `page_publish_operations_total`、`page_publish_duration_seconds`、`page_storage_operation_duration_seconds`、`page_storage_failures_total` |
| Mutation是否排隊 | `page_mutation_queue_depth`、`page_mutation_wait_duration_seconds` |
| SQLite是否忙碌 | `page_sqlite_transaction_duration_seconds`、`page_sqlite_busy_total` |
| Audit是否漏寫或cleanup失敗 | `page_audit_writes_total`、`page_audit_write_failures_total`、`page_audit_cleanup_consecutive_failures`、`page_audit_cleanup_pending` |
| Retention是否持續執行 | `page_retention_last_run_timestamp_seconds`、`page_retention_last_success_timestamp_seconds`、`page_retention_consecutive_failures` |
| Process資源 | `page_process_resident_memory_bytes`、`page_process_heap_used_bytes`、CPU user/system totals、10／60秒CPU ratio、event-loop lag、uptime |

CPU window啟動後尚未累積完整資料時，對應`*_available`是0。10秒／60秒window完成後才可解讀ratio；ratio `1.0`代表約一個logical core全忙，多執行緒工作可能高於1。

Metrics labels只使用plane、operation、method、status class、source kind、outcome及component等低基數分類。Site ID、slug、deployment ID、request ID、filename、URL與error message不作label。

## Quick可日常執行，Full留給release或scheduled job

日常baseline run：

```bash
pnpm perf:quick
```

完整run與驗證：

```bash
pnpm perf:full:verify
```

Full包含17個workloads、25 MiB HTML、25 MiB ZIP／100 MiB expanded、1,000 files、4 concurrent deploys、50 readers、10,000 Site retention與300秒soak。在目前開發機的實測約12分鐘；runner應預留至少一小時，避免環境較慢時被外部job timeout中止。

`pnpm perf:full`只執行full-v1量測。`pnpm perf:full:verify`先執行同一profile，再驗證17個workloads、300秒soak、cleanup與三組hard suites；release與scheduled job使用後者。成功verify後，`latest.json`保存該次full結果，`full-verify.json`保存其SHA-256與hard-suite receipt。隨後執行baseline update會讀到同一份已驗證full結果。

輸出位置：

```text
performance-results/latest.json
performance-results/latest.md
performance-results/full-verify.json
```

`performance-results/`不進Git。JSON是machine-readable來源；Markdown供人閱讀。每個workload分開記錄Server與CLI CPU／RSS、latency、throughput、event-loop、FD及disk。Temporary disk使用storage lifecycle的exact high-water；database／WAL／SHM／artifacts標示為sampled high-water。

Hard failure包含：

- sample不足或run incomplete。
- child、listener、lock或temp root未清除。
- FD、disk或資料一致性不符合invariants。
- 128 MiB upload RSS、publishing atomicity或artifact scaling既有hard suite失敗。

相同machine fingerprint且明確選擇baseline時，latency、CPU、throughput、RSS、event-loop與queue wait退化超過20%只標warning，不會把warning冒充hard failure。

## 只有人工確認後才更新baseline

先執行quick或full，再指定名稱：

```bash
pnpm perf:baseline:update -- --name local-macbook
```

這會從`performance-results/latest.json`產生：

```text
performance-baselines/local-macbook.json
docs/performance/local-macbook.md
```

後續比較需明確指定：

```bash
pnpm perf:quick -- --baseline local-macbook
pnpm perf:full -- --baseline local-macbook
```

Fingerprint不同、沒有baseline或欄位unavailable時只標示incomparable，不產生虛假的改善／退化百分比。不要提交未經人工確認的baseline。

Baseline檔損壞、名稱不合法、schema或profile不符時，performance command非零退出且不使用該檔比較；已完成的current report仍留在`performance-results/`供診斷。

Profile v1的固定minimum samples與warmup也會寫入`latest.json`。Quick有8個workloads：deploy每組warmup 1、至少5個完成操作；read每組warmup 20 requests、至少200 requests；retention每組warmup 1、3個sweeps。Full有17個workloads：deploy每組warmup 2、至少20個完成操作；read warmup 5秒後量測30秒且至少1,000 requests；retention warmup 1後量測5個sweeps；另有300秒c50 soak。Comparator resolution floors是latency／event-loop／queue 1 ms、CPU 100 µs/op、throughput 0.01 req/s或MiB/s、RSS 1 MiB。

## 常見故障先看固定訊號

| 現象 | 檢查 |
|---|---|
| Server啟動失敗 | stderr最後一筆`fatal` JSON；檢查config、migration與port collision |
| CLI顯示Request ID | 以相同`requestId`搜尋Server JSON logs，再沿`correlationId`串起子事件 |
| Audit查詢暫時503 | 讀`retryAfterMs`，等待cleanup完成後重新開始查詢；不要重用過期cursor |
| Retention似乎沒跑 | 比較last-run與last-success timestamp，查看consecutive failures |
| CPU ratio unavailable | 等待完整10秒／60秒window；確認metrics sampler仍啟用 |
| Performance run拒絕啟動 | 確認沒有另一個run持有`.benchmark.lock`；不要手動刪除live owner lock |
| Full report沒有百分比 | 沒有指定baseline、fingerprint不同或欄位低於resolution floor時屬正常 |

Server收到SIGINT或SIGTERM時會停止三個listeners接收新連線、排空已接受操作、停止scheduler與sampler，最後關閉SQLite；正常shutdown exit code是0。Performance commands收到SIGINT／SIGTERM時分別使用130／143，並清除child、listeners、lock與owned temp root。

Structured logger本身無法序列化或寫出log時，會直接向stderr嘗試寫一行固定fallback：

```json
{"level":"error","component":"http","event":"structured_logger.failed"}
```

Fallback不包含原error內容。stdout同步write失敗或發出非同步`error`時最多嘗試一次fallback；stderr也失敗時停止輸出，不會遞迴或使Server因未處理的stream error結束。

Structured logs、Audit與metrics都不取代外部備份、主機存取控制或正式incident response制度。
