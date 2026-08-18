# Retention QA Harness

## 背景與目標

目前 QA 能透過正式操作介面驗證 Site 建立、retention 設定與 artifact access，但最短保留期限是 1 天，恢復期是 3 天。QA 無法在合理時間內從 Active 走到 Expired、恢復與永久刪除，因此這些時間 Journey 只能標成 WARN。

本功能提供獨立的 QA harness。QA 透過真實 HTTP listener 操作服務，服務仍使用 SQLite 與 filesystem 保存資料；harness 只增加 process-local 的可控 clock，讓 QA 不必等待數天，也不必直接修改資料庫。

完成後，QA 應能將以下 retention Journey 標成 PASS：

- Site 因無活動進入 Expired。
- Site 在恢復期限前恢復，原 deployment 與 artifact 仍可使用。
- 恢復期限的精確時間點已不能恢復。
- Site 永久刪除後，metadata、deployment history 與 artifact files 都消失。
- 永久刪除後可用相同 slug 建立全新的 Site。

## 使用者角色

- QA 人員：啟動隔離的 harness，建立測試 Site，控制測試時間並觀察 lifecycle。
- System：依可控 clock 執行與正式服務相同的到期、恢復及永久刪除規則。

## Harness 與正式服務隔離

Harness 遵守以下隔離條件：

- 只有執行專用 QA 啟動方式時才會啟用，不能由正式啟動流程意外開啟。
- Management、artifact 與 clock control listener 只綁定 loopback，並使用作業系統分配的 port。
- 每次啟動都建立新的暫存資料目錄，不接受既有資料目錄，也不能指向正式資料。
- 每次啟動都產生新的隨機 bearer token。Clock control request 沒有正確 token 時由服務拒絕。
- 結束測試後停止所有 listener，關閉 SQLite connection，並刪除該次建立的暫存資料。
- Clock control 只存在於 harness process。正式 runtime、Management API 與 artifact listener 不提供調整時間的 endpoint 或設定。

QA 只對 SQLite database 與 artifact files 做唯讀確認，不直接修改它們。所有產品行為皆透過 HTTP 觸發及驗證。

## User Journey

### Journey 1：啟動隔離的 Harness

1. QA 明確執行專用 QA 啟動方式。
2. Harness 建立新的暫存資料目錄，啟動真實 Management、artifact 與 clock control listener。
3. Harness 提供本次執行的 listener URLs 與隨機 bearer token。
4. QA 透過 Management API 建立 Site，並確認 SQLite database 與 artifact files 位於本次暫存資料目錄。

### Journey 2：Site 到期後仍可在期限前恢復

1. QA 發布包含 `index.html` 與相對路徑 asset 的 Site，並確認兩個檔案都能透過 artifact listener 讀取。
2. QA 將 clock 前進至 Site 應到期的時間，讓 System 執行 retention sweep。
3. Artifact URL 回 404；Site detail 顯示 Expired 與永久刪除時間；SQLite metadata 與 artifact files 仍存在。
4. QA 將 clock 前進至永久刪除時間之前，執行 restore。
5. Site 恢復為 Active，原 slug、current deployment、HTML 與相對路徑 asset 都可繼續使用。

### Journey 3：到達恢復期限後永久刪除並重用 Slug

1. QA 建立另一個 Site，將 clock 前進至到期時間並執行 retention sweep，使 Site 進入 Expired。
2. QA 將 clock 設為 `purgeAfter` 的精確時間點。
3. QA 嘗試 restore，服務回 404，且不恢復 Site。
4. QA 讓 System 執行 retention sweep，確認 Site detail 與 artifact URL 都回 404，SQLite metadata、deployment history 與 artifact files 都已刪除。
5. QA 使用相同 slug 建立新 Site，確認建立成功，且新 Site 不包含舊 deployment 或內容。

### Journey 4：停止 Harness 並清除資料

1. QA 結束測試。
2. Harness 停止所有 listener 並關閉資料庫連線。
3. Harness 刪除本次建立的暫存資料目錄。
4. 原 listener URLs 不再接受連線，下一次啟動取得新的 ports、token 與資料目錄。

## 錯誤與惡意行為

- 未明確選擇 QA 模式時，服務拒絕啟動 clock control。
- Clock control request 缺少 token、token 錯誤或沿用上一次的 token 時，服務拒絕請求且時間不變。
- Clock control listener 只接受來自 loopback 的 client。
- Clock control 不接受無法解析的時間，也不能讓 clock 倒退。
- Clock control request 失敗時，不會觸發 retention sweep 或改變任何 Site 狀態。
- Harness 不接受使用者指定的既有資料目錄，避免覆寫或刪除正式資料。
- Cleanup 只刪除本次 harness 建立並持有的暫存資料目錄；目錄身分無法確認時就停止並保留資料。
- Harness 啟動或測試中途失敗時，仍要嘗試停止 listener、關閉資料庫並清除本次暫存資料。

## Out of Scope

- 在正式 runtime 提供 clock control、測試 endpoint 或時間快轉設定。
- 改變 Site 的 1 至 365 天保留期限、3 天恢復期或 deadline 規則。
- 以 mock repository、in-memory database 或假的 filesystem 取代正式 persistence path。
- 驗證 AuthN/AuthZ、Private Site、owner 與非 owner 的權限矩陣。現行版本尚未提供這些能力，本功能完成後相關 WARN 維持原狀。
- 建立或驗證 System Demo fixture。本功能完成後，System Demo 的 QA 狀態仍以獨立測試證據為準。
- 驗證 Dashboard 的 Expired 顯示；本功能先補足 API 與 artifact 的時間 Journey。
- 將 harness 作為一般開發伺服器或共享測試環境。

## Acceptance Criteria

- Given QA 沒有明確執行專用 QA 啟動方式
  When 嘗試使用 clock control
  Then 正式 runtime 沒有 clock control listener、endpoint 或設定可供使用

- Given QA 明確啟動 harness
  When harness 完成啟動
  Then Management、artifact 與 clock control 使用 loopback 與作業系統分配的 ports，資料存入新建的暫存目錄，且本次執行取得新的隨機 bearer token

- Given harness 已啟動
  When QA 透過 Management API 發布包含 HTML 與相對路徑 asset 的 Site
  Then 請求經真實 HTTP listener 處理，SQLite 保存 metadata，filesystem 保存 artifact files，且 HTML 與 asset 都能透過 artifact listener 讀取

- Given Active Site 已到達到期時間且期間沒有有效活動
  When QA 控制 clock 並讓 System 執行 retention sweep
  Then Site 進入 Expired，artifact URL 回 404，而 SQLite metadata、deployment history 與 artifact files 仍存在

- Given Site 是 Expired 且 clock 早於 `purgeAfter`
  When QA 透過 Management API 執行 restore
  Then Site 恢復為 Active，沿用原 slug 與 current deployment，原 HTML 與相對路徑 asset 均可讀取

- Given Site 是 Expired 且 clock 等於 `purgeAfter`
  When QA 在該時間點透過 Management API 執行 restore
  Then 服務回 404，Site 不會恢復

- Given Site 是 Expired 且 clock 等於或晚於 `purgeAfter`
  When System 執行 retention sweep
  Then Site metadata、全部 deployment history 與 artifact files 都被永久刪除，Site detail 與 artifact URL 均回 404

- Given Site 已被永久刪除
  When QA 以相同 slug 建立新 Site
  Then 建立成功，且新 Site 不包含已刪除 Site 的 deployment 或內容

- Given clock control request 沒有本次執行的正確 bearer token
  When client 嘗試調整時間
  Then 服務拒絕請求，clock 與 Site lifecycle 都不改變

- Given QA 結束 harness
  When cleanup 完成
  Then 所有 listener 與 SQLite connection 都已關閉，本次暫存資料目錄已刪除，且下次啟動不會重用本次 ports、token 或資料

- Given retention 時間 Journey 全部通過
  When QA 更新 retention QA 報告
  Then expire、期限前 restore、期限等值 restore 拒絕、purge 與 slug reuse 可標為 PASS，而 AuthN/AuthZ 與 System Demo 仍維持未覆蓋狀態
