# QA Report: Client Distribution and Server Docker Deployment

## Client 與 Docker 功能可合併；首次公開 Release 仍需實際驗證

Client installer 的互動與非互動安裝、Skills、升級、失敗回復及解除安裝均通過黑箱測試。Docker image 也完成 x64 與 arm64 build，並在兩種架構上各跑過一次 native runtime journey。

Server hostname identity 與 installer invalid API URL 的問題已在 2026-08-21 通過回歸。Hosted run [`32507341857`](https://github.com/Mapleeeeeeeeeee/Openpage/actions/runs/32507341857) 也已在 head `27e3d9f56e0cc26a942a10e20023cf50a4c37d33` 通過 package、Docker 與 quality jobs。

Repository owner 後續選定 Apache License 2.0；這項決定不改變下方既有 QA 證據。

## Pre-Test Model

- Roles/Permissions：Client 使用者、Codex/Claude Code Skills 使用者、Release 維護者、Docker Server 管理者、受信任 Management client、Artifact 訪客、Metrics 維運者。
- Entities + State Transitions：CLI 未安裝／staged／installed／upgraded／removed；Skill absent／Openpage-owned／foreign-owned；container starting／healthy／stopped／recreated；volume empty／populated／preserved／deleted。
- Data Variants：TTY 與 non-TTY、Node 22/24/25、預設與自訂 prefix、API URL 未設定／有效／無效、Skills none/codex/claude/all、owned/foreign targets、正常／checksum mismatch／額外 archive path、amd64/arm64、相同／不同／DNS-equivalent origins、valid/invalid Metrics host、loopback/non-loopback access。
- External Dependencies：GitHub Actions、GitHub Release-like HTTPS origin、Node.js 24、Docker Engine、Compose、Caddy、SQLite volume。
- Invariants：installer 失敗時，已選擇的 CLI/config/Skills 保持原狀；foreign path 保持原狀；bundle 通過 checksum 後才可執行；Management、Artifact 與 Metrics 分開監聽；同一 `/data` 只允許單一 writer。
- Top Risks：部分安裝、升級後舊版失效、foreign path 被覆寫、archive escape、non-TTY 卡住、Management 與 Artifact 使用同一 DNS hostname、restart 後 metadata 與 Artifact 不一致、Management 或 Metrics 對外公開。
- Chosen Tours：Money、Guidebook、Round-Trip、Rained-Out、Antisocial。
- Coverage Gaps：未建立或更新公開 GitHub Release；未執行 hostile network-origin E2E；未透過真實 Codex/Claude session 執行 Skills。
- Anchoring 警示：不把 installer 的現有訊息當成期望值；Artifact 以預先定義的 HTML 內容比對；hostname identity 依 DNS case-insensitive 與單一 trailing dot 等價規則判定。

## BBT 設計產物

### 決策表

| 條件 | 期望 |
|---|---|
| TTY，未指定模式 | 詢問 prefix、API URL、Skills，顯示摘要後才寫入 |
| non-TTY，未提供設定 flags | latest、`~/.local`、不改 API URL、不裝 Skills，且不等待輸入 |
| 任一選定 target 是 foreign-owned | 所有選定項目都不變，回傳非 0 |
| 新版 download/checksum/archive/smoke/config/Skills 任一步驟失敗 | 舊版與所有選定項目保持可用 |
| valid origins + writable `/data` + valid Metrics config | non-root container healthy |
| Management 與 Artifact hostname 在 DNS 語意上相同 | container 非 0 結束 |
| 預設 Compose bind | 三個 port 只從 host loopback 可達 |
| SIGTERM + same volume restart | exit 0，health 恢復，metadata/history/Artifact 保留 |

### 狀態轉移

合法轉換：

```text
CLI absent -> staged and verified -> installed
CLI 0.0.0 -> staged 0.1.0 -> atomic switch -> CLI 0.1.0
installed -> uninstall -> absent, config preserved
installed -> uninstall --purge-config -> absent, config removed
container healthy -> SIGTERM -> exit 0 -> start -> healthy
container removed + volume preserved -> recreated -> old Site readable
```

必須拒絕：

```text
foreign target -> install/uninstall
checksum mismatch or non-allowlist archive -> execution
DNS-equivalent public hostnames -> healthy
invalid METRICS_HOST -> healthy
```

### 等價類與邊界

| 欄位 | 代表值 | 期望 |
|---|---|---|
| Node major | 22、24、25 | 只有 24 接受 |
| Version | latest、0.1.0、v0.1.0 | 三者接受 |
| Prefix | absolute、relative | absolute 接受；relative 拒絕 |
| Skills | none/codex/claude/all/unknown | 前四者接受；unknown 拒絕 |
| API URL | 未提供、有效 HTTPS、`not-a-url` | 保留／寫入／全案失敗回復 |
| Asset | 正常、checksum mismatch、加入額外 path 後重算 checksum | 正常接受；其餘拒絕 |
| Hostname | exact、case-only、port-only、trailing-dot | 四者都應判定相同 hostname |
| Network bind | `127.0.0.1`、host LAN IP | loopback 可達；LAN IP 不可達 |
| Metrics path | port 9464、Management `/metrics`、Artifact `/metrics` | Prometheus 200／404／404 |

## 測試摘要

- 設計文件：`docs/design/client-distribution.md`、`docs/design/server-docker-deployment.md`
- 操作手冊：`docs/operations/client-installation.md`、`docs/operations/server-docker-deployment.md`
- 測試日期：2026-08-21
- 測試範圍：L1 Journey、L2 real-user flows、L3 boundaries、L4 ownership/archive/network isolation
- GitHub Actions runs：`32497778648`（原始失敗證據）、[`32507341857`](https://github.com/Mapleeeeeeeeeee/Openpage/actions/runs/32507341857)（修正後全部通過）
- Runtime：macOS arm64 host、Docker Linux arm64、GitHub Actions Linux amd64

## AC 驗收

### Client Distribution

| AC | 狀態 | 證據 |
|---|---|---|
| Node 24，無 git/npm/pnpm/sudo 即可安裝正確 CLI | PASS | 在 PATH 中以 `/bin/false` 取代 git/npm/pnpm 後安裝成功；`page --version` 為 `0.1.0` |
| TTY 可選 API URL 與 Skills，確認後才寫入 | PASS | 確認畫面前 home 為空；確認後只寫入 Codex Skills 與指定 API URL |
| pipe/non-TTY 無 flags 不等待、不改 config、不裝 Skills | PASS | `--non-interactive` 無其他 flags 安裝 `0.1.0`；兩個 Skills 目錄皆不存在 |
| 任一安裝階段失敗時舊版與 config 可用 | PASS | bootstrap `0.0.0` 遇 checksum mismatch 後仍回報 `0.0.0`；invalid URL 後 CLI/config/Skills 均不存在 |
| checksum 或非 allowlist archive 被拒絕 | PASS | checksum mismatch 與加入 `unexpected.txt` 且重算 checksum的 archive 均回傳非 0，CLI 未出現 |
| Codex/Claude Skills 安裝至 personal directories | PASS | 兩個平台均存在 `openpage-admin/SKILL.md`、`openpage-publish/SKILL.md` 與 ownership marker |
| foreign binary/Skill 不被安裝或移除 | PASS | foreign Claude Skill 使 CLI/config/Codex/Claude 全部維持原狀；foreign uninstall 也未移除其他 target |
| PR/main workflow 的完整品質 gates 通過後才成功 | PASS | Hosted run `32507341857` 的 package、Docker、quality jobs 與整體 conclusion 全部為 success |
| valid tag 建立固定資產 Release | 未測 | 依測試限制未推 tag、未建立公開 Release |
| invalid tag/version/gate failure 不建立 Release | WARN | 本次 CI gate failure 沒有建立 Release；未測 tag/version mismatch |

### Server Docker Deployment

| AC | 狀態 | 證據 |
|---|---|---|
| x64/arm64 Linux image 可由只有 Docker 的 host build | PASS | GitHub job 同時 build `linux/amd64`、`linux/arm64`；本機 Compose build 不使用 host Node/pnpm |
| valid origins 與 writable `/data` 啟動 non-root healthy container | PASS | `user=node readonly=true health=healthy`；`GET /health` 回 `{"status":"ok"}` |
| 預設 ports 不對 non-loopback interface 公開 | PASS | Docker mappings 均為 `127.0.0.1`；對 `192.168.0.166` 三個 port 連線皆失敗 |
| host 可抓 Metrics，另外兩個 listener 沒有 `/metrics` | PASS | port 9464 回 Prometheus；ports 3000/3001 的 `/metrics` 都回 404 |
| client 發布 HTML，Artifact origin 讀到相同內容 | PASS | Artifact URL hostname 是 `pages.example.com`；Artifact listener 回預定內容 `QA persistence 20260821` |
| SIGTERM 與 same-volume restart 保留資料 | PASS | stop 於 1 秒內 exit 0、PID 歸零；start 與 container recreate 後 health、Site、history、Artifact 均存在 |
| DNS-equivalent origins 或 invalid Metrics host 拒絕啟動 | PASS | exact、case、port、單一／重複 trailing dot、IDN/punycode、IPv6 compressed variants 均拒絕；distinct hostnames 仍可啟動。invalid Metrics host 正確拒絕 |
| Docker CI smoke 完成完整 container journey | PASS | GitHub Docker job 的 dual-platform build、native amd64 smoke、cleanup 全部通過；本機 native arm64 journey 也通過 |

## Journey 驗證

| Journey | 狀態 | 證據 |
|---|---|---|
| Client 互動安裝 | PASS | prefix/API/Skills prompts、摘要、取消、確認、`--yes` 均依規格運作 |
| Client 非互動安裝 | PASS | 無 flags 採安全預設；partial flags 與 defaults 可組合 |
| Client 升級與 failure rollback | PASS | `0.0.0 -> 0.1.0` 成功；checksum failure 保留 `0.0.0` |
| 安裝 Agent Skills | PASS | none、codex、claude、all 與 foreign ownership paths 均已個別驗證 |
| 維護者發布版本 | WARN | candidate build/verify/smoke、deterministic packaging 與完整 PR CI 通過；實際 tag Release 未測 |
| Docker 首次啟動 | PASS | Compose build、non-root、read-only rootfs、health 與 loopback bind 通過 |
| Docker 發布與讀取頁面 | PASS | Management publish、Artifact read、HTTP/Publishing Metrics 全部有直接證據 |
| Docker 正常關閉與重啟 | PASS | exit 0、listener PID 更換、volume 與內容保留 |
| Production reverse proxy | PASS | Caddy：Management 無認證 401、有認證 200；Artifact 200；wrong host 404；Metrics routes 404 |
| CI container smoke | PASS | amd64 native smoke、arm64 build、cleanup job 通過；本機補跑 arm64 native smoke |

## 發現的問題

### P1 Major（已修復）：trailing dot 可繞過 Management/Artifact hostname conflict validation

1. 啟動 image，設定：

   ```text
   MANAGEMENT_PUBLIC_URL=https://publisher.example.com
   ARTIFACT_PUBLIC_BASE_URL=https://publisher.example.com.
   ```

2. 預期：兩個 hostname 依 DNS 語意相同，container 以非 0 結束並回 `CONFIG_PUBLIC_HOST_CONFLICT`。
3. 實際：container 一秒後仍為 `running=true`，並開始回應 health requests。
4. 違反的 oracle：Standards、Claims、Purpose。
5. 影響：管理者可在看似不同的設定下，把 Management 與 Artifact 指到同一個 DNS hostname，破壞兩個 origin 必須隔離的部署前提。

回歸結果：PASS。以下 variants 均以 exit 1 與 `CONFIG_PUBLIC_HOST_CONFLICT` 拒絕，fatal log 沒有回顯 public URL：

```text
publisher.example.com / publisher.example.com.
publisher.example.com. / publisher.example.com...
PUBLISHER.example.com:8443 / publisher.example.com.:443
bücher.example:8443 / xn--bcher-kva.example.:443
[2001:0db8:0:0:0:0:0:1]:8443 / [2001:db8::1]:443
```

不同的 `publisher.example.com` 與 `pages.example.com` 仍能正常啟動，沒有發生過度拒絕。

### P1 Major（已修復）：PR 的完整 CI gate 失敗

1. 開啟 GitHub Actions run `32497778648`。
2. 預期：package、quality、Docker jobs 全部通過。
3. 實際：package 與 Docker jobs 通過；quality job 因以下兩個 case 失敗：

   ```text
   Error: File descriptor leak in quick.deploy.html-1m.c2: 30 -> 31
   Error: ENOENT: no such file or directory, open '/home/runner/work/Openpage/Openpage/performance-results/latest.json'
   ```

4. 違反的 oracle：Claims。
5. 影響：PR 無法滿足「完整品質 gates 通過」的發布條件；Release workflow 不應在此狀態發布。

回歸結果：PASS。Hosted run [`32507341857`](https://github.com/Mapleeeeeeeeeee/Openpage/actions/runs/32507341857) 在 head `27e3d9f56e0cc26a942a10e20023cf50a4c37d33` 完成，package、Docker 與 quality jobs 均為 success；`pnpm run ci`、dual-platform Docker build、native container smoke、release assets 與 deterministic packaging 全部通過。

### P2 Minor（已修復）：API URL 無效時 installer 隱藏了真正原因

1. 執行：

   ```sh
   sh install-page.sh --version 0.1.0 --api-url not-a-url --skills all --non-interactive
   ```

2. 預期：回傳非 0，清楚說明 API URL 無效；所有選定項目維持原狀。
3. 實際：rollback 正確，但訊息只有：

   ```text
   Openpage installer: /usr/local/bin/node failed
   ```

4. 違反的 oracle：Explainability、Users。
5. 影響：使用者無法由訊息判斷需要修正 API URL。

回歸結果：PASS。以 `not-a-url?token=supersecret` 重測後，installer 回傳：

```text
Openpage installer: config set preflight failed: INVALID_API_URL: API URL must be an HTTP or HTTPS origin without credentials, path, query, or fragment.
```

訊息沒有回顯 `supersecret`、local executable path 或 stack trace。Installer exit 1；原本的 CLI `0.0.0` 與 `https://old.example.com` config 保持可用，`0.1.0` 與兩個平台的 Skills 都沒有寫入。

## 未測試項目

- 公開 GitHub Release 與 tag mismatch：為避免建立或修改公開 Release，本輪沒有推 tag。剩餘風險是 release-only permissions、asset upload 與不更新既有 Release 的行為尚無黑箱證據。
- Hostile network-origin E2E：沒有把惡意內容放上公開 origin。以本地 candidate assets 驗證 checksum mismatch 與非 allowlist archive；absolute path、path traversal、escaping symlink 未逐項做 installer E2E。
- 真實 Codex/Claude Agent 執行：已驗證 Skills 安裝位置、檔名與 ownership；未啟動 Agent session 驗證它只呼叫 `page --json`。
- macOS installer 的完整 HTTPS journey：macOS 直接跑過 candidate CLI smoke；installer 的完整互動 journey 在 Linux arm64 container 執行。
- Backup/restore：驗證了 stop、volume preservation 與 container recreate，未覆寫 volume 執行完整 restore 手冊。

## Coverage 檢查

- 每個 installer 寫入操作都包含 happy path、無效輸入、取消或失敗、重複安裝／升級。
- binary 與 Skills 都測過 absent、Openpage-owned、foreign-owned。
- 發布後驗證 Management → SQLite/volume → Artifact → Metrics 因果鏈。
- Docker 測過首次啟動、SIGTERM、start、down/up recreate、port conflict 與 invalid config。
- SFDPOT：Structure、Function、Data、Platform、Operations、Time 均有覆蓋；沒有做多 replica，因為明確 out of scope。

## 整體測試信心：高

Client 與 Docker 核心 journeys 在 macOS、Linux arm64 與 GitHub Linux amd64 都有直接證據，兩個已知產品問題通過回歸，Hosted CI 也已全部轉綠。公開 tag Release 與真實 Agent Skill execution 尚未執行，因此這兩項仍保留 WARN，不視為已驗證。

## 測試資源已清理

所有 `openpageqa*` containers、networks 與 volumes 已移除。Client 暫存資料移到 macOS Trash，可復原：

```text
/Users/maple/.Trash/openpage-qa-client.0paJdK-20260821T1534
/Users/maple/.Trash/openpage-qa-notools-jSYErI-20260821T1537
/Users/maple/.Trash/openpage-qa-claude-YdsCgI-20260821T1540
/Users/maple/.Trash/openpage-qa-retest-tfwGxr-20260821T1550
```
