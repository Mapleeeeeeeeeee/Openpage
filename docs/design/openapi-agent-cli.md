# OpenAPI 與 Agent CLI

## 背景與問題

目前使用者只能透過 Management UI 或直接呼叫 HTTP API 發布內容。人類需要手動操作表單，AI Agent 則要自行拼接 route、multipart 欄位與 response；只要後端調整 path、status 或欄位，前端與自動化就可能在執行時才發現不一致。

本功能提供名為 `page` 的 CLI，讓人類與 AI Agent 用同一組命令發布及管理 HTML Artifact。最常用的流程是 fire-and-forget：使用者只提供 HTML、ZIP 或 build output directory，系統建立新的 UUID Site 並回傳固定網址，不要求先建立 project、命名 Site 或保存本機 project config。

後端同時提供 OpenAPI contract，Web 與 CLI 使用由該 contract 產生的 client。API 變更若沒有同步產生 contract 與 client，應在交付前被發現，不能等到使用者操作時才失敗。

## 使用者角色

- 人類使用者：需要用一條命令快速發布內容、取得網址、更新版本與 rollback。
- AI Agent：需要穩定的命令、JSON schema、exit code 與錯誤代碼，才能串接後續任務。
- Web 使用者：繼續使用既有 Management UI，不因導入 generated client 而改變操作流程。
- API 維護者：需要由單一 contract 同步後端、Web 與 CLI，避免 route、multipart 欄位或 response 漂移。
- 未來已登入使用者：只管理自己的 Site；此身份與權限模型不在第一版實作，但目前設計不能阻礙後續接入。

## 需求情境

- 人類使用者：When 我只有一個建置完成的目錄，I want to 直接執行 deploy，so I can 立即取得可分享網址，不必先建立 project 或手動壓 ZIP。
- AI Agent：When 我需要把產生的 HTML 交付給使用者，I want to 取得結構穩定的 JSON，so I can 將 URL、Site ID 與 version 傳給下一個步驟。
- 內容維護者：When 我需要修正已分享的頁面，I want to 指定原網址建立下一版，so I can 保持連結不變並保留 history。
- 內容維護者：When 另一個合法 client 已先更新同一個 Site，I want to 收到 conflict，so I can 先檢查新版內容而不是靜默覆蓋 active version。
- API 維護者：When 我修改 Management API，I want to 立即知道 Web 或 CLI contract 是否過期，so I can 在發布前修正所有 consumer。

## 設計意圖

- 沒有 update target 就建立新 Site：fire-and-forget 是主要流程，不要求使用者理解 project 或 remote。
- Site ID、slug 與預設名稱使用同一個 Server-generated UUID：第一次 deploy 不要求輸入名稱或 URL，且建立責任留在 server。
- 指定 `--to` 才更新既有 Site：CLI 不使用檔案路徑、目前目錄或跨 session cache 猜測 Artifact identity。
- 一個 Site 有自己的版本鏈：每次更新建立下一版，固定 URL 指向 active version，rollback 不建立新版本。
- CLI 不建立 project-local config：同一個路徑可能在不同 checkout 代表不同內容，不能把路徑當 Site identity。
- Human output 與 JSON output 分開：預設文字供人閱讀；`--json` 才是可供程式依賴的穩定 contract。
- 預設拒絕 stale update：同一 owner 的 Browser、CLI 或多個 Agent 仍可能併發；ownership 與 optimistic conflict 解決不同問題。
- CLI preflight 提早回報常見錯誤，server 仍是安全規則的最終判定者：不能因 client 已檢查就略過 server validation。
- OpenAPI 是 consumer contract 的單一來源：Web 與 CLI 不各自手寫 path、method、status、multipart 欄位與 response type。
- Web 保留 MVVM：generated client 只負責 transport，ViewModel 與 View 不直接依賴 generated implementation。
- SQLite 保留在本機 MVP：不同 Site 的寫入可以排隊處理；未量到吞吐瓶頸前不連同 CLI 一起更換 persistence。
- 第一版不加入假的登入或 visibility：Management API 在 Auth 完成前只限本機或可信網路使用。

## CLI 命令

### 發布與版本

```bash
page deploy <path> [--name <name>] [--label <label>] [--days <days> | --forever] [--api-url <url>] [--json | --quiet]
page deploy <path> --to <url-or-uuid> [--label <label>] [--force] [--api-url <url>] [--json | --quiet]
page list [--api-url <url>] [--json]
page show <url-or-uuid> [--api-url <url>] [--json]
page history <url-or-uuid> [--api-url <url>] [--json]
page rollback <url-or-uuid> <version> [--api-url <url>] [--json]
page open <url-or-uuid> [--api-url <url>] [--json | --quiet]
```

`--api-url`與輸出選項是remote command的global options，放在subcommand前後都使用相同語意；文件範例統一放在command最後。相同option重複出現時視為用法錯誤，不採最後一個值。

`deploy` 接受三種來源：

- 單一 `.html` 檔案。
- 已建立的 `.zip` 檔案。
- 根目錄含 `index.html` 的 directory；CLI 將內容打包後上傳。

未指定 `--to` 時，系統建立新 Site 與 Version 1。指定 URL 或 UUID 時，系統在該 Site 建立下一版，URL 不變。

Version 可加上選填 label：

```bash
page deploy ./dist --label "修正手機版"
```

第一次 deploy 沒有 label 時顯示 `Initial deployment`；後續版本沒有 label 時顯示 `Deployment <version>`。Label 是 history 中的人類可讀說明，不參與 Site identity。

`--name`、`--days` 與 `--forever` 只用於建立新 Site。更新既有 Site 時，名稱與 retention 保持不變；使用者可另執行 retention command。`--force` 只與 `--to` 一起使用。

### Retention 與刪除

```bash
page deploy ./dist --days 30 [--api-url <url>] [--json | --quiet]
page deploy ./dist --forever [--api-url <url>] [--json | --quiet]
page retention <url-or-uuid> --days 30 [--api-url <url>] [--json]
page retention <url-or-uuid> --forever [--api-url <url>] [--json]
page restore <url-or-uuid> [--api-url <url>] [--json]
page delete <url-or-uuid> --yes [--api-url <url>] [--json]
```

未指定 retention 時沿用 Server 預設；未調整環境設定時永久保留。`--days` 與 `--forever` 互斥。Delete 只有明確帶 `--yes` 才執行，避免人類或 Agent 誤刪。

### API 位置

```bash
page config set api-url https://pages-api.company [--json]
page config get api-url [--json]
page config unset api-url [--json]
page config list [--json]
```

解析優先序：

1. 當次 command 的 `--api-url`。
2. `PAGE_API_URL` 環境變數。
3. 使用者層級 CLI config。
4. 預設 `http://localhost:3000`。

API URL 是 Management API origin。Artifact URL 由 API response 提供，不由使用者另外設定。User config 不保存 token；未來 credential 交由適合的 credential store 管理。

## User Journey

### Journey 1：Fire-and-forget 建立新 Site

前置條件：Management API 可連線，來源是有效 HTML、ZIP 或 directory。

1. 使用者執行 `page deploy <path>`，不提供名稱、slug 或 target。
2. CLI 在本機驗證路徑與可判斷的 artifact 結構；directory 由 CLI 打包。
3. Server 建立 UUID Site 與 Version 1；Site ID、slug 與預設名稱使用同一個 UUID。
4. CLI 顯示固定 Artifact URL、Site ID 與 version。
5. CLI 不在目前 project 寫入 Site mapping；下一次不指定 `--to` 時會建立另一個新 Site。

### Journey 2：更新既有 URL

前置條件：使用者持有 Site URL 或 UUID，且 Site 仍可更新。

1. 使用者執行 `page deploy <path> --to <url-or-uuid>`。
2. CLI 取得該 Site 的目前 active deployment，並提交更新所依據的版本。
3. 若期間沒有其他更新，Server 建立下一版並將它設為 active。
4. CLI 回傳相同 Artifact URL、新 deployment ID、version 與 label。
5. 若 active deployment 已改變，Server 拒絕 stale update；CLI 顯示 conflict，不靜默覆蓋。
6. 使用者明確加上 `--force` 時，才略過 stale update 保護。

### Journey 3：查看 history 並 rollback

前置條件：Site 至少有兩個版本。

1. 使用者執行 `page history <url-or-uuid>`。
2. CLI 列出 version、label、建立時間與 active 狀態。
3. 使用者執行 `page rollback <url-or-uuid> 2`。
4. Version 2 成為 active，Artifact URL 不變；系統不建立新的 version。
5. CLI 顯示 rollback 後的完整 Site 與 active deployment。

### Journey 4：AI Agent 串接部署結果

前置條件：AI Agent 需要把發布結果交給下一個自動化步驟。

1. Agent 執行 `page deploy <path> --json`。
2. CLI 的 stdout 只輸出符合穩定 schema 的 JSON；診斷資訊寫入 stderr。
3. Agent 讀取 Site ID、deployment ID、version 與 Artifact URL。
4. Command 失敗時，CLI 使用非零 exit code與 machine-readable error；不輸出看似成功的部分結果。

### Journey 5：API contract 變更

前置條件：API 維護者修改 route、request、multipart field、status、response 或 error contract。

1. 維護者重新產生 OpenAPI 與 client。
2. 若 committed contract 或 generated client 過期，檢查失敗並指出 drift。
3. Web 與 CLI 經各自 adapter 使用同一份 generated client。
4. 既有 Management UI 與 CLI Journeys 通過後，變更才可交付。

## 替代流程

- 使用者可傳 `--name` 設定 Site 顯示名稱；未提供時保持 UUID，不從 HTML `<title>` 推導名稱。
- 使用者可傳完整 Artifact URL或 UUID 給 `--to` 與其他管理命令；CLI 會正規化成同一 Site identity。
- 使用者不知道既有 URL 時，可執行 `page list` 找回 Site，再執行 show、history 或 update。
- Human output 是預設；`--json` 提供穩定資料。`--quiet` 只適用於 deploy 與 open，成功時只輸出 Artifact URL，供簡單 shell chaining。
- API 暫時不可連線時，CLI 不建立離線 queue，也不把 deploy 視為成功；使用者修正 API URL或服務狀態後重試。

## 錯誤情境

### 本機輸入錯誤

- 路徑不存在或無法讀取。
- 來源不是 HTML、ZIP 或 directory。
- Directory 或 ZIP 的根目錄缺少 `index.html`。
- ZIP 損壞、含危險路徑、symlink、dotfile 或不支援的檔案類型。
- 檔案大小、解壓大小、entry 數或路徑限制超出服務規則。
- `--days` 與 `--forever` 同時出現，或 days 超出有效範圍。
- `--to` 不是有效 UUID，也不是本服務的 Artifact URL。

CLI 能在本機確認時應於上傳前停止，指出失敗來源與修正方向，並使用非零 exit code。新 deploy 的 preflight 失敗不能建立空 Site；update preflight 失敗不能改變目前 active version。

### Server 與網路錯誤

- API URL 無效、服務無法連線或 response 不符合 contract。
- Site 不存在、已永久刪除或目前狀態不允許更新。
- Server 拒絕 artifact 或 retention 設定。
- Stale update 與其他 client 發生 conflict。
- Upload 傳輸中斷或 server error。

CLI 保留 server error code，並提供適合人閱讀的說明；`--json` 則回傳固定 error shape。失敗時不能把 URL 或 version 以成功格式輸出。

Server validation、upload 中斷、storage、metadata 或 active-version切換任一步驟失敗時，建立流程不能留下空 Site或半成品Version；更新流程不能改變原active deployment。使用者重試前看到的固定URL與current內容保持不變。

### 惡意或高風險操作

- CLI validation 不能取代 Server validation。
- UUID 的不可猜測性不能取代未來的 owner authorization。
- `--force` 只能略過 stale update 保護，不能略過 AuthZ、artifact safety 或 lifecycle 限制。
- Delete 缺少 `--yes` 時不執行。
- User config 不能保存未來的 access token、refresh token或其他 secret。
- Auth 上線前，未驗證的 Management API 僅能用在本機或可信網路。

## 輸出契約

### Human output

預設輸出提供精簡摘要，例如：

```text
Deployed version 1
Site: 550e8400-e29b-41d4-a716-446655440000
Retention: forever
URL: http://127.0.0.1:3001/s/550e8400-e29b-41d4-a716-446655440000/
```

Human output 可改善排版與文字，不作為 machine contract。

### JSON output

`--json` 的 stdout 只包含一個 JSON document。所有成功結果使用：

```json
{
  "ok": true,
  "data": {}
}
```

各 command 的 `data` shape如下：

- deploy、show、rollback、retention、restore：`{ "site": SiteDetail, "deployment": Deployment | null }`。只有deploy一定回傳本次deployment；其他command沒有新deployment時為`null`。
- list：`{ "sites": SiteSummary[] }`。
- history：`{ "siteId": string, "artifactUrl": string, "deployments": Deployment[] }`。
- delete：`{ "deleted": true, "siteId": string }`。
- open：`{ "artifactUrl": string, "opened": boolean }`；JSON模式只回傳資料，不啟動瀏覽器，`opened`為`false`。
- config set：`{ "key": "api-url", "value": string }`。
- config unset：`{ "key": "api-url", "removed": boolean }`。
- config get：`{ "key": "api-url", "value": string, "source": "environment" | "user" | "default" }`，回傳依優先序解析後的effective URL。此command不接受`--api-url`，因此不會以command flag遮蔽查詢結果。
- config list：`{ "values": { "api-url": { "stored": string | null, "effective": string, "source": "environment" | "user" | "default" } } }`。`stored`只代表user config；`effective`反映環境變數、user config與localhost fallback。

`SiteDetail`、`SiteSummary`與`Deployment`的欄位由OpenAPI contract定義。Deploy成功資料可直接取得：

- Site ID。
- slug。
- Artifact URL。
- active deployment ID。
- version。
- label。
- lifecycle 與 retention。

所有失敗結果使用：

```json
{
  "ok": false,
  "error": {
    "code": "ROOT_INDEX_REQUIRED",
    "message": "index.html was not found at the artifact root",
    "details": {}
  }
}
```

`details`永遠是JSON object；沒有額外資料時使用空object，不使用`null`。Error至少包含：

- 穩定 error code。
- 可讀 message。
- 有助修正且不含敏感資料的 details。

CLI exit code分類如下：

| Exit code | 分類                                                        |
| --------: | ----------------------------------------------------------- |
|         0 | 成功                                                        |
|         1 | CLI內部非預期錯誤                                           |
|         2 | Command用法或本機輸入錯誤                                   |
|         3 | Site不存在或已永久刪除                                      |
|         4 | Stale update conflict                                       |
|         5 | 尚未選定Site前即可判定的登入失敗或token失效；保留給Auth功能 |
|         6 | API無法連線、timeout或傳輸中斷                              |
|         7 | Server拒絕操作或response不符合contract                      |
|         8 | 本機OS整合失敗，例如無法啟動預設瀏覽器                      |

JSON的`error.code`提供細部原因；exit code只負責讓shell與Agent選擇處理類別。

未來Auth上線後，resource-level非owner操作由Server統一回傳與Site不存在相同的404，CLI同樣使用exit code 3。CLI不能依token存在或本機身份將該404重新分類成exit code 5，避免洩漏Site是否存在。

### Quiet output

`--quiet`只支援deploy與open，成功時只輸出Artifact URL。其他command使用quiet會以用法錯誤結束。`--quiet`與`--json`互斥；失敗仍以非零exit code結束，診斷寫入stderr。

`page open`在人類預設模式與quiet模式都會要求OS以預設瀏覽器開啟Artifact URL；預設模式另外顯示已開啟的URL，quiet只輸出URL。OS接受開啟要求後command視為成功，不宣稱瀏覽器已完成載入。無可用瀏覽器或launcher拒絕時，CLI使用exit code 8並回傳`BROWSER_OPEN_FAILED`。JSON模式不產生瀏覽器side effect，只回傳`opened: false`與URL。

## 未來 Visibility 與 Auth 邊界

第一版沒有登入，因此不實作 visibility command。Auth 完成後只加入兩種狀態；這項決策取代 retention 設計中暫用的 Internal／Unlisted／Private 三分法：

- `private`：只有 owner 可讀取。
- `shared`：任何持有固定 URL 的人可匿名讀取，但不能操作 Management API。

Retention activity 的對應規則是：shared的匿名成功GET或HEAD算活動；private只有owner通過授權後的成功GET或HEAD算活動。未授權private request維持404且不算活動。

Visibility 屬於 Site，不屬於單一 deployment。Shared Site 後續 deploy、rollback 與 restore 都維持 shared；只有明確 share／unshare 操作才改變。Shared 轉回 private後，URL 不變，非 owner存取一律回空 body 404。

所有 private 與 shared Page 都不進公開列表、不提供搜尋，也不能被搜尋引擎收錄。No-index 政策由 Artifact HTTP boundary 統一提供，不要求上傳內容自行加入 HTML meta tag。

Auth 上線後：

- Management list 只列出目前 owner 的 Site。
- 所有 Site 管理操作都驗證 owner；非 owner統一回 404。
- Shared viewer只能讀 Artifact，不能讀 history、retention或其他 Management資料。
- `(tenant ID, object ID)` 等不可變身份將由 Auth feature定義；本功能不先建立假的 owner。
- CLI transport保留未來加入 Bearer credential provider的邊界，但第一版只提供匿名本機模式。

## Out of Scope

- Microsoft Entra ID、JWT validation、login、logout與token refresh。
- Site owner migration、resource-level AuthZ與管理者角色。
- Private／shared切換、分享UI、ACL、指定使用者分享與公開目錄。
- Comments、reply、resolve及獨立asset management。
- Runtime capabilities或contract version negotiation。
- Preview branch URLs、Git branch integration與continuous deployment。
- PostgreSQL、object storage、多instance deployment與per-Site distributed locking。
- 離線deploy queue或背景重試服務。
- 將 CLI 發布至公開 npm registry；package distribution由architecture階段決定。

## 整合點

- 既有 Management API、PublishingService、SiteQueryService與retention lifecycle。
- 既有 HTML／ZIP upload policy、filesystem storage及version history。
- 既有Web MVVM的 `SiteApi` boundary。
- OpenAPI contract與generated TypeScript client。
- 使用者層級CLI config與未來credential provider。
- 未來Auth、owner與private/shared visibility設計。

## Acceptance Criteria

- Given 使用者有一個有效的HTML、ZIP或含根目錄`index.html`的directory
  When 使用者執行`page deploy <path>`且未指定target
  Then 系統建立新的UUID Site與Version 1，回傳固定Artifact URL，且不要求名稱、slug或project初始化

- Given 使用者未提供name、label或retention
  When 新Site建立成功
  Then Site的ID、slug與顯示名稱使用同一個系統產生UUID，Version 1顯示初始label，並套用Server預設的永久保留政策

- Given 使用者提供有效的name、label與retention選項
  When CLI完成首次發布
  Then 回傳的Site、Version與retention反映使用者指定值

- Given 使用者提供directory
  When CLI準備deploy
  Then CLI打包directory內容並發布，且根目錄HTML與相對路徑assets能從固定URL載入

- Given HTML、ZIP或directory在本機即可判定無效
  When 使用者執行deploy
  Then CLI以非零exit code和可理解的錯誤停止，不建立空Site，也不改變既有Site的active version

- Given artifact已開始上傳或進入Server處理
  When Server validation、傳輸、storage、metadata或active-version切換失敗
  Then 新建流程不留下空Site或半成品Version，更新流程維持原active version與可讀內容

- Given 使用者持有既有Site URL或UUID
  When 執行`page deploy <path> --to <target>`且該Site未被其他client更新
  Then 系統建立下一版、保留原URL與history，並回傳新的active deployment

- Given 使用者開始更新後，另一個合法client已先改變active deployment
  When 使用者提交未加force的更新
  Then 系統拒絕stale update並回傳conflict，不靜默覆蓋較新的active version

- Given 使用者在stale conflict後明確加入force
  When 重新deploy同一個Site
  Then 系統可建立下一版，但force不能略過owner、artifact safety或lifecycle限制

- Given Site有多個版本
  When 使用者查看history並rollback到指定version
  Then 指定version成為active，Artifact URL不變，且系統不建立額外version

- Given 使用者執行list、show、history、retention、restore、delete或open
  When target存在且操作有效
  Then CLI顯示與Management API一致的最新結果；delete缺少yes確認時不執行

- Given 使用者設定CLI API URL
  When 後續command未提供更高優先序的值
  Then CLI使用user config；command flag與環境變數可依定義順序覆寫，未設定時使用localhost預設值

- Given 人類使用者未指定輸出模式
  When command完成
  Then CLI顯示精簡可讀摘要，成功與失敗不混在同一種格式

- Given AI Agent使用JSON模式
  When command成功或失敗
  Then stdout只有符合各command固定shape的JSON，nullable與empty object規則一致，command依錯誤分類使用定義的exit code，診斷不污染JSON輸出

- Given 使用者使用quiet模式
  When deploy或open完成
  Then stdout只包含Artifact URL；quiet與JSON同時出現時CLI拒絕執行

- Given 使用者對list、show、history、rollback、retention、restore、delete或config使用quiet
  When CLI解析command
  Then CLI以用法錯誤結束，不執行遠端mutation

- Given 使用者提供api-url或輸出模式等global option
  When option放在subcommand之前或command參數之後
  Then 兩種位置產生相同結果；同一option重複出現時CLI以exit code 2結束，且不發出遠端request

- Given 使用者以預設或quiet模式執行open
  When OS接受以預設瀏覽器開啟Artifact URL
  Then CLI回報成功；若OS無法接受開啟要求，CLI回傳本機整合錯誤且不假裝頁面已開啟

- Given AI Agent以JSON模式執行open
  When target存在
  Then CLI回傳Artifact URL與`opened: false`，不啟動瀏覽器

- Given `PAGE_API_URL`、user config或localhost fallback提供API URL
  When 使用者執行`page config get api-url`或`page config list`
  Then CLI同時指出effective URL與來源；list另顯示user config是否有stored value

- Given API route、multipart欄位、status、response或error contract改變
  When 維護者執行contract與client檢查
  Then 過期的OpenAPI或generated client使檢查失敗，Web與CLI不能繼續依賴舊contract交付

- Given generated client已更新
  When Web與CLI執行既有Journeys
  Then Web仍透過ViewModel操作，CLI與Web對相同API結果採用一致的資料與錯誤語意

- Given 未來Site被設為shared
  When owner發布下一版、rollback或restore
  Then 分享狀態與固定URL保持不變，持有URL的人看到目前active內容，但不能操作Management API

- Given 任一private或shared Page
  When搜尋引擎嘗試索引Artifact
  Then服務提供統一no-index政策，Page不出現在公開列表或搜尋結果

## 開放問題

無。第一版功能與未來Auth／visibility邊界已確認；implementation細節由architecture階段決定。
