# QA Report：observability-performance-baseline

## 結論

五條 User Journey 全部通過，QA 過程找到的四個問題也都在修復後通過獨立回歸。Final full receipt 涵蓋 17 個 workloads、300.030 秒 soak 與三組 hard suites；receipt 的 SHA-256 與 `latest.json` 相符。整體測試信心為高。

本輪只操作 QA 自己建立的資料目錄、ports、SQLite rows／triggers、processes 與隔離 workspace。沒有使用 repository 預設 `./data`，也沒有建立或修改主 workspace 的 tracked baseline。

## Pre-Test Model

- Roles/Permissions：
  - Anonymous user：目前沒有 Auth，可操作所有非 System Demo Site；Audit actor 為 `anonymous`。
  - System actor：執行 expire、purge 與 System Demo seed/update。
  - Auditor：透過 `page audit list` 查詢 Audit；本版沒有獨立授權邊界。
  - Local operator：讀取 JSON logs 與 loopback `/metrics`。
  - Performance maintainer：執行 quick/full、檢查報告並人工更新 baseline。
  - Owner／other user：N/A；Auth 與 owner isolation 尚未實作。
- Entities + State Transitions：
  - Request：started → succeeded／rejected／failed → completion log。
  - Site：create → publish → rollback；active → expired → restored／purged；manual delete 後 Audit 保留。
  - Audit write：prepared → committed；或依資料是否改變進入 fail-closed／best-effort。
  - Audit query：idle → 10 分鐘 snapshot lease → completed／expired；cleanup pending 時停止核發新 lease。
  - Metrics：disabled；或 enabled → 10 秒 CPU window ready → 60 秒 window ready。
  - Performance：idle → locked/running → complete／incomplete → cleanup；current result → approved baseline。
- Data Variants：
  - Logs：2xx、400/404/409、413/422、SQLite busy、unexpected 500、startup fatal。
  - Audit：anonymous/system、succeeded/rejected/failed、十種 action、nullable request/resource ID。
  - Query：合法與非法 since/action/outcome/limit/cursor、空結果、snapshot 分頁。
  - Metrics：disabled/enabled/port collision、window unavailable/available、低與高基數輸入。
  - Performance：quick/full、無 baseline、同機 baseline、損壞 baseline、sample 不足、SIGINT/SIGTERM。
- External Dependencies：SQLite/WAL/SHM、Artifact 與 temp filesystem、stdout/stderr、loopback TCP listeners、OS CPU/RSS/FD/disk counters、child processes、clock、signals 與 machine fingerprint。
- Invariants：
  - Client response 不含 stack、未遮罩 path、token、body 或 Artifact 內容。
  - 同一操作的 HTTP 與子事件共用 correlation ID。
  - Metric labels 不含 Site/deployment/request ID、slug、URL、filename 或 error message。
  - Audit fail-closed 時 metadata、active deployment 與 filesystem 產物都不 commit。
  - Snapshot 不漏列、不重複，也不納入建立後的新 event。
  - Performance warning 不取代 hard failure；中止後 child、listeners、lock 與 temp data 都清除。
- Top Risks：Audit 與 filesystem mutation 不一致、cleanup/lease 競態、敏感資料外洩、signal 後殘留資源、不同機器被錯誤比較、System Demo actor 誤記。
- Chosen Tours：Guidebook、Round-Trip、Rained-Out、Antisocial、Money。
- Coverage Gaps：實際不同硬體的 fingerprint mismatch 未執行；本機所有 OS measurements 可用，無法重現平台不支援；沒有等待真實 30 分鐘 Audit cleanup cadence。
- Anchoring 警示：不以「欄位存在」代替 counter 因果驗證；expected level、sample 下限與 cleanup 結果均來自 PM/operations contract，不從實際輸出反推。

## BBT 設計產物

### 角色與入口決策表

| Actor／位置 | 操作 | 期望 | 結果 |
|---|---|---|---|
| Anonymous | 管理一般 Site | 可操作；Audit actor=`anonymous` | PASS |
| Anonymous | rollback/retention/restore/delete System Demo | immutable response；Audit rejected、`isSystem:true` | PASS |
| System | expire/purge | lifecycle 與 Audit 同步完成或 fail-closed | PASS |
| Auditor | `page audit list` | 可查固定 snapshot | PASS |
| Local operator | loopback `/metrics` | enabled 時可讀 | PASS |
| Management/Artifact origins | `/metrics` | 404 | PASS |
| Metrics listener | Management/Artifact route | 404 | PASS |
| Remote interface | metrics listener | 不綁定非-loopback | PASS |

### Log 與 Audit failure 決策表

| 條件 | 期望 | 結果 |
|---|---|---|
| 成功、預期 400/404/409 | `info` | PASS |
| 413/422 safety limit | `warn` | PASS |
| SQLite busy | `warn`、`retryable=true` | PASS |
| operation failure | `error` | PASS |
| startup failure | `fatal`、實際失敗 component | PASS |
| 改變資料且 Audit insert 失敗 | 500 `INTERNAL_ERROR`；資料與 files 不變 | PASS |
| 已拒絕且 Audit insert 再失敗 | 保留原 response；記錄 failure signal | PASS |
| Audit cleanup 失敗 | 舊資料保留、pending、之後重試 | PASS |

### Query、metrics 與 performance 決策表

| 條件 | 期望 | 結果 |
|---|---|---|
| Active cursor + 新 event | 新 event 不進既有 snapshot | PASS |
| Cleanup pending + existing cursor | cursor 可繼續 | PASS |
| Cleanup pending + new query | 503、retryAfterMs、CLI exit 7 | PASS |
| Expired/tampered/mismatched cursor | 拒絕 | PASS |
| Metrics disabled | 無第三個 listener，產品 routes 正常 | PASS |
| Metrics port collision | 啟動失敗並清除其他 listeners | PASS |
| 無 baseline | 原始數值、全部 incomparable | PASS |
| 同機 baseline、退化 >20% | warning，command 仍成功 | PASS |
| Baseline schema/fingerprint 不一致 | 非零退出，不使用該 baseline | PASS |
| SIGINT／SIGTERM | 130／143；incomplete report；資源全清 | PASS |

### 狀態轉移

合法轉換均已走過：create → publish → rollback；active → expired → restore；expired → purge；Audit snapshot active → completed/expired；cleanup pending → retry success；metrics disabled/enabled；performance running → complete/incomplete → cleaned；current result → baseline update。

非法轉換均被拒絕：System Demo mutation、expired cursor、cleanup pending 時的新 lease、第二個 benchmark、不同或損壞 baseline 的比較、incomplete result 當正常結果。

### 等價分割與邊界值

| 欄位 | 測試值 | 結果 |
|---|---|---|
| `AUDIT_RETENTION_DAYS` | 0、1、3650、3651、文字 | 1/3650 接受，其餘啟動失敗 |
| Audit limit | 0、1、500、501 | 1/500 接受，其餘 CLI usage error |
| Since | `0h`、超過 Unix age、合法 duration | 非法值拒絕，合法值可組合 |
| Audit metadata UTF-8 | 4096、4097 bytes | 4096 接受，4097 被 SQLite constraint 拒絕 |
| Snapshot lease | 未到期、恰好到期、到期後 | 未到期可用；等值起失效 |
| Audit cutoff | cutoff−1 ms、cutoff、cutoff+1 ms | 前兩筆刪除，後一筆保留 |
| CPU window | 未滿 60 秒、滿 60 秒 | available 由 0 變 1 |
| Upload/ZIP safety | 25 MiB+1、缺 root index | 413／422，log level=`warn` |
| Comparator | 自然產生 20.56% 與 100% regression | 兩筆 warning，command exit 0 |

## 測試摘要

- 設計文件：`docs/design/observability-performance-baseline.md`
- 操作文件：`docs/operations/observability-performance-baseline.md`、`docs/operations/retention-qa-harness.md`
- 測試日期：2026-08-21
- 測試環境：Node.js 24.14.0、pnpm 11.19.0、macOS arm64
- 測試範圍：L1–L4
- 使用入口：packed 安裝的 `page` CLI、production Server、HTTP、loopback metrics、QA-owned SQLite、retention QA harness、isolated performance workspace

## AC 驗收

| AC | 狀態 | 證據 |
|---|---|---|
| Completion log 為單行 JSON，含 request/correlation/operation/status/duration/outcome | PASS | 2xx、4xx、5xx request 均解析成功；request header 可連到同筆 log |
| 預期 400/404/409 使用 info | PASS | `INVALID_INPUT`、`SITE_NOT_FOUND`、immutable rejection 均為 info |
| 413/422 使用 warn | PASS | 25 MiB+1 回 413；缺 root index 回 422；兩筆均為 warn |
| Unexpected failure 與 startup 使用正確分級 | PASS | Storage EACCES 為 error；metrics bind collision 為 fatal/component metrics |
| Management 與 lifecycle 產生固定 Audit | PASS | create/publish/rollback/retention/restore/expire/purge/delete/demo 均驗證 |
| State-changing Audit failure 採 fail-closed | PASS | publish 與 expire 注入 insert failure；active、rows、files 保持原狀 |
| Rejected request 的 Audit failure 採 best-effort | PASS | 原 `INVALID_INPUT` response 與資料狀態未改 |
| System lifecycle 與 Demo 不排除 Audit | PASS | system actor 的 expire/purge/demo seed 可查 |
| Demo rejected mutation 記 anonymous actor | PASS | 四種操作均 rejected、`isSystem:true`、原 error code 保留 |
| Site delete/purge 後 Audit 仍可查 | PASS | Site/Artifact 消失後既有歷史仍存在 |
| Audit cutoff、lease 與 cleanup pending | PASS | 精確毫秒邊界、existing lease、新 query 503、失敗後 retry 均通過 |
| Audit CLI 排序、cursor 與 JSON schema | PASS | `(occurredAt DESC,id DESC)`；snapshot 無漏列/重複；tamper 拒絕 |
| Metrics disabled 不建立 listener | PASS | 產品 routes 正常，metrics port 未 listen |
| Metrics enabled 提供 HTTP/Artifact/publish/storage/Audit/retention/process signals | PASS | counters/histograms、RSS/heap/CPU windows、last-run/success/failures 均存在且隨操作改變 |
| Metrics labels 維持低基數且無敏感值 | PASS | labels 只含固定分類；測試名稱、URL、filename、ID、path 未出現 |
| Metrics port collision 啟動失敗並 cleanup | PASS | 非零退出、單一 fatal metrics event、兩個產品 listeners 均關閉 |
| Quick 產生完整 JSON/Markdown | PASS | 8 workloads；deploy 5、read 200、retention 3 samples 均達下限 |
| Full 覆蓋最大 fixtures、concurrency 與 soak | PASS | 17 workloads；4 deploys、50 readers、1,000 files、10,000 Sites、300.030 秒 soak |
| 同機 >20% regression 只標 warning | PASS | 49 ok、2 warning、5 incomparable；exit 0 |
| 無 baseline 不產生百分比 | PASS | Final full 的 119 comparisons 全為 `no_baseline` incomparable |
| Incomplete run 非零退出且 cleanup | PASS | SIGINT 130、SIGTERM 143；latest=incomplete；全部 cleanup flags=true |
| Baseline update 只在明確命令建立 JSON/Markdown | PASS | 隔離 workspace 產生 8-workload baseline；非法名稱未建立檔案 |
| Hard gates 失敗不降級 | PASS | Final receipt 的 memory/compensation/scaling 三組 hard suites 全 PASS，exit 0 |
| Measurement unavailable 不填 0 或推測值 | PASS | Baseline unavailable 與 resolution floor 皆標 incomparable 及原因 |

## Journey 驗證

| Journey | 狀態 | 證據 |
|---|---|---|
| 以 request ID 追查 deploy 失敗 | PASS | Storage permission failure 回安全 500；request ID 連到 HTTP 與 publishing events；client 無 path/stack/system code |
| 查詢稽核歷史 | PASS | packed CLI 顯示 create/publish/rollback/delete；分頁固定；刪除後仍可查 |
| 本機查看 metrics | PASS | 只在 loopback listener 可讀；產品 origins 404；10/60 秒 CPU available 正確切換 |
| 執行 quick 效能基準 | PASS | 8 workloads、sample 下限、CPU/RAM/FD/disk、cleanup 與無 baseline 行為均通過 |
| 執行 full 並留下可重驗報告 | PASS | receipt hash 相符、17 workloads、300.030 秒 soak、hard suites 與 cleanup 全 PASS |

## 效能量測

以下是本機 full-v1 結果，只代表這台測試機，不代表 production capacity：

| 指標 | 本輪觀察值 |
|---|---:|
| Peak RSS | 417,644,544 bytes |
| Peak heap | 61,496,704 bytes |
| 最大 CPU seconds/operation | 3.0200156 |
| Peak open file descriptors | 116 |
| Peak sampled/exact disk total | 2,229,966,576 bytes |
| Soak | 300.030 seconds，concurrency 50 |

所有 workload 都達到 minimum samples 並通過 fixture verification。Final cleanup 為 child exited、listeners closed、temp root removed、workload roots removed、residue 0；receipt SHA-256 與結果檔一致。

## 發現的問題

### P1 Resolved：stdout EPIPE 曾使 Server 退出

1. 將 production Server stdout 接到已關閉的 reader，再觸發 log write。
2. 預期：stderr 最多一筆固定 fallback，Server 保持可用。
3. 修復前：未處理的 EPIPE 使 process 結束。
4. 違反：Claims、Product、Users。
5. 修復後：連續六次 request 期間 process 健康；fallback 恰好一筆；stderr 同時失敗也不造成未處理錯誤；SIGTERM exit 0。

### P2 Resolved：metrics bind failure 曾標成 scheduler component

1. 占用 metrics port 後啟動 production Server。
2. 預期：fatal event 指向 metrics，並清除已建立 listeners。
3. 修復前：component=`scheduler`，不利於依 component 除錯。
4. 違反：Claims、Purpose。
5. 修復後：唯一 fatal 為 component=`metrics`、event=`application.start.failed`；sanitized cause 保留 `EADDRINUSE`；resources 清除。

### P2 Resolved：SIGINT report 曾誤標 listeners 未清除

1. Quick workload 啟動後送 SIGINT。
2. 預期：exit 130、incomplete report、所有 cleanup flags=true。
3. 修復前：實際 process 已消失，但 `listenersClosed=false`。
4. 違反：Claims、Explainability。
5. 修復後：exit 130，lock、child、listeners、temp/workload roots 全部清除，report 與實際狀態一致。

### P1 Resolved：foreground pnpm 收 SIGTERM 曾留下 lock

1. 對 foreground `pnpm perf:quick` process group 送 SIGTERM。
2. 預期：exit 143、incomplete report、run lock 消失。
3. 修復前：exit 1 且 `.benchmark.lock` 殘留，後續 run 會被擋。
4. 違反：Claims、Purpose、Users。
5. 修復後：exit 143；`runLockReleased=true`；lock、child、listeners 與 temp data 全部清除。

目前沒有 open P0/P1/P2 finding。

## 未測試項目

- 真實不同硬體 fingerprint：只有一台 arm64 測試機。已驗證無 baseline、損壞／非 canonical fingerprint 與 profile schema 拒絕；剩餘風險是兩台合法但不同 fingerprint 的顯示文案未實測。
- 平台不支援的 OS measurement：本機 CPU、RSS、FD、disk 與 event-loop 都可量測。已驗證 baseline unavailable 與 resolution floor 的 incomparable 行為，但沒有真實 unsupported platform。
- 真實 30 分鐘 Audit cleanup cadence：已驗證 startup cleanup、pending lease、精確 cutoff、cleanup failure/retry；沒有等待完整 wall-clock cadence，剩餘風險是長時間 scheduler drift。
- Auth/owner/cross-user：功能尚未實作，不在本 feature 範圍。

## Coverage 自我檢查

- Pre-test model 的高風險項目都有實測。
- 決策表各列與合法／非法狀態轉換均已執行；明列未測者除外。
- 每個受影響的寫入鏈都有成功、拒絕、Audit failure 或 signal interruption 路徑。
- 本版沒有 protected owner resource，因此 cross-role owner matrix 為 N/A。
- SFDPOT 六維度都有涵蓋：元件串接、功能、資料生命週期、平台、操作順序與時間/並發。
- PASS 的 expected value來自 design/operations contract；沒有使用 response 自己產生 expected value。
- 本輪加入 EPIPE、SQLite trigger、exact cutoff、process-group SIGTERM 與 baseline resolution floor，避免只重複既有 happy-path tour。

## 整體測試信心：高

核心 Journey、錯誤分級、隱私、Audit 原子性、時間邊界、metrics 隔離、RAM/CPU/FD/disk、full hard gates 與兩種信號都由外部入口驗證。三個剩餘 gap 不影響目前單機 Node.js 24 的主要使用路徑，且已列出可觀察的剩餘風險。
