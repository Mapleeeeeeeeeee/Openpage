# QA Report: site-retention-lifecycle

## Pre-Test Model

- Roles/Permissions: Site owner 管理 Site 與 retention；artifact viewer 讀取內容；System 執行 expiry/purge。QA 人員可明確啟動隔離 harness、持該次 token 控制 clock/sweep，並唯讀檢查 SQLite 與 filesystem。操作手冊明示尚未接 AuthN/AuthZ，因此 owner、其他人、未認證者的真實權限矩陣不可操作。
- Entities + State Transitions: Site 為 `active → expired → permanently deleted`，在 `purgeAfter` 前可 `expired → active`。Retention 為 `finite(1–365)` 或 `forever`；有效活動重設到期時計。
- Data Variants: 預設 14 天、有限期限 1/30/365、forever；無效期限 0/366/小數/字串/空 body/額外欄位；HTML 與 ZIP 內巢狀 CSS artifact；有效與不存在的 slug/path；GET、HEAD。
- External Dependencies: Management API、Artifact listener、SQLite、artifact filesystem、retention scheduler；時間 Journey 另使用只綁 loopback 的 QA clock-control listener。沒有外部通知服務。
- Invariants: 有效 access 才更新 activity；404 不更新；Expired artifact 一律 404 但恢復期內資料保留；永久刪除後 slug 可重用；System Demo 不可變更且永不過期。
- Top Risks: `expiresAt`／`purgeAfter` 邊界、404 是否意外延長保留、restore 是否保持 deployment/artifact 完整性、purge 是否漏刪任一 persistence layer、retention 無效輸入是否半寫入、System Demo 是否被清除。時間邊界與完整刪除已由 harness 補測；有效 access 與 sweep 的併發仍未覆蓋。
- Chosen Tours: Money、Guidebook、Round-Trip、Antisocial、Rained-Out；另做高頻 HEAD 的活動更新檢查。
- Coverage Gaps: QA-only harness 已補足 expiry、期限前 restore、deadline equality、purge 與 slug reuse；production runtime 仍不提供 clock control。有效 access 與 sweep 同時發生的競爭未測。現行版本沒有可操作 AuthZ，無法驗證 Private、cross-role 與未授權存取。乾淨測試資料庫沒有 System Demo fixture。Dashboard/CLI 的 Expired 顯示與 restore 操作不在 harness 範圍。
- Anchoring 警示: 所有判定以 lifecycle、資料持續性、artifact 可存取性與 slug 重用等可見業務行為為準，不依賴 response 欄位格式或內部 error 實作。

## BBT 設計產物

### 決策表

| 情境 | 輸入/條件 | 預期結果 |
|---|---|---|
| Active 一般 Site 更新有限期限 | days 1–365 | 保存設定、更新 activity、從更新時間重算 expiresAt |
| Active 一般 Site 更新為永久 | `forever` 且無 days | `expiresAt` 為 null，不會自動過期 |
| Active 一般 Site 更新無效期限 | 0、366、小數、字串、空 body、額外欄位 | 拒絕，原 retention/activity 不變 |
| Expired Site 更新 retention | 任一有效 payload | 拒絕，須先 restore |
| System Demo 更新 retention | 任一 payload | 拒絕並維持 forever |
| Active 有效 artifact | GET 或 HEAD | 正常內容/headers，更新 activity |
| Active 不存在 slug/path | GET 或 HEAD | 404，activity 不變 |
| Expired/deleted artifact | GET 或 HEAD | 404，不恢復也不更新 activity |
| Active Site restore | POST restore | 拒絕，狀態不變 |
| Expired 且在恢復期 | POST restore | Active，沿用 slug/current deployment/artifacts |
| Expired 且到 purgeAfter | POST restore | 找不到，不揭露舊資料 |

### 狀態轉移

```text
不存在 --建立--> Active
Active --有效活動--> Active（重設計時）
Active --超過 expiresAt--> Expired
Expired --恢復期內 restore--> Active
Expired --超過 purgeAfter--> Permanently Deleted
Permanently Deleted --同 slug 建立--> 新 Active Site
```

非法轉換：Active restore、Expired GET/HEAD 恢復、Expired retention update、Permanently Deleted restore、System Demo 的 retention/restore/delete 都必須被拒絕。

### 等價類與邊界值

| 參數 | 有效類/邊界 | 無效類/邊界 |
|---|---|---|
| 有限 retention | 1、2–364、365 | 0、負數、366、小數、字串、缺值 |
| retention mode | `finite + days`、`forever` | unknown mode、forever 加 days、額外欄位、空 body |
| 預設期限設定 | 1–365 | 0、366、非整數 |
| sweep interval 設定 | 1–86400 秒 | 0、非整數、86401 |
| 時間 | `expiresAt`、`expiresAt+1ms`、`purgeAfter−1ms` | `purgeAfter`、`purgeAfter+1ms`；均已透過 QA-only harness 執行 |

## 測試摘要

- 設計文件：`docs/design/site-retention-lifecycle.md`、`docs/design/retention-qa-harness.md`
- 操作手冊：`docs/operations/site-retention-lifecycle.md`、`docs/operations/retention-qa-harness.md`
- 測試日期：2026-08-16；時間 Journey 補測為 2026-08-18（Asia/Taipei）
- 測試範圍：L1–L4；QA-only harness 補測 expiry、restore、purge、slug reuse 與精確時間邊界。
- 選用 Tours：Money、Guidebook、Round-Trip、Antisocial、Rained-Out。
- 環境：Node 24.14.0；隔離的 `APP_DATA_DIR`；Management `localhost:58864`、Artifact `127.0.0.1:58865`。另以獨立 listener 驗證最低 config。
- UI：以真實瀏覽器開啟 Management UI，檢查 dashboard、Site detail、artifact link 與 UI 寫入操作。校正重跑另使用隔離的 Management `localhost:59159`、Artifact `127.0.0.1:59160`。
- 操作手冊複驗：依更新後的非預設 port/public URL 範例，以獨立 `APP_DATA_DIR` 啟動 Management `localhost:59239`、Artifact `127.0.0.1:59240`；兩個實際 listener 分別回 200 與 404，之後正常停止。
- Retention QA Harness：Node 24.19.0；未設定 `APP_DATA_DIR`。每次由 harness 建立新暫存資料目錄與作業系統分配的 loopback ports，透過真 HTTP、唯讀 SQLite 與 filesystem 執行；報告未保存 bearer token。

## AC 驗收

| AC | 狀態 | 證據 |
|---|---|---|
| 一般 Site 未指定 retention 時為 14 天 | PASS | `POST /api/sites` 回傳 finite/14；`expiresAt - lastActivityAt = 1,209,600,000ms`。 |
| Active Site 可設 1–365 天並自更新時間重算 | PASS | API 的 1、365 與 30 天皆為 200 且精準重算；校正後的 Dashboard 儲存 30 天發出 PATCH 200，API detail 也為 30 天。 |
| 一般 Site 可設 forever | PASS | `PATCH {"mode":"forever"}` 回 200，`expiresAt: null`。 |
| System Demo 長時間仍為 Active | WARN | 隔離環境 list 沒有 System Demo，沒有可建立 fixture 的公開入口。 |
| 成功 GET 或 HEAD 有效 artifact 更新 activity | PASS | HTML root 的 HEAD、GET 均使 `lastActivityAt` 前進；有限期限精準重算。 |
| Internal/Unlisted 匿名 access 更新 activity | WARN | 沒有 visibility 的可操作 API/UI contract，不能確認建立的 Site 屬於哪種 visibility。 |
| Private 授權成功 access 更新 activity | WARN | 操作手冊明示未接 AuthN/AuthZ。 |
| 不存在 slug/path 或 Private 未授權 404 不更新 activity | PASS（不存在 slug/path） / WARN（Private） | 兩種不存在 URL 均為空 body 404，Site activity 未變；Private 無 AuthZ seam。 |
| 無活動 Site 進入 Expired，artifact 404、資料保留 | PASS | Clock 設為 `expiresAt` 後 sweep：detail 為 Expired；HTML 與相對 asset 均為空 body 404；SQLite 保有 site、retention 與 2 筆 deployment，artifact files 仍存在。`expiresAt+1ms` 等價類也通過。 |
| Expired Site detail 提供 purgeAfter，且 restore API 可用 | PASS | Expired detail 提供 canonical `purgeAfter`，且 `purgeAfter - expiredAt = 259,200,000ms`；期限前 restore 為 200。 |
| Dashboard/CLI 顯示剩餘恢復時間與 restore 操作 | WARN | QA-only harness 不驗 Dashboard／CLI 的 Expired 顯示。 |
| Expired Site GET/HEAD 為 404 且不更新 activity | PASS | HTML GET、相對 asset GET 皆為空 body 404；另補測 HEAD 為 404，request 前後 lifecycle 完全相同。SQLite rows 與 artifact file 仍存在。 |
| Expired Site 在恢復期 restore 並保留原內容 | PASS | `purgeAfter-1ms` restore 為 200；Site ID、slug、active deployment、2 筆 history、固定 URL、HTML 與相對 asset bytes 均保持不變，SQLite/filesystem 仍完整。 |
| Expired 超過 3 天後永久刪除 | PASS | `purgeAfter` restore 為 404；同一時間 sweep 後 detail 與 artifact 為 404，SQLite 的 site/retention/deployments 均為 0，artifact directory 消失。`purgeAfter+1ms` 等價類也通過。 |
| 永久刪除後同 slug 可建立且無歷史 | PASS | 相同 slug 建立為 201；新 Site ID 與 deployment ID 不同，history 僅有新的 active version 1，HTTP、SQLite 與 filesystem 只含新內容。 |
| 有效 access 與 expiry 同時發生時 access 勝出 | WARN | 高頻 HEAD 均維持 Active 並前進 activity，但無法將它與 expiry 邊界併發。 |

## Journey 驗證

| Journey | 狀態 | 證據 |
|---|---|---|
| Owner 建立或調整 retention | PASS | API 建立與調整符合 contract；校正後 Dashboard 建立發出 POST 201，儲存 30 天發出 PATCH 200，兩者均持久化。 |
| Viewer 存取內容並延後到期 | PASS | HTML root GET/HEAD，以及 ZIP Site 的 root 與 `assets/site.css` 都回 200 並更新 activity。高頻 5 個 HEAD 都為 200，最終仍為 Active 且保留 30 天。 |
| System 將無活動 Site 設為過期 | PASS | QA-only clock 在 `expiresAt` 與 `expiresAt+1ms` 各執行 sweep；HTTP 顯示 Expired／空 body 404，SQLite 與 artifact files 保留。 |
| Owner 恢復 Expired Site | PASS | `purgeAfter-1ms` 成功恢復並保留 Site、URL、deployment history 與 bytes；`purgeAfter` 精確等值回 404，不恢復。 |
| System 永久刪除 Expired Site | PASS | `purgeAfter` 與 `purgeAfter+1ms` sweep 均從 HTTP、SQLite、filesystem 證明完整刪除；同 slug 可建立乾淨的新 Site。 |

## 已執行的黑箱測試

| 層級 | 測試 | 結果 |
|---|---|---|
| L1 | API 建立 HTML Site、查詢 detail | PASS：201，finite/14，預計到期精準為 14 天後。 |
| L1 | API 更新 1、365、forever | PASS：均為 200；1 天、365 天差值正確；forever 無 expiresAt。 |
| L1 | Artifact root HEAD、GET | PASS：200；每次使 activity 前進。 |
| L1 | ZIP Site root 與巢狀 CSS | PASS：兩者皆 200；CSS 讀取後 activity 前進。 |
| L1 | Active Site restore | PASS：409 `SITE_NOT_EXPIRED`，retention/lifecycle 不變。 |
| L2 | Management Dashboard 建立 Site | PASS：校正後按鈕在 viewport 內且 hit target 為 submit button；發出 POST 201，API list 顯示新 Site 與 finite/14。 |
| L2 | Management Site detail 修改 retention | PASS：校正後按鈕在 viewport 內且 hit target 為 submit button；發出 PATCH 200，API detail 為 finite/30 且 activity 重算。 |
| L2 | Management UI 開啟已由 API 建立的 Site 與 artifact link | PASS：Dashboard 顯示 retention/last activity/expiresAt；開啟內容到正確 Artifact origin 並顯示 HTML。 |
| L3 | retention 無效值 | PASS：0、366、小數、字串、forever 帶 days、額外欄位、空 body 全為 400；原設定與 activity 不變。 |
| L3 | startup 設定邊界 | PASS：`DEFAULT_SITE_RETENTION_DAYS=0`、`366`，以及 `RETENTION_SWEEP_INTERVAL_SECONDS=0` 都拒絕啟動；`DEFAULT_SITE_RETENTION_DAYS=1` 可啟動且建立 Site 為 1 天。 |
| L3 | `expiresAt` 等值與 `+1ms` | PASS：兩個時點 sweep 後均為 Expired；HTTP artifact 404，SQLite metadata/history 與 files 仍保留。 |
| L3 | `purgeAfter-1ms` restore | PASS：200 Active；原 Site、slug、active deployment、2 筆 history、HTML 與相對 asset bytes 均保持不變。 |
| L3 | `purgeAfter` 等值與 `+1ms` | PASS：restore 404；sweep 後 HTTP、SQLite 與 filesystem 均找不到舊 Site 資料。 |
| L4 | 不存在 artifact slug/path | PASS：皆為空 body 404，現有 Site activity 未改。 |
| L4 | Expired artifact GET/HEAD | PASS：HTML GET、相對 asset GET 為空 body 404；HEAD 為 404，lifecycle 不變。 |
| L4 | Clock control 授權與隔離 | PASS：缺 token、錯 token、前次 token 均為 401且 clock 不變；Management/Artifact 的 `/clock` 為 404。 |
| L4 | Clock 非法輸入 | PASS：不可解析時間被拒絕；倒退 1ms 回 409 `CLOCK_CANNOT_MOVE_BACKWARD`，clock 不變。 |
| L4 | retention 重複提交 | PASS：兩個並行 `PATCH days=30` 都為 200；最終為 finite/30、Active、到期差值正確。 |
| L4 | 高頻有效 HEAD | PASS：5 個並行 HEAD 均 200；最終 activity 前進、Site 維持 Active。 |

## Retention QA Harness 補測

| Case | 狀態 | 證據摘要 |
|---|---|---|
| Harness 隔離啟動 | PASS | 三個 origins 彼此不同、只使用 loopback 與 OS-assigned ports；ready file/run directory 權限為 0600/0700；Management health 為 200。 |
| Clock control 不外露 | PASS | 無 token、錯 token與前次 run token均為 401且 clock 不變；兩個產品 origins 的 `/clock` 均為 404。 |
| Expire | PASS | `expiresAt` 與 `expiresAt+1ms` sweep 後為 Expired；HTML/asset 空 body 404，SQLite 與 filesystem 保留。 |
| Restore boundary | PASS | `purgeAfter-1ms` 成功；`purgeAfter` 精確等值拒絕。前者保持原 URL、current deployment、完整 history 與 bytes。 |
| Purge | PASS | `purgeAfter` 與 `purgeAfter+1ms` sweep 後 API 404、SQLite 三類 row 歸零、artifact directory 消失。 |
| Slug reuse | PASS | 相同 slug 建立成功；新 Site/deployment identity、單一 version 1 與新 bytes，沒有舊 history/content。 |
| Cleanup 與 restart isolation | PASS | Recorded Management/Artifact/Control origins 在 shutdown 後都不可連線，run directory 消失；再次啟動取得不同的三組 ports、token 與 data directory。 |

所有 clock control mutation 均經真實 HTTP；SQLite 僅以 read-only connection 查詢，filesystem 只做存在性與 bytes 比對。沒有設定 `APP_DATA_DIR`，也沒有讀寫 live data。Bearer token 未寫入本報告。

## 測試校正紀錄

初次 UI 測試將 P1 標為提交失敗，該 finding 已撤銷。當時 submit button 不在 viewport，automation click 沒有命中按鈕。

校正方式是在新的隔離資料目錄與動態 ports 重跑兩條 journey：每次點擊前先 `scrollIntoView`、重新讀取 element bounding box，並確認 `elementFromPoint` 在按鈕中心回傳正確的 `BUTTON`。

- 「建立並發布」：中心座標 `(1147, 289)`，hit target 為 `建立並發布`；browser network 記錄 `POST /api/sites` 201，API list 包含新 Site，預設為 finite/14。
- 「儲存設定」：中心座標 `(1085, 288)`，hit target 為 `儲存設定`；browser network 記錄 `PATCH /api/sites/{siteId}/retention` 200，API detail 為 finite/30，activity 與 expiresAt 均重算。

## 已解決的文件問題

### P2（已解決）— 操作手冊已補足動態 listener 的設定方式

違反的 oracle：**Claims**（操作手冊應能讓操作者正確啟動服務）。

原始問題：手冊過去未說明動態 listener/public URL 需同時設定的變數與 host 限制。設定同 host 的 `MANAGEMENT_PUBLIC_URL` 與 `ARTIFACT_PUBLIC_BASE_URL` 時，服務會在開 listener 前拒絕啟動，訊息為「Management and artifact public hosts must be different」。

修正後驗證：依更新後手冊，以隔離 `APP_DATA_DIR`、`MANAGEMENT_HOST=127.0.0.1`、動態 `MANAGEMENT_PORT=59239`、`MANAGEMENT_PUBLIC_URL=http://localhost:59239`，及相對的 Artifact 設定啟動。log 顯示兩個預期 public URL；直連 `127.0.0.1:59239/health` 回 200，直連 `127.0.0.1:59240/s/not-found/` 回 404。

結果：手冊現在列出 listener 與 public URL 的不同用途、必要變數、host/origin 限制、隔離資料目錄與可執行的驗證及停止步驟。此次可直接照做成功，P2 已解決。

影響範圍：已透過手冊複驗排除；未發現這條操作路徑仍有文件缺口。

## 未測試項目

- Expiry 與有效 access 的競爭：只驗證高頻 access；未能使 sweep 與到期邊界同時發生。剩餘風險是有效讀取被忽略而錯誤過期。
- Private、owner/other-user/unauthenticated 矩陣：現行版本未接 AuthN/AuthZ，沒有可用身份入口。剩餘風險是權限接入後 activity 與 404 隱藏規則未驗證。
- Internal/Unlisted 的明確匿名存取：公開 contract 沒有 visibility 設定/讀取方法。剩餘風險是預設 Site 的成功讀取不足以證明兩個 visibility variant。
- System Demo：乾淨資料庫沒有 Demo fixture，無公開方式建立。剩餘風險是 immutable/forever/purge-exclusion 未驗證。
- Dashboard/CLI 的 Expired 顯示與 restore 操作：harness 已建立真實 Expired Site，但本次時間 Journey 依設計只驗 API 與 artifact。剩餘風險是 API lifecycle 與 UI/CLI 顯示不一致。
- 寫入中斷：未以中止中的 multipart request 驗證 rollback。剩餘風險是 client 斷線時可能留下部分 artifact 或 metadata。
- API rate limiting：操作手冊沒有流量限制的產品要求，未將「未限流」判為缺陷。

## 整體測試信心：中

已驗證 API/artifact 與 Dashboard 的建立、設定、activity 更新、輸入驗證、部分併發行為，以及非預設 listener/public URL 的操作手冊。QA-only harness 已將 expiry、期限前 restore、期限等值拒絕、purge、slug reuse 與 cleanup 從 WARN 提升為有 HTTP、SQLite、filesystem 證據的 PASS。已測範圍沒有未解決的黑箱產品或文件缺陷；AuthZ/Private、System Demo、Dashboard/CLI Expired 體驗與 expiry/access race 仍缺直接證據，因此整體信心維持中等。
