# 可觀測性、稽核與效能基準

## 背景與問題

服務目前已有API error contract、request ID、Fastify logs，以及publishing、retention與scheduler的warning／error記錄；大型upload也有128 MiB file-backed與backpressure測試。這些證據能保護單一行為，但還不能回答日常營運問題：一個deploy在哪一層失敗、同類錯誤是否持續增加、mutation lock讓使用者等多久、目前RAM與CPU多少、retention sweep在資料變多後是否退化。

本功能補上三種互補能力：供debug使用的structured logs、預設保留90天的SQLite Audit，以及本機可查的Prometheus metrics。另提供可重複執行的效能harness，量測RAM、CPU、latency、throughput、event-loop lag與disk growth，產生帶硬體資訊的baseline report。

本功能不導入ELK、Grafana或OpenTelemetry，也不更換Node 24、pnpm或SQLite。效能數字只代表記錄中的測試環境，不直接宣稱production capacity。

## 使用者角色

- 開發者：以request ID追查一個request跨HTTP、publishing、storage與database的失敗原因。
- 維運者：查看服務目前的request量、錯誤率、RAM、CPU、queue wait、SQLite busy與retention狀態。
- 稽核人員：查詢管理操作與automatic lifecycle事件，確認哪一類actor在什麼時間對哪個資源做了什麼，以及結果為何；登入完成前不能歸責到特定人員。
- 效能維護者：在固定環境執行quick／full benchmark，比較新版本與既有baseline的資源使用與速度。
- CI：攔截memory、file descriptor、temp data、資料一致性與演算法退化，不因不同硬體的絕對速度直接阻擋交付。

## 需求情境

- 開發者：When 使用者回報deploy失敗，I want to 用request ID看到完整操作結果與已遮罩的server diagnostics，so I can 定位是input、queue、SQLite、storage或cleanup失敗。
- 維運者：When 服務感覺變慢，I want to 查看metrics，so I can 判斷是request增加、event loop延遲、mutation queue或database busy。
- 稽核人員：When Site被rollback、restore、delete或purge，I want to 查詢保留下來的Audit event，so I can 確認動作、時間、資源、結果與request ID。
- 效能維護者：When 版本加入新的storage、logging或metrics邏輯，I want to 重跑相同workload，so I can 比較RAM、CPU、latency與throughput是否退化。
- CI：When 程式重新引入完整upload buffering、fd leak、temp leak或平方級演算法，I want to 讓mandatory gate失敗，so I can 在交付前阻止regression。

## 設計意圖

- 公開API錯誤與營運分級分開：client繼續依賴ErrorCode、HTTP status、message與details；log level、component、event及retryable只供營運使用。
- 不先導入SEV-0／SEV-1：目前沒有值班與incident流程，先用debug／info／warn／error／fatal即可。
- Debug logs與Audit分開：logs用於診斷並由外部process supervisor保存／輪替；Audit進SQLite並有明確、預設90天的可設定保留期限。
- Audit只記管理與lifecycle事件：每次Artifact GET／HEAD由metrics統計，避免一個頁面的assets產生大量Audit rows。
- Audit在Site刪除或purge後仍保留：刪除事件本身是重要稽核證據。
- System Demo不排除：seed、update與被拒絕的管理操作同樣寫Audit，並以`isSystem` metadata標示。
- Audit是application-level evidence：第一版不宣稱能防止擁有主機權限的人直接修改SQLite，也不宣稱anonymous event能識別實際操作者。
- Metrics使用獨立loopback listener：預設不啟動，不掛在可能經Tunnel暴露的Management／Artifact origin。
- Metric labels只使用低基數分類：Site ID、slug、URL、filename、request ID及error message不進labels。
- Metrics是process lifetime觀測值：未接Prometheus Server時可直接curl；process restart後counter重置是預期行為。
- 絕對效能不作跨硬體hard gate：CPU、latency與throughput只在相同machine fingerprint下比較，退化超過20%標示warning。
- Memory、fd、temp cleanup、資料一致性與演算法複雜度維持hard gate。
- Node 24＋pnpm是本次baseline：Bun package manager、runtime與`bun:sqlite`另做獨立spike，不能混入這份基準。

## API錯誤與營運分級

Client-facing error維持既有contract：

```text
ErrorCode + HTTP status + message + details
```

Operational event另帶：

```json
{
  "level": "error",
  "component": "storage",
  "event": "deployment.publish.failed",
  "retryable": false,
  "requestId": "...",
  "operation": "createDeployment",
  "correlationId": "...",
  "errorCode": "INTERNAL_ERROR"
}
```

`operation`是固定的OpenAPI operation／job名稱；`correlationId`是每次管理操作或system job產生的唯一值。HTTP事件同時帶Fastify `requestId`，跨HTTP以外的子事件沿用相同`correlationId`。

`retryable`固定為boolean，表示在使用者不修改input的情況下，完全相同操作是否可在暫時性條件消失後安全重試。SQLite busy、network timeout、cleanup、reconcile failure及`AUDIT_QUERY_TEMPORARILY_UNAVAILABLE`為`true`；成功、所有400／404／409／413／422、migration／integrity／startup failure為`false`。未預期500預設`false`，只有被明確分類為暫時性infra error的code才可為`true`，而不是只依HTTP 500猜測。

### Log level規則

| 情況 | Level | Retryable | 單次是否告警 |
|---|---|---:|---:|
| 正常成功 | info | false | 否 |
| 預期的400／404／409 | info | false | 否 |
| 413／422安全限制 | warn | false | 否；高比例才關注 |
| SQLite busy／network timeout | warn | true | 否；持續發生才關注 |
| Audit cleanup pending 503 | info | true | 否 |
| Cleanup／reconcile失敗 | error | true | 是 |
| 未預期500 | error | false；只有明確暫時性infra code為true | 是 |
| Migration、FK integrity或無法啟動 | fatal | false | 是 |

Log level不寫進API response。未來若建立正式alert與值班制度，再另行定義incident severity。

### Component與event

`component`使用固定集合：

```text
application
http
publishing
artifact
storage
database
retention
scheduler
audit
metrics
cli
```

`event`描述已發生的動作，例如：

```text
site.created
deployment.published
deployment.rolled_back
retention.changed
site.expired
site.restored
site.purged
site.deleted
audit.write.failed
```

## Structured Logs

Production logs以單行JSON寫至stdout／stderr。Application不實作file rotation；launchd、systemd、Docker或未來部署平台負責保存、輪替與傳送。Development可保留適合人閱讀的輸出。

每個request completion log至少包含：

- timestamp。
- level。
- requestId。
- operation固定route／job名稱。
- correlationId。
- method與status class。
- durationMs。
- outcome。
- component與event。
- errorCode與retryable；只有失敗時出現。

Publishing／retention／cleanup等非HTTP事件沿用相同欄位命名。未預期error的sanitized stack只留在server log，client仍收到generic response。

Logs不保存：

- Authorization header、access token或refresh token。
- HTML、ZIP、request body或Artifact內容。
- 未遮罩的data directory或workspace絕對路徑。
- Config secret。
- 高基數或敏感值不作Metric label；允許的internal log correlation fields依下段allowlist處理。

Internal log可以包含application source stack、Error class、sanitized message、errno／SQLite code、Site／Deployment UUID及request correlation。已知workspace與data directory prefix分別替換成`$APP_ROOT`與`$APP_DATA_DIR`。Site ID、deployment ID與actor ID可以作為log field，但不能成為metric label。Artifact URL、filename、user-provided name／label預設不記錄；若日後需要，另定redaction規則。

## SQLite Audit

Audit事件至少包含：

```text
id
occurredAt
requestId
correlationId
actorType
actorId
action
resourceType
resourceId
outcome
errorCode
metadata
```

目前沒有登入：

```text
actorType = anonymous | system
actorId = null
```

`correlationId`是每次管理操作或system job產生的非空唯一值。HTTP事件同時保存非空`requestId`；沒有HTTP request的automatic lifecycle／seed事件使用`requestId = null`。`resourceId`在identity已配置後為非空；尚未配置Site ID就被拒絕的create使用`resourceId = null`，並由`correlationId`串聯同一次嘗試。除`actorId`、`requestId`與上述create-before-ID的`resourceId`外，固定schema欄位都有值。

因此第一版Audit只能區分anonymous request與system action，不能回答是哪一位人員。未來Auth上線後，user event才使用不可變actor identity；身份格式由Auth feature定義。

### Audit actions

記錄以下成功、拒絕與失敗事件：

- Site create。
- Deployment publish。
- Rollback。
- Retention change。
- Restore。
- Expire。
- Purge。
- Manual delete。
- System Demo seed／update。
- 對System Demo執行而被拒絕的rollback、retention、restore或delete。

`site.deleted`表示使用者觸發的manual delete；`site.purged`表示retention grace period結束後的lifecycle永久刪除。兩者都會移除產品資料，但Audit action保持區分。

不寫入Audit table：

- Artifact GET／HEAD與每個asset request。
- Health或metrics request。
- 尚未送到Server的CLI local validation failure。
- 沒有建立或更新資料的System Demo unchanged check。

### Audit write failure政策

會改變Site、Deployment、Retention或lifecycle的操作採fail closed：Audit row與metadata mutation在同一個SQLite transaction；Audit insert失敗時mutation rollback。若filesystem已prepare／promote，沿用既有compensation清除本次產物，原active與files保持不變。

Fail-closed actions包含create、publish、rollback、retention change、restore、delete、expire、purge及System Demo seed／update。

原本就被拒絕或失敗、且沒有改變資料的request採best effort Audit。Audit write再失敗時，client仍收到原本的400／404／409／413／422／500結果；Server另外記錄`audit.write.failed` operational error並增加failure metric，不能靜默忽略。Audit failure本身不把預期業務拒絕改成另一種client response。

Audit cleanup failure不影響Site資料；保留舊Audit並在下一輪重試。

### 保留與清理

預設：

```text
AUDIT_RETENTION_DAYS=90
```

有效值為`1..3650`的十進位整數；缺值使用90。空字串、0、負數、小數、超過3650或其他格式會使Server啟動失敗，不回退到default。

Audit使用UTC毫秒時間。當`occurredAt <= now - AUDIT_RETENTION_DAYS`時event到期。Server每次啟動先清一次，之後每30分鐘清一次。Cleanup開始時若有未到期的Audit query snapshot lease，Server進入cleanup-pending：停止核發新lease並以503 `AUDIT_QUERY_TEMPORARILY_UNAVAILABLE`拒絕新的首查，details包含最大剩餘`retryAfterMs`，operational event為`retryable=true`，CLI沿用既有server error exit 7；既有cursor可繼續讀取。最後一個既有lease完成或最長10分鐘到期後立即cleanup，不等待下一個30分鐘tick；因此正常情況最晚在cutoff後40分鐘清除。Cleanup完成後恢復首查。Cleanup失敗時保留資料並於下一輪重試。

Audit cleanup不受Site retention影響；Site被delete或purge後Audit仍保留，直到自己的期限。System Demo事件也使用相同期限。

清理舊Audit時只寫一筆operational log摘要，不再新增Audit event，避免cleanup事件無限產生新事件。

第一版不提供update Audit event的產品路徑。Audit retention cleanup是唯一application刪除路徑；直接擁有主機或database權限的人仍可修改資料，本功能不宣稱tamper-proof。

### Audit metadata規則

Metadata依action使用固定schema，序列化後最多4 KiB。允許的欄位只包含Site／Deployment ID、version、retention policy、isSystem、expected／actual active deployment ID及必要的result flag。

Metadata不接受任意JSON，也不保存token、Authorization header、request／response body、Artifact內容、URL、filename、name、label、完整error message、stack或未遮罩path。Error code與outcome使用Audit頂層欄位，不在metadata重複保存。

### Audit查詢

CLI提供：

```bash
page audit list
page audit list --since 24h
page audit list --action deployment.published
page audit list --resource <site-id>
page audit list --outcome failed
page audit list --json
```

查詢依`occurredAt DESC, id DESC`排序。第一次查詢取得當下已存在event的最大`(occurredAt, id)` tuple作為snapshot upper bound，並在SQLite建立自首次查詢起固定10分鐘到期的snapshot lease。Cursor是opaque值，包含lease identity、該upper-bound tuple及上一頁最後一筆tuple；下一頁同時套用snapshot upper bound與exclusive page boundary。Cleanup只等待進入pending前已核發的lease；pending期間不核發新lease，因此新event、retention cleanup或連續新查詢都不會讓既有snapshot跨頁漏列、重複或讓cleanup飢餓。Cursor不滑動延長lease；到期後使用回400 `INVALID_INPUT`，呼叫端在cleanup完成後重新開始查詢。

第一版在trusted Management plane提供；未來Auth上線後，owner只看自己的資源，跨使用者查詢由管理員權限feature定義。

## Metrics

Metrics使用獨立loopback listener：

```text
127.0.0.1:9464/metrics
```

預設：

```text
METRICS_ENABLED=false
```

未啟用時不建立listener。啟用時可直接curl，不要求安裝Prometheus Server。Listener啟動失敗時fail fast，不能讓操作者誤以為metrics可用。

### HTTP與Artifact

- Completed requests total。
- Request duration histogram。
- In-flight requests。
- Management與Artifact plane分類。
- Artifact GET／HEAD total、duration及bytes served。

### Publishing與Storage

- Publish operation total、duration、source kind及outcome。
- Upload bytes。
- Mutation coordinator queue depth與wait duration。
- Storage prepare／promote／remove／reconcile duration與failures。
- Cleanup／compensation failures。

### Database與Retention

- SQLite transaction duration。
- SQLite busy count。
- Retention sweep duration。
- Expired、restored、purged Site totals。
- Sweep及Audit retention cleanup failures。
- Retention last run與last successful run timestamp。
- Retention consecutive failure count。
- Audit cleanup last run、last successful run timestamp與consecutive failure count。

### Process

- Resident memory與heap used。
- Process CPU user／system time。
- Rolling process CPU utilization ratio：固定提供最近10秒與60秒兩個window；啟動後尚未累積完整window時附available=false，不以部分window冒充完整值。
- Node event-loop lag gauge。
- Uptime。

Metrics labels限於：

```text
plane
operation
method
status_class
source_kind
outcome
component
```

不使用以下labels：

```text
siteId
slug
deploymentId
requestId
filename
URL
error message
```

## Performance Baseline

提供兩種命令：

```bash
pnpm perf:quick
pnpm perf:full
```

### Quick workload

- Deploy concurrency依序測1、2、4。
- Concurrent Artifact readers：1、10、50。
- Retention sweep：100、1,000 Sites。

Quick供日常開發與CI使用；profile version 1設command-wide 20分鐘timeout，超時視為harness failure。此timeout只保護CI可操作性，不把不同硬體的wall-clock差異當作performance regression。

Quick profile version 1的固定量測量為：每個deploy concurrency先warm up 1次，再收集至少5個completed operations；每個reader concurrency先warm up 20 requests，再收集至少200個completed requests；每個Site規模的retention sweep先warm up 1次，再收集3次completed sweeps。

### Full workload

- 1 MiB與25 MiB HTML。
- 25 MiB ZIP／100 MiB expanded。
- Directory含10、100、1,000 files。
- Concurrent deploy：1、2、4。
- Concurrent Artifact GET／HEAD：1、10、50。
- Retention sweep：100、1,000、10,000 Sites。
- 重複read soak，用來觀察RAM、fd與event-loop是否持續增長。

Full profile version 1的固定量測量為：每個deploy concurrency先warm up 2次，再收集至少20個completed operations；每個reader concurrency先warm up 5秒，接著量測30秒且至少完成1,000 requests；每個Site規模的retention sweep先warm up 1次，再收集5次completed sweeps。Read soak另持續5分鐘。命令可提供明確override供診斷，但任何override都產生不同profile identity，不能與version 1 baseline比較。

### 每個workload量測

- Wall duration。
- p50、p95、p99 latency。
- Throughput：requests／second或MiB／second。
- CPU user／system time。
- Peak RSS與heap used。
- Peak與mean event-loop delay。
- Mutation coordinator wait。
- Temp disk peak。
- SQLite database與WAL size。
- Open file descriptor count；平台無可攜API時需明確標為unavailable，不可填0冒充。

### 輸出與baseline

每次執行產生：

```text
performance-results/latest.json
performance-results/latest.md
```

`performance-results`不進Git。報告記錄：

- Machine model與CPU。
- RAM。
- OS版本與architecture。
- Node與pnpm版本。
- Git commit。
- Benchmark參數、sample數與warmup。
- 每項結果與量測不可用的原因。

人工確認後可將摘要與machine-readable baseline加入：

```text
docs/performance/local-macbook-baseline.md
performance-baselines/local-macbook.json
```

更新流程：

```bash
pnpm perf:baseline:update -- --name local-macbook
```

命令從`performance-results/latest.json`驗證schema後產生兩份tracked baseline。Baseline JSON是後續自動比較的唯一來源；Markdown供人閱讀，不能被parser反向讀取。

Machine fingerprint由以下正規化欄位組成：platform、architecture、CPU model、logical CPU count、total RAM、Node major version及benchmark profile version。OS patch、Node patch與pnpm版本記錄在報告中，但不影響是否可比較。

執行時只接受明確baseline選擇：

```bash
pnpm perf:quick -- --baseline local-macbook
pnpm perf:full -- --baseline local-macbook
```

`--baseline`名稱須符合`[a-z0-9][a-z0-9-]{0,63}`，並精確對應`performance-baselines/<name>.json`。未提供時只產生current report；指定檔案不存在、schema損壞或名稱不合法時命令失敗，不猜測或從多個檔案自動挑選。Fingerprint不符時命令成功但結果標為incomparable。

### Gate規則

CI hard fail：

- 既有128 MiB upload peak RSS delta超過64 MiB。
- fd、temp directory、SQLite或Artifact residue沒有在Journey後清除。
- 資料一致性或atomicity失敗。
- 已有public-surface scaling test偵測到演算法退化。

Warning：

- 相同machine fingerprint下，latency p95增加超過20%。
- 每個完成operation的CPU user＋system time增加超過20%。
- Throughput requests／second或MiB／second下降超過20%。
- Peak RSS、event-loop lag p95或mutation queue wait p95增加超過20%。
- Machine fingerprint不同時只產生報告，不比較百分比。
- 沒有透過`--baseline`選定baseline時不顯示虛假的改善／退化結論。
- Baseline或current值低於量測解析度、sample不足或任一欄位unavailable時標示不可比較，不以0作分母。

## User Journey

### Journey 1：以request ID追查deploy失敗

1. 使用者執行deploy，Server在storage階段發生未預期錯誤。
2. Client收到安全的500 ErrorResponse及request ID相關資訊，不取得內部path或stack。
3. 開發者以request ID查log，看到HTTP完成事件與publishing／storage失敗事件。
4. 事件使用一致component、event、errorCode、retryable與duration欄位，sanitized error與stack只留server log。

### Journey 2：查詢稽核歷史

1. 使用者建立Site、發布新版並rollback。
2. 稽核人員執行`page audit list --resource <site-id>`。
3. CLI依時間順序顯示create、publish與rollback的action、outcome及request ID。
4. Site被delete後仍可查到既有Audit；超過設定保留期限的event由Audit retention清理，未設定時期限為90天。

### Journey 3：本機查看metrics

1. 操作者以`METRICS_ENABLED=true`啟動服務。
2. 獨立loopback metrics listener啟動成功。
3. 操作者執行create、Artifact read及retention sweep。
4. `curl http://127.0.0.1:9464/metrics`可看到相應counter、duration與process metrics。
5. Metrics不包含Site ID、slug、request ID、URL、filename或error message labels。

### Journey 4：執行quick效能基準

1. 效能維護者在乾淨temp data環境執行`pnpm perf:quick -- --baseline local-macbook`；若只要current report則明確省略`--baseline`。
2. Harness依序執行deploy、Artifact readers及retention workloads。
3. 每個workload完成warmup與samples，輸出RAM、CPU、latency、throughput、queue wait及disk資料。
4. Harness清除所有process、listener、temp data與benchmark fixtures。
5. 只有明確提供baseline且machine fingerprint相同時，報告標示超過20%的退化；未提供或fingerprint不同時只列原始結果。

### Journey 5：執行full baseline並留下可重驗報告

1. 維護者執行`pnpm perf:full`。
2. Harness執行最大檔案、1,000 files、50 readers、4 deploys及10,000 Site sweep。
3. Raw JSON與Markdown寫入ignored output directory。
4. 維護者確認環境與結果後，選擇是否執行baseline update command，產生tracked JSON與Markdown。
5. 其他機器可重跑相同參數，但不能把結果當成同一硬體的直接退化比較。

## 替代流程

- Metrics未啟用時，服務正常運作，只缺少metrics listener；Management與Artifact routes不改變。
- Metrics port被占用時，啟動失敗並提供明確診斷；不自動改用隨機port。
- Audit write失敗時依既定fail-closed／best-effort政策處理，並從operational log與metric觀察，不能靜默忽略。
- Audit查詢沒有結果時回空列表，不視為錯誤。
- Performance workload不支援某平台量測時，報告標示unavailable及原因，其餘數據仍可產生。
- 沒有baseline時，performance命令只輸出結果，不建立假warning。

## 錯誤情境

### 系統錯誤

- Metrics listener無法bind。
- Audit database migration或insert失敗。
- Audit retention cleanup失敗。
- Structured logger或output stream失敗。
- Benchmark child process、listener或cleanup失敗。
- CPU、RSS或fd在目前平台無法量測。
- Baseline JSON損壞、版本不符或machine fingerprint不同。

系統錯誤要以正確log level及metric呈現，且不能把token、內容或內部path寫進client response。

### 使用者誤操作

- `METRICS_ENABLED`或`AUDIT_RETENTION_DAYS`設定無效。
- Audit filter格式錯誤或時間範圍不合法。
- 在已有benchmark執行時重複啟動另一個benchmark。
- 將不同硬體baseline當作同機退化比較。
- 把`perf:full`當成日常短時間CI command。

### 惡意與高風險輸入

- 使用高基數值企圖製造大量metric series。
- 在name、slug、filename或error message中放入換行或控制字元污染log。
- 以大量失敗request放大Audit或log寫入。
- 透過Audit metadata注入未經schema驗證的任意JSON。
- 直接修改SQLite Audit後要求系統證明資料未被竄改。

Metric label、log field與Audit metadata都由固定schema產生；不把任意user input當成field name或label value。Audit metadata超過4 KiB或含未知欄位時拒絕寫入，並依Audit failure政策處理原操作。

## Out of Scope

- Elasticsearch、Logstash、Kibana。
- Grafana dashboard與alert rules。
- OpenTelemetry tracing與collector。
- 外部Prometheus Server與長期metrics保存。
- SEV-0／SEV-1 incident制度、on-call與通知整合。
- Tamper-evident hash chain、外部WORM storage或主機管理員防竄改。
- Audit跨tenant／管理員權限；由未來Auth feature處理。
- Artifact GET／HEAD逐request Audit。
- Bun package manager、Bun runtime或`bun:sqlite`migration。
- 宣稱本機baseline等於production capacity。
- 自動調整SQLite、concurrency或retention設定以追求benchmark分數。

## 整合點

- 既有DomainError、route error contract、Management與Artifact error handler。
- Fastify request ID、route operation name及root logger。
- PublishingService、ArtifactAccessService、DataMutationCoordinator與storage compensation。
- SQLite migrations、Site／Deployment／Retention repositories。
- RetentionScheduler與startup／periodic／shutdown lifecycle。
- `page` CLI generated client、config、JSON renderer及未來credential seam。
- 既有128 MiB upload backpressure、public manifest scaling及cleanup regressions。

## Acceptance Criteria

- Given 一個Management或Artifact request完成
  When Server寫入completion log
  Then log是單行JSON，包含request ID、固定operation、非空correlation ID、status class、duration、outcome及正確level，且不包含token、request body或Artifact內容

- Given 一個預期的400、404或409
  When Server記錄結果
  Then client維持既有ErrorResponse，operational log使用info，不把預期業務拒絕誤報為internal error

- Given Server發生cleanup、reconcile、unexpected 500或startup failure
  When 記錄operational event
  Then event使用定義的component、event、retryable、correlation ID及warn／error／fatal level；同一操作的HTTP、publishing、storage與database子事件沿用相同correlation ID，sanitized error與stack留在server log而不出現在client response

- Given 使用者create、publish、rollback、retention、restore或delete
  When 操作成功、被拒絕或失敗
  Then Audit insert成功時SQLite新增一筆固定schema event，包含action、nullable resource／request ID、非空correlation ID、outcome與安全metadata；若Audit insert本身失敗則依fail-closed或best-effort AC處理

- Given 一個會改變資料的管理或automatic lifecycle操作
  When 對應Audit insert失敗
  Then metadata mutation與本次filesystem產物不會commit，原active與files保持不變，並留下operational error與failure metric

- Given 一個request已因input、not found、conflict、limit或artifact safety被拒絕且沒有資料變更
  When 記錄該次嘗試的Audit insert又失敗
  Then client保留原本response，Server記錄`audit.write.failed`並增加failure metric

- Given System執行expire、purge或System Demo seed／update
  When lifecycle操作完成或失敗
  Then Audit insert成功時記錄system actor與isSystem metadata，不因System Demo而排除；會改變資料的seed／update／expire／purge在Audit insert失敗時採fail closed

- Given anonymous actor嘗試rollback、retention、restore或delete System Demo
  When Server以immutable規則拒絕操作
  Then Audit insert成功時記錄anonymous actor、`isSystem: true`、rejected outcome與原error code，不誤記成system actor；insert失敗時依best-effort AC保留原immutable response

- Given Site已被delete或purge
  When 稽核人員查詢該resource
  Then 設定保留期限內的既有Audit仍可查詢，且不包含被刪除的Artifact內容；未設定`AUDIT_RETENTION_DAYS`時該期限為90天

- Given Audit event超過`AUDIT_RETENTION_DAYS`
  When Audit cleanup執行
  Then 沒有有效snapshot lease時，`occurredAt`等於或早於UTC cutoff的event被刪除，operational log記錄deleted count，cleanup本身不新增Audit event；若已有lease則停止核發新lease，等待既有lease完成或到期後立即清除，正常排程下最晚在cutoff後40分鐘完成

- Given 稽核人員執行`page audit list`並提供合法filter
  When Management API回傳結果
  Then CLI依`occurredAt DESC, id DESC`與包含lease identity及唯一tuple upper bound的opaque snapshot cursor分頁顯示event；10分鐘lease內的新event與cleanup不讓既有snapshot漏列或重複，cleanup pending時新首查回503 `AUDIT_QUERY_TEMPORARILY_UNAVAILABLE`與最大`retryAfterMs`、operational event為`retryable=true`、CLI exit 7且不能延長等待，lease到期後回400並要求重新查詢，JSON模式維持單一document與固定schema

- Given `METRICS_ENABLED=false`
  When 服務啟動
  Then 不建立metrics listener，Management與Artifact行為保持不變

- Given `METRICS_ENABLED=true`且loopback port可用
  When 服務啟動並處理Management、Artifact、publishing、retention與Audit操作
  Then `/metrics`提供相應counter、histogram、queue、database及process metrics，且labels不含高基數或敏感值

- Given retention scheduler或Audit cleanup已執行或持續失敗
  When 操作者讀取metrics
  Then 能看到last run、last successful run與consecutive failures；rolling CPU utilization以固定10秒與60秒window呈現目前process CPU趨勢，未滿window時明確標示unavailable

- Given metrics port已被占用
  When 服務啟動
  Then 啟動明確失敗並完成已建立resource的cleanup，不靜默停用metrics或改用其他port

- Given 維護者執行`pnpm perf:quick`
  When quick workloads完成
  Then 產生帶machine fingerprint的JSON與Markdown，包含deploy、read與retention的CPU、RAM、latency、throughput及cleanup結果

- Given 維護者執行`pnpm perf:full`
  When full workloads完成
  Then 報告涵蓋25 MiB HTML、100 MiB expanded ZIP、1,000 files、4 concurrent deploys、50 readers及10,000 Site sweep，且所有process、listener與temp data都已清除

- Given performance run達到profile規定的warmup與minimum samples，且與`--baseline`指定的machine baseline相符
  When CPU、latency或throughput退化超過20%
  Then 報告依latency p95、per-operation CPU、throughput方向、peak RSS、event-loop p95與queue wait p95規則標示warning，並列出baseline與current值，不把warning冒充hard failure

- Given machine fingerprint不同或沒有baseline
  When performance run完成
  Then 報告只列原始結果及不可比較原因，不產生改善或退化百分比

- Given benchmark因中止或錯誤未達profile規定的minimum samples
  When harness結束該次run
  Then run標示incomplete且命令失敗，sample不足不會靜默跳過已選baseline的比較

- Given 維護者確認一份performance result可作為baseline
  When 執行`pnpm perf:baseline:update -- --name <name>`
  Then 系統產生schema-valid machine-readable JSON與對應Markdown；後續比較只讀JSON，且machine fingerprint依定義欄位決定是否可比較

- Given 既有memory、fd、temp cleanup、資料一致性或scaling hard gate失敗
  When CI執行mandatory tests
  Then pipeline以非零狀態結束，不因performance warning政策而降級成warning

- Given benchmark在目前平台無法取得某項數據
  When report生成
  Then 該欄位標示unavailable及原因，不以0、空字串或推測值代替

## 開放問題

無。第一版範圍、分級、保留期限、metrics暴露方式、效能workloads與Bun邊界已確認；實作細節由architecture階段決定。
