---
name: openpage
description: 使用已安裝的 Openpage `page` CLI 發布與管理靜態頁面。適用於部署或更新 HTML、目錄與 ZIP；列出或查看站點；查詢部署紀錄與回滾；修改保留期限、恢復與刪除站點；開啟頁面；以及管理 CLI 設定。觸發詞包含「發布頁面」、「更新網站」、「查看頁面」、「回滾版本」、「修改保留期限」、「恢復頁面」與「刪除頁面」。Server 部署與維護不在此 Skill 的範圍內。
---

# Openpage CLI

使用已安裝的 `page` Client 操作已部署的 Openpage Server。指令與參數以目前安裝版本的 CLI help 為準。

## 確認 Client 可用

第一次操作前執行 `page --version`。若找不到 `page` 或指令失敗，告知使用者需要安裝或修復 Openpage Client。

不確定指令或參數時，先查看說明：

```bash
page --help
page <command> --help
```

使用 CLI 已設定的 Management API URL。若使用者為目前任務提供另一個 Server，在指令中加入 `--api-url <url>`。只有使用者要求變更設定時，才執行 `page config set api-url <url>`。

需要讀取結果或將結果用於後續指令時，加入 `--json`。使用者明確要求在瀏覽器開啟頁面時，執行不含 `--json` 的 `page open`。

## 新站點預設永久保留

未帶 `--to` 的 `page deploy` 會建立新的 Site 與 Version 1，並取得固定的 Artifact URL。未指定 retention 時，標準 Server 設定會永久保留新 Site；Server 維運者可改成有限天數，因此以 CLI 回傳的 retention 為準。需要有限期限時，在建立時明確加入 `--days <days>`，天數可設為 1 至 365；需要覆蓋 Server 的有限預設時，加入 `--forever`。

只有有限期限的 Site 會過期。期限從最後一次有效活動開始計算；成功建立、發布新版、rollback、修改 retention、restore，以及 GET 或 HEAD 既有 Artifact 都算有效活動。對不存在或已過期內容的請求不算活動。

Site 到達 `expiresAt` 後會變成 expired，公開 Artifact URL 回傳 404。原內容與版本再保留 3 天，期間可用 `page restore` 恢復原網址；到達 `purgeAfter` 後永久刪除 Site、所有版本與 Artifact。

帶 `--to` 的 deploy 會在原 Site 建立下一版，固定網址、名稱與 retention 不變。

## 支援的操作

### 發布與查看頁面

- 建立站點：`page deploy <path>`
- 更新既有站點：`page deploy <path> --to <artifact-url-or-site-id>`
- 列出站點：`page list`
- 查看站點：`page show <artifact-url-or-site-id>`
- 查看部署紀錄：`page history <artifact-url-or-site-id>`
- 在瀏覽器開啟頁面：`page open <artifact-url-or-site-id>`

`deploy` 接受 HTML 檔案、目錄或 ZIP 檔案。名稱、標籤、保留期限與 force 等選項，以目前版本的 `page deploy --help` 為準。回報 CLI 傳回的正式 Artifact URL，不自行組合網址。

### 管理既有頁面

- 回滾版本：`page rollback <artifact-url-or-site-id> <version>`
- 設定保留天數：`page retention <artifact-url-or-site-id> --days <days>`
- 永久保留：`page retention <artifact-url-or-site-id> --forever`
- 恢復已過期站點：`page restore <artifact-url-or-site-id>`
- 永久刪除：`page delete <artifact-url-or-site-id> --yes`

### 管理 Client 設定

- `page config set api-url <url>`
- `page config get api-url`
- `page config list`
- `page config unset api-url`

## 找到正確的站點

變更既有站點時，使用完整 Artifact URL 或 Site UUID。若使用者只提供部分名稱或無法唯一判斷的描述，先執行 `page list`，列出符合項目的 ID 與 URL，請使用者選擇。

更新、回滾、修改保留期限、恢復或刪除前，先執行 `page show`，確認查到的站點符合使用者要求。

## 變更前取得確認

回滾、修改保留期限、恢復或永久刪除前，顯示確切站點與變更結果，取得使用者對該站點與操作的確認後再執行。目標或操作內容改變時，重新取得確認。

只有 CLI 回報 stale deployment conflict，且使用者同意取代較新的 active deployment 時，才能加入 `--force`。只有使用者確認永久刪除後，才能加入 delete 所需的 `--yes`。

## 只透過 Client 操作

使用 `page` 完成 Openpage Client 操作。Server 部署、直接呼叫 Management HTTP、存取 SQLite、管理憑證與修改基礎設施，交由 Server 維運流程處理。

變更成功後，回報 Site ID、相關的 active version 或 retention，以及 CLI 傳回的正式 Artifact URL。
