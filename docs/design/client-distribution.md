# Openpage Client Distribution

## 背景與問題

Openpage 已有可用的 `page` CLI，但外部使用者目前必須取得 monorepo、安裝 pnpm、建置多個 private workspace package，再自行設定 API URL。公開 repository 也沒有 CI、GitHub Release 或可驗證的安裝資產。這讓「Server 由管理者部署、使用者只安裝 client」的模式無法交付。

本功能要讓 macOS 與 Linux 使用者只準備 Node.js 24，就能從 GitHub Release 安裝、升級或移除 `page`。同一個安裝器也可選擇安裝供 Codex 或 Claude Code 使用的 Openpage Skills，但純 CLI 安裝不會被迫修改 Agent 設定。

## 使用者角色

- Client 使用者：連線到別人已部署的 Openpage Server，透過 `page` 發布與管理頁面。
- AI Agent 使用者：希望 Codex 或 Claude Code依穩定的 `page --json` contract 操作 Openpage。
- Release 維護者：透過 pull request 與版本 tag 自動驗證、打包並發布可重現的資產。

## 需求情境

- Client 使用者：When 我只有 Server URL 而不想 clone 專案，I want to 用一支腳本安裝 CLI，so I can 立即設定並使用 Openpage。
- AI Agent 使用者：When 我想讓 Agent 操作 Openpage，I want to 在安裝時選擇 Agent 平台，so I can 安裝正確的 Skills 而不複製指令。
- Release 維護者：When 我推送版本 tag，I want to 由 CI 驗證並建立 Release，so I can 避免手動打包錯誤或發布未通過測試的程式。

## 設計意圖

- Release bundle 自含所有 production JavaScript dependencies；使用者只需要 Node.js 24，不需要 git、npm 或 pnpm。
- 同一份 JavaScript bundle支援 macOS/Linux 的 x64 與 arm64，不為相同內容製造四份平台資產。
- Installer 同時支援互動與非互動模式。有人操作且可存取終端機時可詢問；CI、Agent 或 flags 明確時不等待輸入。
- 非互動安全預設為只安裝 CLI、不改 API URL、不安裝 Skills。
- API URL 只能透過既有 `page config set api-url` 寫入既有 user config；Installer 不另建第二份設定，也不保存 token。
- Skills 是獨立的 versioned Release asset。純 client 安裝不下載或修改 Agent 設定。
- CI 驗證 pull request 與 main；只有符合版本規則的 `vX.Y.Z` tag 可發布 GitHub Release。
- 安裝、升級與解除安裝只能刪除有 Openpage ownership marker 且 identity 相符的路徑，不覆寫使用者既有的同名檔案或 Skill。

## User Journey

### Journey 1：Client 使用者互動安裝

前置條件：macOS 或 Linux、Node.js 24、可連線 GitHub Releases。

1. 使用者執行 installer，installer 顯示版本與預定安裝路徑。
2. 使用者可接受預設路徑或輸入自訂 prefix。
3. 使用者可輸入 Management API URL；留空時保留既有設定。
4. 使用者選擇不安裝 Skills、安裝 Codex Skills、Claude Code Skills或兩者。
5. Installer 顯示摘要並確認。
6. Installer 下載 versioned assets、驗證 SHA-256、完成 atomic switch。
7. Installer 執行 `page --version`；若有 API URL，再執行 `page config set api-url` 並驗證結果。
8. Installer 顯示 PATH 提示與下一個可執行命令。

### Journey 2：CI 或 Agent 非互動安裝

前置條件：沒有互動終端機，或使用者傳入 `--non-interactive`。

1. 呼叫者以 flags 指定 version、prefix、API URL與Skills target。
2. Installer 不詢問、不讀 stdin，依 flags 執行。
3. 未提供的 API URL與Skills採安全預設，不改現有狀態。
4. 成功回傳 0；失敗回傳非 0，且先前可用版本仍可執行。

### Journey 3：升級與 rollback-safe 安裝

前置條件：已由 Openpage Installer 安裝舊版本。

1. 使用者安裝新版本。
2. Installer 先在暫存路徑驗證完整 bundle與 `page --version`。
3. 驗證完成後才切換目前版本。
4. 下載、checksum、解壓或 smoke test失敗時，舊版本與 config不變。

### Journey 4：安裝 Agent Skills

前置條件：`page` 已成功安裝。

1. 使用者選擇 Codex、Claude Code或兩者。
2. Installer 驗證 Skills asset checksum與固定 manifest。
3. Installer 將 `openpage-publish`、`openpage-admin` 安裝至各平台正式 personal skills目錄。
4. Skill 指示 Agent 只使用 `page --json`，不啟動 Server、不直接存取 SQLite或 HTTP、不讀寫 token。
5. 遇到既有非 Openpage-owned 同名 Skill 時停止並保留原檔。

### Journey 5：維護者發布版本

前置條件：所有 canonical package version一致，tag為相同的 `vX.Y.Z`。

1. Pull request與main push執行 frozen install、build、typecheck、tests、coverage、API drift、pack、acceptance與文件檢查。
2. 維護者推送版本 tag。
3. Release workflow重新執行發布 gates並建立 self-contained CLI bundle與Skills bundle。
4. Workflow驗證 asset allowlist、symlink安全、解壓後執行、Installer互動/非互動 smoke與checksum failure。
5. 所有 gates成功後建立 GitHub Release並附上固定命名的 bundles、installer及checksums。
6. 任一 gate失敗時不建立或更新 Release。

## 替代流程

- 使用者可暫時以 `--api-url` 或 `PAGE_API_URL` 覆蓋 stored config，不必重新安裝。
- 使用者可只下載 installer後檢閱再執行，不必使用 `curl | sh`。
- Installer可安裝特定版本；省略版本時才使用 latest stable release。
- Uninstall預設保留 user config；只有明確選項才刪除 Openpage config。

## 錯誤情境

### 系統錯誤

- GitHub不可達、asset缺失、checksum不符、archive損壞或空間不足：安裝失敗且舊版本不變。
- Release bundle缺檔、含額外檔案、危險symlink或版本不符：CI與Installer都拒絕。
- Node不是24.x：Installer在下載前拒絕並提供修正方式。

### 使用者誤操作

- API URL格式錯誤：由 `page config set`拒絕，Installer不寫入無效值。
- 非互動模式缺少必要參數或參數衝突：顯示usage並回傳非0。
- 安裝目的地已有非Openpage-owned `page`或Skill：停止且不覆寫。

### 惡意行為

- Archive path traversal、absolute path、escaping symlink或非allowlist檔案一律拒絕。
- Checksum未驗證前不執行bundle內容。
- GitHub Actions只有tag release job取得 `contents: write`；一般CI採唯讀最小權限。

## Out of Scope

- Installer不安裝Node.js、不使用sudo、不修改shell rc檔。
- Installer不部署或啟動Openpage Server。
- 不發布至npm registry，也不要求private workspace packages獨立公開。
- Skills不代替使用者確認destructive delete或stale `--force`。
- 本功能不建立第一個Git tag；公開授權條款由repository owner另行決定。

## 整合點

- GitHub Actions與GitHub Releases。
- root與CLI/runtime workspace package version。
- 現有CLI pack、acceptance與`page config`contract。
- Codex `${CODEX_HOME:-~/.codex}/skills`與Claude Code `~/.claude/skills` personal directories。

## Acceptance Criteria

- Given 一台只有Node.js 24的macOS或Linux機器
  When 使用者執行non-interactive installer
  Then 不使用git/npm/pnpm/sudo即可執行正確版本的`page --version`。

- Given installer可存取終端機且未指定non-interactive flags
  When 使用者選擇API URL與Skills targets
  Then installer顯示摘要、取得確認後才寫入，並只修改所選範圍。

- Given installer在CI或pipe環境執行
  When 未提供API URL或Skills flags
  Then installer不等待輸入、不改config、不安裝Skills。

- Given 已有可用舊版本
  When 新版本下載、checksum、archive或smoke任一步驟失敗
  Then舊版`page`與既有config仍可使用。

- Given bundle或Skills archive包含非allowlist路徑、escaping symlink或checksum不符
  When packaging gate或installer驗證資產
  Then資產被拒絕且不執行其中內容。

- Given 使用者選擇Codex或Claude Code Skills
  When安裝完成
  Then兩個Openpage Skills出現在該平台正式personal目錄，且只使用`page --json`與既有config contract。

- Given 同名binary或Skill不是Openpage Installer所擁有
  When installer嘗試安裝或解除安裝
  Then原檔保留且操作以清楚錯誤結束。

- Given pull request或main push
  When GitHub Actions執行
  Then完整品質gates與release bundle smoke通過後workflow才成功，且token保持唯讀。

- Given tag為`vX.Y.Z`且與所有canonical package version一致
  When Release workflow執行
  Then建立包含固定命名CLI bundle、Skills bundle、installer與checksums的GitHub Release。

- Given tag或package versions不一致或任一發布gate失敗
  When 維護者觸發tag發布
  Then不建立或更新GitHub Release。

## 開放問題

- Repository尚未選定公開授權條款。這不阻擋CI與workflow實作，但第一個公開Release前必須由owner決定。
