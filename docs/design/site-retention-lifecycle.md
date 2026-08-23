# Site 保留與自動清除

## 背景與問題

發布服務會持續保存每個 Site 的版本紀錄與 artifact files。若使用者建立內容後不再管理，儲存空間會一直增加；管理者也無法分辨哪些內容仍有人使用。

服務需要依 Site 的最後活動時間自動判斷是否仍在使用。長期沒有活動的 Site 先停止提供內容，保留短期恢復機會，之後才永久刪除。仍有人成功開啟的 Site 會延後到期，避免刪除看似沒有更新、實際仍被閱讀的內容。

若不處理，部署時間越長，SQLite metadata、版本歷史與 filesystem artifacts 只會增加，不會自行回收；若直接自動刪除，又可能讓發布者無法挽回誤判或短期無人查看的內容。

## 使用者角色

- Site owner：管理自己發布的內容，選擇保留期限，在 Site 過期後的寬限期內決定是否恢復。
- Artifact viewer：透過固定網址閱讀已發布內容；成功存取代表該 Site 仍有使用需求。
- System：追蹤活動時間、停止提供過期內容，並在寬限期結束後永久刪除。

System Demo 是服務提供的固定範例，不屬於一般 Site 的保留流程，固定為永不過期。

## 需求情境

- Site owner：When 我建立只在一段時間內有用的內容, I want to 設定保留期限, so I can 不必日後手動回來清除。
- Site owner：When 我的 Site 因沒有活動而過期, I want to 在永久刪除前恢復, so I can 挽回仍需要的內容與原固定網址。
- Site owner：When 我需要長期保留一個 Site, I want to 將它設為永不過期, so I can 不受自動清除影響。
- Artifact viewer：When 我持續使用一個 Site, I want to 每次成功存取都延後到期時間, so I can 不會在仍閱讀內容時遇到自動刪除。
- System：When 一個 Site 已過期且超過恢復期限, I want to 刪除 metadata、版本與 artifacts, so I can 回收不再使用的儲存空間。

## 設計意圖

- 保留期限套用在整個 Site，不套用在個別 deployment → 因為固定網址、current deployment 與 rollback 歷史共同構成一個可管理內容；個別版本分別到期會讓 rollback 結果不可預期。
- 一般 Site 預設永不過期 → 因為發布成功後，使用者預期固定網址持續存在；短期內容由建立者明確設定期限。
- 過期後保留 3 天恢復期 → 因為直接刪除無法挽回，短期寬限能避免排程或誤判造成不可逆損失。
- 過期期間保留全部內容，但 artifact URL 統一回 404 → 因為 owner 要能直接恢復原版本，而外部瀏覽者不應得知 Site 是過期、未授權或不存在。
- 成功閱讀也算活動 → 因為內容即使沒有重新發布，只要仍有人閱讀就有保留價值。
- Private Site 只有通過授權的成功存取才算活動 → 因為未授權掃描不能阻止內容過期。
- 每個 Site 可選 1 至 365 天或永不過期 → 因為短期報告與長期文件需要不同保留期限，單一全域數值不足以表達用途。
- 永久刪除後不在產品介面保留記錄 → 因為此功能的目的包含回收資料；刪除完成後原 slug 可以重新使用。
- System Demo 永不過期 → 因為它是服務能力說明，不應依瀏覽量或管理操作消失。

## 狀態與活動規則

```mermaid
stateDiagram-v2
    [*] --> Active: 建立 Site
    Active --> Active: 有效活動，重新計時
    Active --> Expired: 超過 Site 保留期限沒有活動
    Expired --> Active: Owner 在 3 天內恢復
    Expired --> PermanentlyDeleted: 恢復期限結束
    PermanentlyDeleted --> [*]
```

### Active

Active Site 正常提供 current deployment。每次有效活動都以活動發生時間重新計算完整保留期限。

以下操作算有效活動：

- 建立 Site。
- 發布新 deployment。
- Rollback 到既有 deployment。
- 修改名稱、visibility 或保留期限。
- 從 Expired 恢復。
- 對 Active artifact 的有效路徑發出 GET 或 HEAD，且請求通過適用的授權並成功取得內容或 redirect。
- 載入入口 HTML 所引用的 CSS、JavaScript、圖片或其他有效 artifact files。

Visibility 的最終命名由 `openapi-agent-cli` 設計更新為 private／shared，取代本文件早期暫用的 Internal／Unlisted／Private 三分法。Shared Site 的匿名成功存取算活動；Private Site只有通過AuthZ的owner成功存取才算活動。

以下請求不算活動：

- 不存在的 slug 或檔案所回應的 404。
- Expired Site 所回應的 404。
- 未通過 Private Site 授權而回應的 404。
- 處理失敗或沒有成功提供 artifact 的請求。

### Expired

Site 超過設定的保留天數沒有活動後進入 Expired，並開始固定 3 天的恢復期。

- Artifact URL 對 owner、已授權使用者與其他瀏覽者統一回 404。
- GET 或 HEAD 不會恢復 Site，也不會更新活動時間。
- Site metadata、current deployment、完整 deployment history 與所有 artifact files 都保留。
- Owner 的 Dashboard 與 CLI 仍顯示 Site、永久刪除時間與剩餘恢復時間。
- Owner 可以執行恢復；恢復後沿用原 current deployment 與固定網址，並從恢復時間重新計算完整保留期限。
- 不發送 Email、Teams 或其他主動通知。

### Permanently Deleted

Expired Site 超過 3 天仍未恢復後，System 永久刪除：

- Site metadata。
- Current deployment 指向。
- 全部 deployment history。
- 全部 artifact files。

刪除完成後，Dashboard 與 CLI 不再顯示該 Site，原 artifact URL 維持 404，原 slug 可以立即用於建立新的 Site。產品資料庫不保留可查詢的 tombstone；server 或 security log 可以保留不含 artifact 內容的刪除事件。

## 保留期限

- 一般 Site 預設為永不過期。
- Owner 可為每個 Site 設定 1 至 365 的整數天數。
- Owner 可將 Site 設定為永不過期。
- 修改保留期限本身算有效活動，因此會從修改時間重新計算。
- System Demo 固定為永不過期，不能由一般 Site 設定流程改成有限期限。
- Expired 恢復期固定為 3 天，不隨 Site 的保留期限改變。

## User Journey

### Journey 1：Owner 建立或調整保留期限

前置條件：使用者有權管理該 Site。

1. Owner 建立 Site → 系統預設為永不過期，顯示最後活動時間且不顯示預計到期時間。
2. Owner 將期限改為 1 至 365 天的整數或永不過期 → 系統保存新設定，並以修改時間作為最新活動時間。
3. Owner 回到 Dashboard 或透過 CLI 查詢 → 系統顯示目前 retention、最後活動時間與預計到期時間；永不過期的 Site 不顯示到期倒數。

### Journey 2：Viewer 存取內容並延後到期

前置條件：Site 是 Active，且 viewer 的請求符合該 Site 的 visibility 與授權規則。

1. Viewer 透過固定網址開啟 artifact → 系統正常提供內容。
2. 成功的 GET 或 HEAD 被記為 Site 活動 → 預計到期時間從這次活動重新計算完整保留期限。
3. 同一頁載入多個有效 assets → 這些成功存取都代表 Site 仍被使用，最後活動時間以其中最近一次成功存取為準。

### Journey 3：System 將無活動 Site 設為過期

前置條件：一般 Site 已超過自身保留期限，期間沒有任何有效活動。

1. System 將 Site 轉為 Expired → current deployment 與所有檔案仍保留，但 artifact URL 開始回 404。
2. Owner 查看 Dashboard 或 CLI → 系統顯示 Site 已過期、永久刪除時間與恢復操作。
3. 任何人嘗試存取 artifact → 系統回 404，不揭露 Site 是否存在或過期，也不延長恢復期。

### Journey 4：Owner 恢復 Expired Site

前置條件：Site 是 Expired，且仍在 3 天恢復期內。

1. Owner 在 Dashboard 或 CLI 選擇恢復 → 系統將 Site 恢復為 Active。
2. 系統沿用過期前的 current deployment 與固定網址 → 不要求 Owner 重新上傳。
3. 恢復時間成為最新活動時間 → 系統依 Site 原本設定重新計算完整保留期限。
4. Viewer 再次開啟固定網址 → 系統提供原 current deployment。

### Journey 5：System 永久刪除 Expired Site

前置條件：Site 已 Expired 超過 3 天，且 Owner 未恢復。

1. System 永久刪除 Site metadata、deployment history 與 artifacts → 儲存空間被回收。
2. Dashboard 與 CLI 不再顯示該 Site → Owner 無法再恢復。
3. 原固定網址回 404 → 不顯示過期或刪除原因。
4. 使用者以原 slug 建立新 Site → 系統允許建立，且新 Site 與已刪除內容沒有關聯。

## 替代流程

- 永不過期：Site 保持 Active，不因時間進入 Expired；Owner 主動刪除時仍依一般刪除流程處理。
- 自訂期限：Owner 可依內容用途選擇 1 至 365 天；修改後從當下重新計算。
- Private access：只有通過 AuthZ 的成功 GET 或 HEAD 延後到期，未授權請求維持 404 且不算活動。
- Shared access：匿名成功 GET 或 HEAD 延後到期。
- System Demo：不顯示 retention 設定，也不進入 Expired 或 Permanently Deleted。

## 錯誤情境

### 系統錯誤

- System 無法完成 Expired 轉換時，Site 保持原狀，避免 metadata 與 artifact 出現不同狀態。
- 永久刪除只完成部分資料時，System 可在後續執行中繼續清理；已刪除的 Site 不再提供 artifact。
- 恢復失敗時，Site 保持 Expired，原 artifact URL 繼續回 404，檔案仍保留到永久刪除時間。
- 成功存取與過期判斷同時發生時，該次有效存取會阻止 Site 因無活動而過期或刪除。

### 使用者誤操作

- Owner 輸入小於 1、大於 365、非整數或無法解析的天數時，系統拒絕更新並保留原設定。
- Owner 嘗試恢復 Active Site 時，系統不改變狀態，並回覆 Site 尚未過期。
- Owner 在 3 天恢復期結束後嘗試恢復時，系統回覆找不到 Site，不揭露已永久刪除的歷史資料。
- 非 owner 嘗試修改 retention 或恢復 Site 時，系統不執行操作，也不因此更新活動時間。

### 惡意或非預期存取

- 掃描不存在的 slug、path 或 Private Site 不會延長任何 Site 的生命週期。
- 不存在、Private、Expired 與 Permanently Deleted 對未授權使用者使用相同的 404 回應，避免回應揭露 Site 狀態。
- 高頻 artifact access 可以合併活動時間更新，但對外呈現的到期時間以最近一次符合規則的成功存取為準。

## Out of Scope

- Email、Teams、Slack 或 webhook 到期通知。
- 依個別 deployment 設定不同保留期限。
- Owner 自訂 3 天恢復期。
- 永久刪除後的產品內 tombstone、回收筒或內容復原。
- 保存已刪除 artifact 的備份。
- 依瀏覽次數、流量或儲存容量決定是否過期。
- Retention 以外的版本數量上限或只刪除舊 deployment。
- CLI 的完整 command grammar、Microsoft Entra ID登入與private/shared權限模型；這些由各自的設計文件定義。

## 整合點

- AuthN/AuthZ：Owner 身分決定誰能修改 retention 與恢復；Private Site 只有通過授權的成功存取算活動。
- Artifact serving：GET、HEAD、redirect、有效 asset 與 404 結果會影響是否記錄活動。
- Dashboard 與 CLI：需要顯示 retention、最後活動、預計到期、Expired 倒數與恢復操作。
- Publishing lifecycle：create、deploy、rollback、設定修改與 restore 都會更新 Site activity。
- System Demo：既有 system marker 用來排除自動過期與刪除。
- Storage cleanup：永久刪除會移除 SQLite metadata、deployment history 與 filesystem artifacts，並與同時發生的發布、讀取及恢復協調。
- Configuration：服務預設使用 forever retention，並提供固定 3 天恢復期；環境設定的具體名稱與排程方式由架構階段決定。

## Acceptance Criteria

- Given Owner 建立一般 Site 且沒有指定 retention
  When 建立完成
  Then 系統顯示永不過期，且預計到期時間是 null

- Given Owner 管理一個 Active Site
  When Owner 將 retention 設為 1 至 365 天的整數
  Then 系統保存新期限，並從修改時間重新計算預計到期時間

- Given Owner 管理一個一般 Site
  When Owner 將 retention 設為永不過期
  Then Site 不會因無活動進入 Expired

- Given System Demo 存在
  When 長時間沒有管理操作或 artifact 存取
  Then System Demo 仍維持 Active 且不被自動刪除

- Given Active Site 尚未到期
  When viewer 成功 GET 或 HEAD 有效 artifact path
  Then 系統以這次成功存取更新 Site activity 並重新計算完整保留期限

- Given Active Shared Site
  When 匿名 viewer 成功存取有效 artifact
  Then 系統接受匿名存取並以該次存取延後到期時間

- Given Active Private Site
  When 通過 AuthZ 的 viewer 成功存取有效 artifact
  Then 系統以已授權 viewer 的存取延後到期時間

- Given slug、artifact path 不存在，或 Private request 未通過授權
  When request 收到 404
  Then request 不更新任何 Site 的 activity

- Given 一般 Site 超過自身 retention 且沒有有效活動
  When System 執行到期判斷
  Then Site 進入 Expired，artifact URL 回 404，而 metadata、deployment history 與 artifact files 仍完整保留

- Given Site 是 Expired 且仍在 3 天恢復期
  When Owner 查看 Dashboard 或 CLI
  Then 系統顯示永久刪除時間、剩餘恢復時間與恢復操作

- Given Site 是 Expired
  When 任意 viewer GET 或 HEAD 原 artifact URL
  Then 系統回 404，不更新 activity，也不揭露 Site 的狀態

- Given Site 是 Expired 且仍在恢復期
  When Owner 執行恢復
  Then Site 恢復為 Active，沿用原 current deployment 與固定網址，並從恢復時間重新計算保留期限

- Given Site 已 Expired 超過 3 天
  When System 完成永久刪除
  Then Site metadata、全部 deployments 與 artifact files 都被刪除，Dashboard 與 CLI 不再顯示該 Site

- Given Site 已被永久刪除
  When 使用者以相同 slug 建立新 Site
  Then 系統允許建立，且新 Site 不包含已刪除內容或歷史

- Given 成功 artifact access 與到期判斷同時發生
  When 該 access 符合 activity 規則
  Then Site 不會因忽略這次 access 而進入 Expired 或被永久刪除

## 開放問題

無。排程頻率、活動時間寫入的合併策略、資料模型、設定名稱與跨程序協調方式由架構階段決定，使用者可見行為以本文件為準。
