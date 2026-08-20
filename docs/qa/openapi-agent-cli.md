# QA Report: openapi-agent-cli

## Pre-Test Model

- Roles/Permissions:
  - 人類使用者：在本機或可信網路使用所有 CLI 管理命令；預設使用 human output。
  - AI Agent：使用相同管理能力，但依賴 `--json`、穩定 exit code，且 `open --json` 不會啟動瀏覽器。
  - API 維護者：執行 contract 與 generated client drift 檢查。
  - Web 使用者：既有 Management Journey 不應因 generated client 改變語意；本輪只驗證 API 與 CLI 的跨入口結果，未操作 Web UI。
  - Owner、非 owner、private、shared：第一版尚未實作，明確列為 Out of Scope，沒有標成 PASS。
- Entities + State Transitions:
  - Site：`不存在 → Active(v1) → Active(vN) → Expired → Active(restore)`，或 `Expired → Purged`；Active 與 Expired 都可 manual delete。
  - Deployment：deploy 建立下一版並切換 active；rollback 只切換 active pointer，不建立版本。
  - Optimistic update：讀到的 active 未改變時可發布；已改變且未使用 force 時拒絕；force 只略過 stale check。
  - Config：無 user value、已儲存 user value、unset；effective value 另按 flag、environment、user、default 解析。
  - CLI：parse、local preflight、remote request、完成；任何階段失敗或收到 signal 時都不會留下部分成功結果。
- Data Variants:
  - Artifact：HTML、ZIP、含根目錄 `index.html` 的 directory；另測 missing path、錯誤 extension、缺 root index、corrupt ZIP、dotfile、symlink、未知檔案類型與 traversal ZIP。
  - Target：UUID、正確 Artifact URL、malformed target、foreign-origin Artifact URL、missing、expired、deleted。
  - Options：預設值、Unicode name/label、days、forever、force、互斥選項、重複 global option、global option 前後位置。
  - Output：human、JSON、quiet；成功、usage error、local error、network error、server rejection、contract-invalid response、OS launcher rejection。
  - Lifecycle：finite、forever、active、expired、purged；單版與多版 history。
- External Dependencies:
  - Node.js v24.14.0、pnpm、private package tarball 與安裝後的 `node_modules/.bin/page`。
  - Dynamic-port Management、Artifact 與 retention control listeners。
  - 隔離的 HOME、XDG、TMP、CLI config、SQLite、artifact filesystem 與 `APP_DATA_DIR`。
  - OS browser launcher、OpenAPI generator、generated client 與 package acceptance harness。
- Invariants:
  - 未指定 target 時，每次都建立不同 UUID Site 與 Version 1，不在目前 project 寫 mapping。
  - 預設 `id = slug = name`，初版 label 是 `Initial deployment`，retention 是 14 天。
  - 更新保留 URL、name、retention 與 history；後續預設 label 是 `Deployment <version>`。
  - Rollback 不增加版本；失敗不改變原 active deployment。
  - Force 只略過 stale check，仍保留 artifact safety 與 lifecycle 檢查。
  - JSON stdout 是單一 JSON document；quiet 成功只輸出 URL，且只支援 deploy/open。
  - Config priority 是 flag > environment > user > `http://localhost:3000`。
  - Expired artifact 回空 body 404；到 `purgeAfter` 後不可 restore。
- Top Risks:
  - 上傳與 active 切換的原子性。
  - 並行更新的 CAS conflict 與 force 邊界。
  - ZIP/directory preflight、暫存與 signal cleanup。
  - AI Agent 的 stdout、stderr、JSON shape 與 exit code。
  - Retention 的等值時間邊界、restore、purge 與 slug reuse。
  - Target URL 與 API environment 對應錯誤，造成跨環境誤操作。
  - OpenAPI、generated client 與操作手冊 drift。
- Chosen Tours：Money、Guidebook、Round-Trip、Antisocial、Rained-Out。
- Coverage Gaps:
  - 文件沒有 artifact 大小、解壓大小、entry 數與 path 長度的數值上限，因此未猜測數字做 BVA。
  - 文件沒有 name/label 的空字串與長度限制。
  - 沒有 storage、metadata 或 active-pointer 寫入的黑箱 fault injection；本輪用 server rejection、延遲代理、傳輸中斷與 signal 驗證可觀察的原子性。
  - 隔離環境沒有 System Demo seed，無法驗證 immutable guard。
  - `docs/qa-knowledge.md` 不存在，沒有上次 Tours/BBT 組合可供殺蟲劑悖論比較。
- Anchoring 警示：human wording 可調整，不以逐字 snapshot 判定；JSON 只斷言文件承諾的 envelope、語意欄位、nullable/empty-object 規則。UUID、版本序列、label、retention 時間與 URL 穩定性都由規格或時間計算得出，不從實際 response 反推 expected value。

## BBT 設計產物

### 角色與輸出決策表

| Case | 角色／模式 | 操作 | 期望 |
|---|---|---|---|
| R1 | 人類／human | 所有支援命令 | 可讀摘要；錯誤走 stderr 與非零 exit |
| R2 | AI／JSON | 所有支援命令 | stdout 單一固定-shape JSON；錯誤可由 code 與 exit 分類 |
| R3 | AI／JSON | open | `opened: false`，不呼叫 OS launcher |
| R4 | 人類／quiet | deploy、open | stdout 只有 canonical Artifact URL |
| R5 | 任意／quiet | 其他命令 | exit 2，且不發遠端 mutation |
| R6 | 未來 owner／non-owner／shared／private | Auth 與 visibility | OOS，不標 PASS |

### Deploy／update 決策表

| Case | Target | Artifact／狀態 | Force | 期望 |
|---|---|---|---|---|
| D1 | 無 | 三種合法來源 | 否 | 新 UUID Site、v1、固定 URL |
| D2 | 無 | 同一來源重複 | 否 | 每次不同 Site 與 URL |
| D3 | 無 | 合法 name、label、retention | 否 | 建立結果反映選項 |
| D4 | 無或既有 | 本機可判定無效 | 任意 | exit 2、零 HTTP request、零 mutation |
| D5 | UUID 或正確 Artifact URL | Active，snapshot 未變 | 否 | 下一版 active、URL 不變 |
| D6 | UUID | Active，snapshot 已變 | 否 | exit 4 `STALE_DEPLOYMENT`、無半成品 |
| D7 | UUID | stale 後重試 | 是 | 建立下一版 |
| D8 | UUID | Expired | 是／否 | `SITE_EXPIRED`，force 仍受 lifecycle 限制 |
| D9 | missing／deleted | 合法 artifact | 任意 | exit 3、無 mutation |
| D10 | foreign-origin URL | local API 有同 slug Site | 任意 | exit 2；最多一次 read-only lookup；零 mutation |
| D11 | 任意 | signal／transport 中斷 | 任意 | 130／143 或 transport error；無 Site／Version 半成品 |

### Lifecycle 狀態轉移

合法轉換：

```text
不存在 → deploy → Active v1
Active vN → deploy → Active vN+1
Active vN → rollback(existing version) → Active existing version
Active finite → expiresAt 等值 sweep → Expired
Expired, purgeAfter - 1 ms → restore → Active（同 Site、history、artifact）
Expired, purgeAfter 等值 → sweep → Purged
Purged slug → create → 全新 Site v1
無 user config → set → stored → unset
```

拒絕的轉換：

```text
stale snapshot → 未加 force 覆蓋新版
Expired → deploy／force deploy／rollback／retention update
Active → restore
purgeAfter 等值 → restore
Deleted／Purged → show／restore／update
不存在或未來 version → rollback
```

### 等價分割

| 欄位 | 有效類 | 無效類 |
|---|---|---|
| Artifact | HTML、root-index ZIP、root-index directory | missing、unsupported、no root index、corrupt、dotfile、symlink、unknown type、traversal |
| Target | UUID、正確 Artifact URL | malformed、foreign origin、missing、expired、deleted |
| Retention | omitted、1–365 integer、forever | 0、366、decimal、string、days+forever |
| Version | 已存在 inactive/current version | 0、負數、小數、future/missing |
| Output | human、JSON、deploy/open quiet | JSON+quiet、其他命令 quiet |
| API URL | flag、environment、user、default；可連線 | malformed、refused connection、invalid response contract |

### 邊界值

| 參數 | 測試值 | 期望 |
|---|---:|---|
| retention days | 0 | exit 2 |
| retention days | 1 | 成功，`expiresAt - lastActivityAt = 1 day` |
| retention days | 2 | 同有效分區；由 1 與 365 加代表性自然值覆蓋 |
| retention days | 364 | 同有效分區；由 1 與 365 覆蓋兩端 |
| retention days | 365 | 成功 |
| retention days | 366 | exit 2 |
| rollback version | -1、0、1.5 | exit 2 |
| rollback version | existing 1 | 成功，不增加 history |
| rollback version | current max + 1 | exit 7 `DEPLOYMENT_VERSION_NOT_FOUND` |
| restore time | `purgeAfter - 1 ms` | 成功 |
| restore time | `purgeAfter` | exit 3 `SITE_NOT_FOUND` |
| signal | SIGINT／SIGTERM | 130／143 |

## 測試摘要

- 設計文件：`docs/design/openapi-agent-cli.md`
- 操作來源：`docs/operations/openapi-agent-cli.md`、`docs/operations/site-retention-lifecycle.md`、`docs/operations/retention-qa-harness.md`
- 初次測試：2026-08-19（Asia/Taipei）
- 修復後獨立回歸：2026-08-20（Asia/Taipei）
- 測試範圍：L1–L4；CLI、真實 HTTP listeners、SQLite、filesystem、OS launcher boundary、OpenAPI drift check
- 執行方式：Node v24.14.0；四個 private workspace package pack 成 tarball後安裝；全程呼叫安裝後的 `node_modules/.bin/page`
- 隔離：每個服務使用 dynamic ports 與臨時 HOME、XDG、TMP、config、data directory；未讀寫既有 live data
- CLI 證據量：至少 112 次有明確 exit-code capture 的 CLI 執行，另含直接 HTTP、artifact content、SQLite read-only 與 filesystem assertions
- 本次回歸證據量：21 次 targeted CLI exit-code capture，加上 fresh retention harness 的 HTTP、SQLite 與 filesystem assertions
- 選用 Tours：Money、Guidebook、Round-Trip、Antisocial、Rained-Out
- 交付檢查：build、`pack:check`、乾淨 `api:check`、隔離 drift mutation、project acceptance 全部執行；acceptance 本身通過
- 回歸範圍：依 RCRCRC 先驗證三個已修 P1，再確認 canonical URL、UUID、JSON open 與 retention lifecycle 等相鄰核心路徑
- 回歸結果：三個 P1 全部 RESOLVED；沒有發現新缺陷

## AC 驗收

| AC | 狀態 | 證據 |
|---|---|---|
| 無 target 的 HTML／ZIP／directory 建立 UUID Site v1 | PASS | 三種來源皆回 v1；UUID v4 格式正確；Artifact 實際回原內容 |
| 預設 UUID identity、initial label、14 天 retention | PASS | `id = slug = name`、`Initial deployment`、finite 14 均由 JSON 與 show 驗證 |
| 自訂 name、label、retention | PASS | Unicode name/label、30 days、forever 均保留 |
| Directory 打包且相對 assets 可讀 | PASS | 根 HTML 與 `assets/marker.txt` 均回 200 且 byte-equal；原 project 未新增 mapping |
| 本機無效 artifact 不建立或更新 | PASS | 八種無效類都 exit 2；request probe 是零 HTTP request；原 history/active 不變 |
| Server／傳輸／storage-like 失敗保持原子性 | WARN | Server lifecycle rejection、延遲代理、SIGINT/SIGTERM 與傳輸中斷未留下 Site／Version；沒有 storage/metadata/active-pointer 專用 fault hook |
| `--to` 更新建立下一版並保留 URL/history | PASS | UUID 與正確 Artifact URL 更新至 v2/v3；URL、name、retention、history 正確 |
| Stale update 拒絕且不覆蓋 | PASS | 10 client race：8 次 exit 4、2 次合法成功；history 無半版 |
| Force 可重試但不可略過安全／lifecycle | PASS | Force 建立下一版；Expired force 回 `SITE_EXPIRED`；unsafe artifact preflight 被拒絕 |
| History 與 rollback | PASS | 三版 history 次序正確；rollback v1 後 URL 不變、history 仍三筆 |
| list/show/history/retention/restore/delete/open | PASS | 修復後 macOS launcher 成功、立即失敗、300 ms 延遲失敗與 JSON mode 全部符合契約 |
| Config priority 與 user config | PASS | flag > env > user > default；set/get/list/unset 與 stored/effective/source 均正確 |
| Human output | PASS | Launcher 成功時顯示 URL；立即或 300 ms 後失敗時 exit 8、stdout 空白、stderr 含 `BROWSER_OPEN_FAILED` |
| JSON output／error／exit code | PASS | stdout 單一 JSON；details 永遠 object；usage/not-found/conflict/network/server error 分類正確 |
| Quiet deploy/open 只輸出 URL | PASS | Launcher 成功時只輸出 URL；立即或 300 ms 後失敗時 exit 8 且 stdout 空白 |
| 非 deploy/open command 使用 quiet | PASS | 八種 command 均 exit 2；mutation 前後狀態不變 |
| Global option 前後位置相同；重複 option 拒絕 | PASS | before/after list JSON byte-equal；重複 option exit 2；request probe 無 HTTP request |
| Human/quiet open 處理 OS accept/reject | PASS | macOS deterministic launcher：exit 0 成功；立即與 300 ms exit 1 都由 CLI 回 exit 8，沒有假成功 |
| JSON open 不啟動瀏覽器 | PASS | `opened: false`；即使 PATH 內 launcher 會失敗也未被呼叫 |
| Config get/list 顯示 effective 與 source | PASS | default、user、environment 三來源與 stored user value 均驗證 |
| Contract/client drift 使檢查失敗 | PASS | 乾淨 `api:check` 通過；隔離副本修改一個 OpenAPI byte 後 exit 1 並指出 `openapi/openapi.json is out of date` |
| Generated client 更新後 Web/CLI 語意一致 | WARN | Direct API create 與 CLI update/show/retention/restore 可互通；project acceptance 通過；未操作 Web UI Journey |
| 未來 shared Site 保持 URL／分享狀態 | OOS | Auth/visibility 尚未實作，依規格不標 PASS |
| Private/shared no-index | OOS | Private/shared 尚不存在；只確認現有 Artifact 有 `X-Robots-Tag: noindex`，且 robots.txt 設定為不收錄 |

## Journey 驗證

| Journey | 狀態 | 證據 |
|---|---|---|
| Fire-and-forget 建立新 Site | PASS | 三種來源、defaults、options、同來源重複與無 project mapping 全部通過 |
| 更新既有 URL | PASS | UUID／canonical URL、CAS、force 通過；foreign-origin show/deploy/rollback/delete 均 exit 2 且零 mutation |
| 查看 history 並 rollback | PASS | version、label、active state 與 artifact content 均符合；rollback 不建新版本 |
| AI Agent 串接部署結果 | PASS | 成功／失敗 stdout 都是單一 JSON；無部分成功 URL；exit code 可分類 |
| API contract 變更 | PASS | clean check 與人工 drift detection 均如預期；API 與 CLI 跨入口可互通 |
| Retention 完整時間 Journey | PASS | `expiresAt` 等值 expire；`purgeAfter - 1 ms` restore；等值拒絕；rows/files purge；slug reuse 建全新 v1 |
| Retention QA Guidebook | PASS | Fresh harness 依更新手冊傳 `expectedActiveDeploymentId`，v2 回 201，完整 expire/restore/purge/reuse 通過 |
| Signal 與中斷 | PASS | SIGINT 130、SIGTERM 143；新建與更新均無 mutation；CLI temp 無殘留 |

## 發現的問題

本次回歸沒有發現新缺陷。2026-08-19 發現的三個 P1 已於 2026-08-20 由獨立黑箱回歸確認解決。

### RESOLVED：P1 Major：OS launcher 拒絕時，`page open` 仍回成功

- 原問題：macOS launcher 已被呼叫且 exit 1，但 human 與 quiet mode 都 exit 0 並輸出成功結果，違反 Claims、Users、Purpose oracles。
- 回歸方法：使用安裝後的 `node_modules/.bin/page`，以 deterministic macOS `open` launcher 分別模擬立即 exit 1、執行 300 ms 後 exit 1，以及正常 exit 0。
- 回歸結果：

  ```text
  human + launcher exit 1：CLI exit 8，stdout empty，stderr 含 BROWSER_OPEN_FAILED
  quiet + launcher exit 1：CLI exit 8，stdout empty，stderr 含 BROWSER_OPEN_FAILED
  human/quiet + launcher 300 ms 後 exit 1：同上，CLI 等到 launcher 結果
  human/quiet + launcher exit 0：CLI exit 0，輸出 canonical Artifact URL
  JSON + failure launcher：CLI exit 0，opened=false，launcher 未被呼叫
  ```

- Platform oracle：本輪執行環境是 macOS，符合操作手冊「等待 launcher 回報結果」的承諾。Linux／FreeBSD 的 `xdg-open` 在 250 ms handoff 後才失敗屬文件明列的 platform limitation，不用 macOS 結果外推。

### RESOLVED：P1 Major：Foreign-origin Artifact URL 可操作目前 API 的同 slug Site

- 原問題：把 foreign-origin URL 交給 local API 時，CLI 忽略 origin，能更新同 slug 的本機 Site，違反 Claims、Users、Purpose、Product oracles。
- 回歸方法：建立本機 Site 後，對 `https://example.com/s/<same-slug>/` 分別執行 show、deploy、rollback、delete；HTTP proxy 記錄 request method，並在每一步後檢查 history、active version 與 artifact content。
- 回歸結果：四個 foreign-origin command 都 exit 2，JSON error code 是 `INVALID_SITE_TARGET`。每個 command 最多一次 GET read-only lookup，沒有 POST、PATCH 或 DELETE；Site history、active version 與內容不變。
- 相鄰 core guard：UUID 與目前 API 回傳的 canonical URL 都能 show；canonical URL deploy 成功；UUID rollback 成功；canonical URL delete 成功。

### RESOLVED：P1 Major：Retention QA Harness 操作手冊的 v2 publish request 已過期

- 原問題：手冊的 Journey A v2 multipart request 缺少目前 deployment precondition，回 400 `INVALID_INPUT`，Guidebook journey 無法繼續，違反 Claims、History、Purpose oracles。
- 回歸方法：從 fresh `pnpm qa:retention` 啟動，原樣使用更新手冊的 `expectedActiveDeploymentId` multipart field，不以 CLI 或其他替代流程繞過。
- 回歸結果：v2 publish 回 201；Version 2 active、Version 1 inactive。後續完整驗證：

  ```text
  expiresAt 等值 sweep → Expired
  Expired HTML／asset → empty 404，DB rows 與 files 仍存在
  purgeAfter - 1 ms restore → 同 Site、active deployment、history、artifact
  purgeAfter 等值 restore → 404 SITE_NOT_FOUND
  等值 sweep → metadata、retention、deployments、artifact files 全部移除
  相同 slug recreate → 不同 Site／deployment ID、全新 Version 1 與 v2 fixture content
  shutdown → 三個 listeners 與 harness run directory 全部清理
  ```

## 未測試項目

- AuthN、owner/non-owner、private/shared、visibility：第一版 Out of Scope。剩餘風險是未來接 Auth 後的 object/function-level authorization 尚未驗證。
- Web UI/MVVM Journey：本輪是 CLI 黑箱 QA；只驗證 direct API 與 CLI 可互通，並執行 project acceptance。剩餘風險是瀏覽器 UI adapter 行為。
- Artifact 數值上限：文件沒有大小、解壓大小、entry 數與 path 長度數字，只驗證代表性 unsafe/invalid 類別。剩餘風險是實際 min/max 邊界 off-by-one。
- Name/label 空字串與最大長度：文件沒有 contract。剩餘風險是 CLI 與 API 對空值或極長文字處理不一致。
- Storage、metadata、active-pointer 各自 fault injection：沒有公開黑箱入口。本輪已涵蓋 lifecycle rejection、contract-invalid response、network refusal、signal 與延遲中斷；剩餘風險是特定 server 寫入階段失敗的 rollback。
- System Demo immutable：隔離 production data 沒有 seed；未用 live data 補測。剩餘風險是 retention/restore/delete guard。
- Linux／FreeBSD `xdg-open` 在 250 ms handoff 後才失敗：本輪平台是 macOS，無法測這項操作手冊明列的限制。CLI contract 不承諾 handoff 後的瀏覽器載入結果，因此不列為缺陷。

## 自我檢查

- Pre-test model 的高風險項目都有執行；缺少公開 fault hook 的 server 內部失敗已列未測試項目。
- 決策表的 current-version、stale、force、expired、invalid、output 與 config rows 都已執行。
- 每個 CLI write 都有 negative case；deploy 另有中斷、重複與並行 case。
- Auth resource cross-role 沒有假測，因功能明確 OOS。
- SFDPOT：Structure、Function、Data、Platform、Operations、Time 六維皆有覆蓋；Web UI platform 是明確 gap。
- PASS expected values來自 PM、runbook或手算時間差，沒有把收到的 response 當 expected。
- 專案仍沒有 `docs/qa-knowledge.md`；修復回歸依 RCRCRC 聚焦 Recent/Core/Risky，並把 launcher failure 分成 immediate／300 ms、把 foreign target 展開為 show／deploy／rollback／delete，避免只重跑單一舊案例。

## 整體測試信心：高

三個 P1 都在 pack/install 後的真實 CLI、dynamic-port production server 或 fresh retention harness 上獨立重現其修復行為，且相鄰 canonical URL、UUID、JSON open、history、active content 與 cleanup guard 沒有回歸。初次 QA 已涵蓋核心發布、版本、CAS、rollback、retention、JSON、config、signal、package 與 OpenAPI drift。本輪沒有新缺陷；剩餘風險集中在文件未定義的數值邊界、沒有公開 fault hook 的 server 寫入階段、Web UI，以及未來 Auth/visibility，均已保留在未測試項目。
