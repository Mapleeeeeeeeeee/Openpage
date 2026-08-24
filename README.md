# Openpage

公司內網使用的 HTML 發布服務。上傳單一 HTML 或完整網站 ZIP 後，服務會提供固定網址；更新與 rollback 都不會改變分享連結。

MVP 不需要 Git，也沒有登入或權限區分。所有能存取管理介面的人都能建立、更新、rollback 及刪除內容。

## 只安裝 `page` client

Server 由管理者另外部署。Client 使用者只需要 Node.js 24.x 或 26.x，不需要 clone repository，也不需要安裝 git、npm、pnpm 或使用 `sudo`。

建議先下載 installer 與 checksums，核對 installer 後再執行：

```bash
curl -fLO https://github.com/Mapleeeeeeeeeee/Openpage/releases/latest/download/install-page.sh
curl -fLO https://github.com/Mapleeeeeeeeeee/Openpage/releases/latest/download/checksums.txt
expected=$(awk '$2 == "install-page.sh" {print $1}' checksums.txt)
actual=$(node -e 'const fs=require("fs"),c=require("crypto"); process.stdout.write(c.createHash("sha256").update(fs.readFileSync("install-page.sh")).digest("hex"))')
test "$actual" = "$expected"
sh install-page.sh
```

直接在終端機執行時，installer 會詢問安裝位置、Management API URL，以及是否安裝 Codex／Claude Code Skills。從 pipe、CI 或 Agent 執行時不會等待輸入；請用 flags 明確設定：

```bash
sh install-page.sh \
  --non-interactive \
  --api-url https://openpage.example.com \
  --skills codex
```

未提供 `--api-url` 或 `--skills` 時，installer 不改 API 設定，也不安裝 Skills。安裝器會驗證下載 bundle 的 SHA-256；checksum 只能確認下載內容與同一個 GitHub Release 相符，不是程式碼簽章。

完整的安裝、升級、PATH 與移除方式請見 [Client 安裝手冊](docs/operations/client-installation.md)。Client installer 不會部署 Server；Server 請使用 repository 內的 Docker Compose 設定。

## 用 Docker Compose 部署 Server

Server 主機只需要 Docker Engine 與 Docker Compose plugin，不需要另外安裝 Node.js 或 pnpm：

```bash
cp .env.docker.example .env.docker
# 編輯 .env.docker，設定兩個不同的 Management 與 Artifact hostnames
docker compose --env-file .env.docker up --build --detach --wait
```

Management API 沒有內建登入機制。Management 與 Artifact 必須使用不同 hostname，並透過 private network、VPN、IP allowlist 或 reverse proxy authentication 保護 Management。完整的 reverse proxy、持久化、備份與升級步驟請見 [Server Docker 部署手冊](docs/operations/server-docker-deployment.md)。

## License

Openpage 使用 [Apache License 2.0](LICENSE)。CLI、Agent Skills、GitHub Release 與 Server image 都包含同一份授權條款。

## 本機啟動

需求：Node.js 24.x 或 26.x、pnpm 11。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

開啟 [http://localhost:3000](http://localhost:3000)。發布內容由 `http://127.0.0.1:3001` 提供，與管理介面使用不同 origin。

## 不使用 Docker 的 Production 模式

```bash
cp .env.example .env
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

資料預設保存在 `./data`。停止並重新啟動服務不會移除內容或版本紀錄。

## 上傳內容

- 單一 HTML：副檔名必須是 `.html`，系統會將它發布為 `index.html`。
- 完整網站 ZIP：ZIP 根目錄必須包含 `index.html`；相對路徑的圖片、CSS、JavaScript 及其他允許檔案會保留。
- ZIP 不接受路徑跳脫、絕對路徑、symlink、未知副檔名或超過安全上限的內容。

預設上限可在 `.env` 調整：上傳 25 MiB、解壓總量 100 MiB、單檔 25 MiB、1,000 個項目、路徑 240 bytes、目錄深度 20 層。

## 一個 Demo 網站涵蓋三種發布方式

`examples/demos/demo-site.zip` 是可直接發布的 Demo。開啟 `/s/demo/` 後，可從同一個首頁進入以下範例：

- 純 HTML：CSS 與 JavaScript 全部 inline。
- HTML + 圖片：以相對路徑載入 PNG、CSS 與 JavaScript，並呼叫支援 CORS 的 No-as-a-Service API。
- 多頁網站：巢狀頁面共用 CSS 與 JavaScript，並以相對路徑讀取同一個 artifact 裡的 JSON。

修改 `examples/demos/demo-site/` 後，重建並檢查 committed ZIP：

```bash
pnpm demo:build
pnpm demo:check
```

builder 會固定檔案順序、ZIP 時間與權限資料，相同來源會產生相同 bytes。ZIP 根目錄直接包含 `index.html`。使用 seed 指令建立或更新固定 slug `demo`：

```bash
pnpm demo:seed
```

`pnpm demo:seed` 只維護 Demo。Demo 不存在時建立；ZIP 內容未變時不新增版本；內容改變時發布新版，網址維持 `/s/demo/`。若 slug `demo` 已被一般內容使用，指令會停止，不會接管該 site。

照片頁呼叫的第三方 API 需要網路與 CORS 支援。API 無法連線時，頁面會顯示可重試錯誤；ZIP 內的 HTML、PNG、CSS 與 JavaScript 仍可載入。

## 常用指令

```bash
pnpm demo:seed   # 建立或更新 system Demo
pnpm seed        # 建立 welcome（若不存在）並建立或更新 system Demo
pnpm test        # 執行全部測試
pnpm coverage    # 執行各 workspace coverage gates
pnpm acceptance  # 安裝 CLI 到暫存目錄並驗證 API 與 page Journey
pnpm api:check   # 確認 OpenAPI 與 generated client 沒有 drift
pnpm pack:check  # 確認 CLI package 包含 page binary 與 runtime
pnpm perf:quick  # 執行日常效能與資源量測
pnpm perf:full:verify  # 執行release等級完整效能與hard gates
pnpm clean:data -- --yes  # 刪除本機服務資料
```

`clean:data` 會刪除目前 `APP_DATA_DIR` 內的資料庫、artifact、暫存與垃圾目錄。未傳入 `--yes` 時只會顯示提示，不會刪除資料。

CLI 可直接發布 HTML、ZIP 或含根目錄 `index.html` 的 directory：

```bash
pnpm build
node apps/cli/dist/main.js deploy ./dist --json
```

完整 CLI 命令、JSON contract 與設定方式請見 [`page` CLI 操作手冊](docs/operations/openapi-agent-cli.md)。API 與環境設定請見[服務操作手冊](docs/operations/static-html-publishing.md)，Structured logs、Audit、metrics與效能量測請見[可觀測性與效能操作手冊](docs/operations/observability-performance-baseline.md)。
