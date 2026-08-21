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

`component`是事件發生的元件分類，例如`http`、`publishing`、`storage`、`database`、`retention`、`scheduler`、`audit`。這是常見的低基數分類方式，方便篩選；不是SEV-0／SEV-1 incident等級。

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

回應若有`nextCursor`，以同一組filters取得下一頁：

```bash
page audit list --resource <site-id> --limit 100 --cursor '<next-cursor>' --json
```

Cursor snapshot固定10分鐘，不會滑動延長。到期後重新開始查詢。Cleanup pending期間新的首查會回503 `AUDIT_QUERY_TEMPORARILY_UNAVAILABLE`與`retryAfterMs`；CLI exit code是7。已建立的cursor可在期限內完成。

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

Structured logs、Audit與metrics都不取代外部備份、主機存取控制或正式incident response制度。
