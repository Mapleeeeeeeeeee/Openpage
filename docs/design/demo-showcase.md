# 獨立 Demo Showcase

## 背景與問題

目前三組 Demo 以一般 artifact records 發布，因此和使用者真正發布的內容混在 Dashboard 清單。Demo 的目的應是說明系統能力與提供範例下載，不應占用 artifact、deployment 或版本歷史。

## 使用者角色

- 內部使用者：第一次接觸服務時，想在一個地方理解支援能力並取得範例檔。
- 內容發布者：希望 Dashboard 只顯示自己真正發布的內容。

## 需求情境

- 內部使用者：When 我想了解服務能力, I want to 打開獨立 Demo 頁面, so I can 在同一頁查看所有範例與下載測試檔。
- 內容發布者：When 我回到 Dashboard, I want to 只看到正式發布內容, so I can 不受內建 Demo 干擾。

## 設計意圖

- Demo 使用獨立 `/demo` route，不建立 site 或 deployment → 因為展示內容不是使用者資料。
- 所有展示收斂成單一頁面 → 因為使用者不應在多個 Demo artifacts 間切換。
- 保留可下載的 HTML 與 ZIP → 因為 Demo 同時是可重複操作的測試素材。
- 第三方 API Demo 明確標示外部依賴與失敗狀態 → 因為 CORS、網路或服務可用性不由本系統控制。

## User Journey

### Journey 1：查看完整展示

前置條件：管理介面可用。

1. 使用者從管理介面進入 Demo → 系統導向 `/demo`。
2. 頁面以單一長頁呈現純 HTML、相對圖片、外部 CSS／JS、同源 JSON、多頁面路徑與跨來源 API 範例。
3. 使用者操作 No-as-a-Service 範例 → 頁面顯示 loading、成功或錯誤狀態。

### Journey 2：取得可上傳範例

前置條件：使用者位於 `/demo`。

1. 使用者選擇單一 HTML 或 ZIP 範例。
2. 系統下載對應檔案 → 使用者可回 Dashboard 自行上傳。

### Journey 3：管理正式內容

前置條件：Dashboard 已存在使用者發布內容。

1. 使用者打開 Dashboard → 清單只顯示資料庫中的正式內容。
2. 內建 Demo 不會出現在清單，也不會建立版本紀錄。

## 替代流程

- 第三方 API 無法連線時，其他 Demo 內容仍可使用，該區塊顯示可重試的錯誤狀態。
- JavaScript 未執行時，頁面仍呈現靜態說明與下載入口。

## 錯誤情境

### 系統錯誤

- Demo 靜態資產缺失時，不影響 Dashboard 或 artifact server。
- 第三方 API 回傳非預期格式時，不插入 HTML，只顯示一般錯誤訊息。

### 使用者誤操作

- 使用者重新整理 `/demo` 時，route 必須可直接載入。
- 未知 route 不應誤顯示 Demo。

### 惡意行為

- 外部 API 文字必須以文字方式輸出，不得作為 HTML 注入。
- Demo 不得取得管理 API 的寫入能力或改變 artifact records。

## Out of Scope

- 影片格式與 HTTP Range Requests。
- Demo 內容的資料庫版本、rollback、rename 或 delete。
- 保證第三方 No-as-a-Service 永久可用。
- 為 allowlist 每一個副檔名製作獨立展示。

## 整合點

- 前端既有 pathname router 與導覽列。
- Production build 與 Vite dev server 的靜態資產。
- `examples/demos/` 中已驗證的 HTML／ZIP 下載檔。
- No-as-a-Service 公開 CORS endpoint。

## Acceptance Criteria

- Given 管理介面已開啟 / When 使用者進入 Demo / Then 系統以單一 `/demo` 頁呈現所有核心內容範例。
- Given 使用者位於 Dashboard / When 頁面載入 / Then 內建 Demo 不會出現在已發布內容清單。
- Given 使用者位於 Demo / When 選擇範例下載 / Then 可取得可重新上傳的單一 HTML 或 ZIP。
- Given 第三方 API 可用 / When 使用者要求新的拒絕理由 / Then 頁面顯示 API 回傳文字與完成狀態。
- Given 第三方 API 失敗 / When 請求結束 / Then 頁面顯示可重試錯誤且其他展示保持可用。
- Given 使用者直接開啟或重新整理 `/demo` / When management server 回應 / Then Demo 頁可正常載入。
- Given Demo 頁載入與互動 / When 查詢 site list / Then 不會新增、更新或刪除任何 site／deployment。

## 開放問題

無。
