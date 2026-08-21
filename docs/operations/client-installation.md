# 安裝 Openpage Client

## Client installer 只安裝 CLI 與選用的 Skills

`install-page.sh` 安裝 `page` CLI，並可選擇安裝 Codex 或 Claude Code Skills。它不安裝 Node.js、不啟動 Server、不建立資料庫，也不修改 shell rc 檔。使用前需要：

- macOS 或 Linux
- Node.js 24.x
- `curl`、`tar` 與一般系統工具
- 已部署 Server 的 Management API URL

Release bundle 已包含 production JavaScript dependencies。安裝時不需要 git、npm、pnpm 或 `sudo`。

## 先下載並核對 installer 再執行

下載 latest stable Release 的 installer 與 checksums：

```bash
curl -fLO https://github.com/Mapleeeeeeeeeee/Openpage/releases/latest/download/install-page.sh
curl -fLO https://github.com/Mapleeeeeeeeeee/Openpage/releases/latest/download/checksums.txt
```

使用 Node.js 核對：

```bash
expected=$(awk '$2 == "install-page.sh" {print $1}' checksums.txt)
actual=$(node -e 'const fs=require("fs"),c=require("crypto"); process.stdout.write(c.createHash("sha256").update(fs.readFileSync("install-page.sh")).digest("hex"))')
test "$actual" = "$expected"
```

確認成功後執行：

```bash
sh install-page.sh
```

這項核對可偵測 installer 在下載後是否與同一份 Release 的 `checksums.txt` 相符。若 GitHub repository 或 Release 發布權限遭接管，checksum 不提供額外的簽章保護。

## 有終端機時預設使用互動安裝

當 stdin 與 stdout 都連到終端機，且沒有指定互動模式時，installer 會依序詢問：

1. 安裝版本，預設為 latest stable Release。
2. 安裝 prefix，預設為 `$HOME/.local`。
3. Management API URL；留空會保留既有設定。
4. Skills target：none、Codex、Claude Code 或兩者。
5. 顯示變更摘要並等待確認。

需要保留互動問題但略過最後確認時，加上 `--yes`。需要完整自動化時，使用 `--non-interactive`。

## 非互動安裝不會猜測設定

CI、Agent、pipe 或沒有 TTY 的環境應明確傳入 `--non-interactive`：

```bash
sh install-page.sh \
  --version latest \
  --prefix "$HOME/.local" \
  --api-url https://openpage.example.com \
  --skills all \
  --non-interactive
```

`--version` 接受 `latest`、`X.Y.Z` 或 `vX.Y.Z`。`--skills` 接受 `none`、`codex`、`claude` 或 `all`。未提供 `--api-url` 時不改現有 API URL；未提供 `--skills` 時不安裝 Skills。

API URL 只會透過以下既有 CLI contract 寫入 user config，installer 不保存 token：

```bash
page config set api-url https://openpage.example.com
page config get api-url --json
```

CLI 的 URL precedence 是 command `--api-url`、`PAGE_API_URL`、user config，最後才是 `http://localhost:3000`。完整命令請見 [`page` CLI 操作手冊](openapi-agent-cli.md)。

## 預設安裝位置不需要系統權限

預設 prefix 是 `$HOME/.local`：

```text
$HOME/.local/bin/page
$HOME/.local/share/openpage/current
$HOME/.local/share/openpage/versions/<version>
```

若 `$HOME/.local/bin` 不在 `PATH`，installer 會顯示需要加入的路徑，但不會修改 shell 設定。可在目前 shell 暫時加入：

```bash
export PATH="$HOME/.local/bin:$PATH"
```

自訂 prefix 必須是 absolute path：

```bash
sh install-page.sh --prefix /opt/openpage-client --non-interactive
```

這個目錄必須可由目前使用者寫入。Installer 不會要求或執行 `sudo`。

## Skills 只呼叫已安裝的 `page --json`

選擇 Skills 後會安裝 `openpage-publish` 與 `openpage-admin`：

- Codex：`${CODEX_HOME:-$HOME/.codex}/skills`
- Claude Code：`$HOME/.claude/skills`

Skills 只使用 `page --json` 與既有 config。它們不會啟動 Server、直接呼叫 Management HTTP、存取 SQLite 或保存 token。若同名 Skill 不是 Openpage installer 所管理，安裝會停止且不覆寫原檔。

## 重跑 installer 即可升級或固定版本

安裝 latest stable Release：

```bash
sh install-page.sh --version latest --non-interactive
```

固定版本：

```bash
sh install-page.sh --version 0.1.0 --non-interactive
```

新 bundle 下載、checksum、archive validation 與 `page --version` 都成功後，installer 才切換 `current`。任何步驟失敗時，先前版本與 config 保持可用。

確認結果：

```bash
page --version
page --help
page config get api-url --json
```

## 移除 client 預設保留 API 設定

移除 installer 所管理的 CLI：

```bash
sh install-page.sh --uninstall --non-interactive
```

同時移除已選擇且由 installer 管理的 Skills，請傳入同一個 target：

```bash
sh install-page.sh --uninstall --skills all --non-interactive
```

預設保留 API URL，日後重新安裝仍可使用。只有確認不再需要時才加上 `--purge-config`：

```bash
sh install-page.sh --uninstall --purge-config --non-interactive
```

Uninstall 只刪除 ownership marker identity 相符的路徑。遇到同名 foreign file、directory 或 symlink 時會停止，不會刪除它。

## Server 目前另外部署

Client installer 不包含 Server。Server 管理者目前應從 source 安裝 dependencies、建置並用 process manager 啟動，持久保存 `APP_DATA_DIR`，再透過 reverse proxy 提供 TLS。Management 與公開 Artifact 應使用不同 hostname；目前 Management API 沒有登入機制，只能放在可信任網路或由 reverse proxy 加上存取控制。

Server 尚未提供正式 Docker image、Dockerfile 或 Compose contract。不要把 client installer 當成 Server 部署方式；現有環境變數與 production 啟動方式請見[服務操作手冊](static-html-publishing.md)。
