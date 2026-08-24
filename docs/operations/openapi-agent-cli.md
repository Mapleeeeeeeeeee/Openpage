# `page` CLI 操作手冊

## CLI 可直接發布 HTML、ZIP 或建置目錄

本專案目前把 CLI 保留為 private workspace package，尚未發布到 npm。先在 repository 根目錄建置，再用 Node 執行相同的 compiled binary：

```bash
pnpm install --frozen-lockfile
pnpm build
node apps/cli/dist/main.js --help
```

以下範例以 `page` 代表 `node apps/cli/dist/main.js`。若內部套件系統安裝了 `@static-html-publishing/cli`，package 的 executable 名稱也是 `page`。

CLI 需要 Node.js 24.x 或 26.x。Management API 必須已啟動；本機預設位置是 `http://localhost:3000`。

## 設定一次 API 位置

```bash
page config set api-url http://localhost:3000
page config get api-url
page config list
page config unset api-url
```

實際使用的 API URL 依序取自：

1. 當次命令的 `--api-url`。
2. `PAGE_API_URL` 環境變數。
3. 使用者層級 config。
4. `http://localhost:3000`。

Config 不會寫入專案目錄，也不保存 token。未來加入登入時，credential 會由另一個安全儲存邊界處理。

## 不指定目標就建立新的固定網址

三種來源都可直接部署：

```bash
page deploy index.html
page deploy site.zip
page deploy ./dist
```

Directory 與 ZIP 的根目錄都必須包含 `index.html`。Directory 會由 CLI 打包；原始目錄不會被修改。每次未帶 `--to` 的 deploy 都建立不同的 UUID Site 和 Version 1。

建立時可指定名稱、版本說明與 retention：

```bash
page deploy ./dist --name "Security Report" --label "Initial report" --days 30
page deploy ./dist --forever
```

未指定名稱時，Server 產生的 UUID 同時作為 Site ID、slug 與名稱。未指定 retention 時使用 Server 預設；未調整環境設定時永久保留。

成功後會顯示固定 Artifact URL：

```text
Deployed version 1
Site: 550e8400-e29b-41d4-a716-446655440000
Retention: forever
URL: http://127.0.0.1:3001/s/550e8400-e29b-41d4-a716-446655440000/
```

## 指定 `--to` 才更新原網址

```bash
page deploy ./dist --to 550e8400-e29b-41d4-a716-446655440000 --label "Fix mobile layout"
page deploy ./dist --to http://127.0.0.1:3001/s/report/
```

`--to` 可使用 Site UUID 或完整 Artifact URL。更新會建立下一版，固定網址不變。名稱與 retention 不會被 deploy 改掉。

完整 Artifact URL 必須是目前 API 回傳的 canonical URL。若 URL 來自另一個環境或已失效的 Tunnel，即使兩邊有相同 slug，CLI 也會回 `INVALID_SITE_TARGET`，不執行更新。這時改用 Site UUID，或先執行目前環境的 `page list`／`page show`取得目前網址。

CLI 先讀取目前 active deployment，再提交更新。如果另一個合法 client 已先更新，命令會回 `STALE_DEPLOYMENT`，不會改變目前版本或留下半成品。確認要忽略 stale check 時才使用：

```bash
page deploy ./dist --to <url-or-uuid> --force
```

`--force` 不會略過檔案安全檢查、Site lifecycle 或未來的權限檢查。

## 查看與切換版本

```bash
page list
page show <url-or-uuid>
page history <url-or-uuid>
page rollback <url-or-uuid> 2
page open <url-or-uuid>
```

Rollback 只切換 active deployment，不建立新版本，Artifact URL 也不變。

## 調整 retention、恢復或刪除

```bash
page retention <url-or-uuid> --days 30
page retention <url-or-uuid> --forever
page restore <url-or-uuid>
page delete <url-or-uuid> --yes
```

Expired Site 在三天 grace period 內可 restore。到達永久刪除時間後，restore 會回 `SITE_NOT_FOUND`。Delete 必須明確帶 `--yes`；完成後 metadata、版本與檔案都會移除。

## AI 使用 JSON，簡單 shell chaining 使用 quiet

預設輸出供人閱讀。AI 或 script 使用 `--json`：

```bash
page deploy ./dist --json
page list --json
page show <url-or-uuid> --json
```

成功時 stdout 只有一個 JSON document：

```json
{ "ok": true, "data": { "site": {}, "deployment": {} } }
```

失敗時也是一個 JSON document，並使用非零 exit code：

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

`deploy` 與 `open` 另支援 `--quiet`，成功時只輸出 Artifact URL：

```bash
artifact_url="$(page deploy ./dist --quiet)"
```

`open --json` 只回傳網址，不啟動瀏覽器；`open` 與 `open --quiet` 會要求作業系統開啟 API 回傳的 canonical URL。CLI會依實際啟動程式判斷如何等待：`open`、PowerShell與`pwsh`會等啟動程式結束，`xdg-open`則觀察250 ms，若仍在執行就視為已把請求交給瀏覽器。無法辨認的啟動程式也使用後一種方式，避免CLI等到瀏覽器關閉。CLI無法回報觀察時間結束後才發生的啟動錯誤。

## Exit code 可區分失敗類型

| Exit code | 類型                                                      |
| --------: | --------------------------------------------------------- |
|       `0` | 成功                                                      |
|       `1` | 非預期錯誤或命令被中斷；SIGINT/SIGTERM 分別回 `130`/`143` |
|       `2` | 命令用法、本機 artifact 或 config 錯誤                    |
|       `3` | Site 不存在                                               |
|       `4` | Stale deployment conflict                                 |
|       `5` | 保留給後續的驗證或授權失敗                                |
|       `6` | Management API 無法連線或逾時                             |
|       `7` | Server 拒絕操作或 response 不符合 contract                |
|       `8` | 作業系統無法開啟瀏覽器                                    |

Human mode 的診斷寫入 stderr；JSON mode 的錯誤文件寫入 stdout。失敗時不會輸出部分成功的 URL 或版本。

## 常見錯誤先從輸入與 API URL 檢查

### `ROOT_INDEX_REQUIRED`

確認 directory 或 ZIP 的根目錄是：

```text
dist/
├── index.html
└── assets/
```

不要再包一層 `dist/site/index.html`。

### `INVALID_ARTIFACT`

移除 traversal path、symlink、dotfile、未知副檔名或超出服務上限的內容。CLI preflight 只負責提早回報；Server 仍會重新執行完整驗證。

### `NETWORK_ERROR` 或 `REQUEST_TIMEOUT`

```bash
page config get api-url
curl -fsS "$(page config get api-url --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.value + "/health"')"
```

若只想暫時改用另一個 listener，直接傳 `--api-url`，不必更改 user config。

### `STALE_DEPLOYMENT`

先執行 `page history <target>` 檢查最新版本。只有確定要讓本次內容成為 active 時，才重跑並加上 `--force`。

### 中斷或失敗後的清理

CLI 會關閉上傳 stream、file descriptor 與 directory ZIP 暫存目錄。Server mutation 失敗會保留原 active deployment。若程序被 `SIGKILL`，作業系統暫存區可能留下以 `openpage-artifact-` 或 `openpage-file-` 開頭的目錄；先確認沒有 `page` 程序仍在使用，再按完整路徑逐一移除。

## 未登入前只能在本機或可信網路使用

目前 Management API 沒有 AuthN、owner check 或 visibility。任何能連到 Management API 的人都能列出、更新、rollback、restore 及刪除所有 Site。不要把 Management listener 暴露到不可信網路。

Artifact response 已統一使用 `X-Robots-Tag` 並提供禁止索引的 `robots.txt`。這不是存取控制；知道 Artifact URL 的人仍可讀取內容。Private/shared 會在登入與授權功能中實作，本功能沒有加入假的 visibility 選項。

## 交付前檢查 OpenAPI、套件與真實 CLI Journey

```bash
pnpm api:generate
pnpm api:check
pnpm pack:check
pnpm build
pnpm typecheck
pnpm test
pnpm coverage
pnpm acceptance
pnpm demo:check
```

`api:check` 會從真實 route registrar 重新產生 OpenAPI 與 generated client，再逐 byte 比對 committed files。`pack:check` 會建立 tarball，確認檔案 allowlist、`page` bin mapping、執行權限與 shebang。`pnpm acceptance` 將 tarball 及其 workspace dependencies 安裝到暫存目錄，實際呼叫 `node_modules/.bin/page`；服務使用動態 port 與暫存 HOME、config、data，不會讀寫現有服務資料。
