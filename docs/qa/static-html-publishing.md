# Static HTML Publishing MVP — QA 報告

## 結論

核心 API 與 artifact 發布流程通過 QA，沒有未解的 Blocker、P1 或 P2。QA 發現的上傳限制錯誤分類問題已修正並完成回歸：超過上傳大小或 ZIP 檔案數限制時，服務會回傳 `413 LIMIT_EXCEEDED` 與明確的限制資訊；合法邊界值仍可成功發布。

整體信心為中等。API、檔案儲存、固定網址、版本切換及刪除流程已有高信心；瀏覽器端完整操作因測試環境攔截本機 `/api/sites` 請求且檔案選擇器無法使用，相關項目保留為 WARN，不視為產品失敗，也不宣告通過。

## 測試範圍與環境

- 日期：2026-08-14
- 環境：macOS，本機非預設連接埠，獨立暫存資料目錄
- 依據：[產品設計](../design/static-html-publishing.md)與[操作手冊](../operations/static-html-publishing.md)
- 方法：黑箱 API／HTTP 測試、真實 multipart 上傳、macOS `/usr/bin/zip` 產生測試檔、服務重啟、artifact URL 讀取、有限度的瀏覽器操作
- 測試資料在執行後移至系統垃圾桶；測試服務已停止

## Acceptance Criteria

| 項目 | 結果 | 證據與備註 |
| --- | --- | --- |
| 上傳單一 HTML 並直接瀏覽 | WARN | API 建立與 artifact 回應通過；瀏覽器可看到 Dashboard、建立表單與自動產生 slug，但本機 API 被瀏覽器環境攔截，無法完成端到端瀏覽器發布。 |
| 上傳含相對資源的 ZIP | WARN | 真實 ZIP、巢狀資源與 artifact HTTP 讀取通過；未在真實瀏覽器執行頁面內 JavaScript 與資源載入。 |
| 更新後沿用固定 URL | PASS | 發布 v2 後網址不變，讀取內容切換為 v2。 |
| 顯示版本歷史與目前版本 | WARN | API 回傳兩個版本及正確 active 標記；瀏覽器 UI 未完成端到端驗證。 |
| rollback 後沿用固定 URL | PASS | 切回 v1 後網址不變，artifact 內容恢復為 v1。 |
| 刪除 artifact | WARN | API 刪除後列表移除且 artifact 回 404；Dashboard 上的刪除互動未完成瀏覽器驗證。 |
| 不支援的檔案格式會拒絕 | PASS | 回應為可辨識的 artifact validation error，且未建立 site。 |
| ZIP 缺少根目錄 `index.html` 會拒絕 | PASS | 發布失敗，沒有 metadata 或暫存檔殘留。 |
| 危險 ZIP 與超限檔案會拒絕 | PASS | traversal 測試與上傳大小／entry count 上限測試通過；失敗後無 site 或 tmp 殘留。 |
| 服務重啟後資料仍存在 | PASS | SQLite metadata、active deployment 與 artifact 內容在重啟後保持一致。 |
| 管理站與 artifact 分離 origin | WARN | 監聽位址與路由分離已以 HTTP 驗證；未在真實瀏覽器驗證 cookie／JavaScript 隔離行為。 |

## 使用者 Journey

| Journey | 結果 | 說明 |
| --- | --- | --- |
| J1：建立並分享單一 HTML | WARN | 建立 API、固定 URL 與內容讀取通過；缺少完整瀏覽器操作證據。 |
| J2：以 ZIP 更新同一網址 | PASS | ZIP 的巢狀資源可讀，更新後固定 URL 指向 v2。 |
| J3：查看歷史並 rollback | PASS | 版本歷史、active 標記與 rollback 後內容均正確。 |
| J4：刪除 artifact | WARN | 刪除 API、列表與 404 結果正確；缺少 Dashboard 互動證據。 |

## QA 發現與修復

### 已關閉：上傳限制被錯誤回報為截斷串流（P2）

初次測試時，超過限制的 multipart 上傳會回傳 `422 INVALID_ARTIFACT` 與 `Upload stream was truncated`，而不是具體的限制錯誤。

第一輪修正後，上傳 byte limit 已正確，但含 1001 個 entry 的合法 ZIP 仍誤回 422。進一步重現確認，multipart 原始 request 已結束時，檔案 stream 仍可能因 backpressure 保留尚未寫入磁碟的 buffered bytes；以 request 結束事件判斷檔案截斷會造成競態。

修正後由 multipart file stream 自身決定正常完成或錯誤，並以串流方式寫入 staging file。最終回歸結果：

- 1001 entries、上限 1000：`413 LIMIT_EXCEEDED`，details 為 `{ "limit": "archiveEntries", "maximum": 1000 }`
- 1000 entries：`201`，回傳 `fileCount: 1000`
- 超過 upload byte limit：`413 LIMIT_EXCEEDED`，包含正確 `limit` 與 `maximum`
- 缺少 multipart closing boundary：維持 `422 INVALID_ARTIFACT`
- 所有失敗案例均未留下 site、deployment 或 tmp 殘留；既有 current deployment 不受影響

## 瀏覽器驗證限制

內建瀏覽器能載入管理站，確認 Dashboard、建立表單，以及輸入名稱後自動產生可編輯 slug。測試環境隨後以 `ERR_BLOCKED_BY_CLIENT` 攔截本機 `/api/sites`，檔案選擇器也逾時；系統沒有可用的 Chrome 替代。因此以下項目未被宣告為 PASS：完整瀏覽器上傳、頁面內相對資源與 JavaScript、版本歷史 UI、刪除 UI、origin/cookie 隔離。

## 尚未擴展的測試

- 規格尚未完整定義 name／slug 的所有驗證規則及公開的靜態副檔名清單。
- 本輪未逐一以黑箱 HTTP 重測單檔解壓大小、總解壓大小、path bytes 與 path depth 的精確邊界。
- 本輪未額外加入 absolute path、所有 `..` ZIP 變體及人為注入的儲存裝置故障；既有自動化測試涵蓋相關安全分支。

## 最終自動化驗證

- Build：PASS
- Typecheck：PASS
- Tests：246 passed（contracts 16、server 172、web 58）
- Server coverage：statements 91.43%、branches 87.78%、functions 96.10%、lines 91.52%
- Web coverage：statements 98.31%、branches 91.46%、functions 100%、lines 98.30%
- Acceptance script：PASS，涵蓋 create、update、rollback、delete、nested asset 與 unsafe ZIP

