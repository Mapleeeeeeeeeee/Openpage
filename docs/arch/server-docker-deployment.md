# Architecture: Openpage Server Docker Deployment

## 容器沿用同一個 production entrypoint

本功能新增單機、單 replica 的 Docker 部署方式，不建立第二套 Server 啟動流程。Image 使用 Node.js 24.x 或 26.x Debian slim multi-stage build；builder 透過 pnpm workspace 完成 build 與 production deploy，runtime 只保留可執行檔、production dependencies、migrations、web assets 與 Apache-2.0 `LICENSE`。Container 以 non-root user 執行，`/data` 是唯一需要持久化的目錄。

Docker Compose 在 container 內啟用 Management、Artifact、Metrics 三個 listener，對 host 則預設全部只綁 `127.0.0.1`。公開流量仍由 reverse proxy 提供 TLS；Management 需要另加 SSO、Basic Auth、IP allowlist 或 private network 保護。這一版不發布 GHCR image，也不支援多 replica。

## Runtime layout 保留現有相對路徑

`apps/server/src/main.ts` 的 `defaultApplicationPaths()` 以 `apps/server/dist/main.js` 為基準，向上尋找 workspace root 的 `migrations/`，並尋找同層 app 的 `apps/web/dist/`。Runtime 固定使用以下 layout，不修改這套 production path contract：

```text
/opt/openpage/
├── LICENSE
├── apps/
│   ├── server/
│   │   ├── dist/
│   │   ├── node_modules/
│   │   └── package.json
│   └── web/
│       └── dist/
└── migrations/
    └── *.sql
```

Builder 執行 `pnpm --config.inject-workspace-packages=true --filter @static-html-publishing/server deploy --prod /runtime/apps/server`。這項 command-scoped config 讓 private workspace dependencies 被複製進 production deploy；不能使用 `deploy --legacy`，因為 legacy output 會建立指回 builder source tree 的 link，runtime stage 離開 builder 後就無法載入。`apps/server/package.json` 加入 `files: ["dist"]`，讓 deploy 不會帶入 Server source、tests 或 coverage；兩個 internal workspace dependencies 已用 `files: ["dist"]` 限定 runtime 內容。Builder 再將 `apps/web/dist` 與 `migrations/*.sql` 複製到上述位置。

Runtime `WORKDIR` 是 `/opt/openpage`，啟動命令固定為 exec-form `node apps/server/dist/main.js`。不透過 shell 啟動，Docker 的 SIGTERM 會交給 Node process；`main.ts` 現有 signal handler 會停止接收新請求、等待 listeners 關閉，再停止 schedulers、process sampler、SQLite 與 logger。

## Files to Create / Modify

### 新建

| File                                          | Purpose                                                                                                                                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Dockerfile`                                  | 以 `NODE_VERSION=24` 或 `NODE_VERSION=26` 建立 Debian multi-stage image，輸出符合 `defaultApplicationPaths()` 的 runtime layout，設定 non-root user、healthcheck 與 exec-form command。 |
| `.dockerignore`                               | 排除 `.git`、local `node_modules`、`dist`、coverage、performance results、data、release assets、editor files 與 `.env`，避免本機產物或 secret 進入 build context。                      |
| `compose.yaml`                                | 定義單一 Server service、三個 listener、host-loopback port publishing、named volume、read-only root filesystem、tmpfs與shutdown grace period；沿用image healthcheck。                   |
| `.env.docker.example`                         | 提供兩個不同 public hostnames、host bind address 與 host port 的設定範例，不放 token 或 credentials。                                                                                   |
| `deploy/Caddyfile.example`                    | 提供可執行的 Host-based routing 與 Management Basic Auth 範例；只處理內部 HTTP proxy，TLS certificate 由 operator 管理。                                                                |
| `scripts/docker/platforms.mjs`                | 以 Buildx 建置不推送的 linux/amd64 與 linux/arm64 OCI layout，解析 index/manifests 並驗證兩個 platform 都存在。                                                                         |
| `scripts/docker/smoke.mjs`                    | 使用真實 `docker compose` build/run 驗證 image、發布、Artifact、Metrics、SIGTERM與重啟持久性。                                                                                          |
| `scripts/docker/smoke-state.mjs`              | 定義 smoke resource名稱、ownership label、state schema與驗證規則。                                                                                                                      |
| `scripts/docker/cleanup.mjs`                  | 只依通過identity驗證的state清理由同一次smoke建立的container、network、volume與image。                                                                                                   |
| `docs/operations/server-docker-deployment.md` | 說明首次啟動、reverse proxy、health、metrics、backup/restore、升級與限制。                                                                                                              |

### 修改

| File                                                   | Change                                                                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/config.ts`                            | 新增 `METRICS_HOST` 與 `AppConfig.metricsHost`；安全預設為 `127.0.0.1`。                                                                      |
| `apps/server/src/config.test.ts`                       | 驗證 Metrics host 的安全預設、合法 IP/hostname 與不合法值。                                                                                   |
| `apps/server/src/observability/metrics-server.ts`      | 由 constructor options 接收 host 與 port，不再寫死 `127.0.0.1`。                                                                              |
| `apps/server/src/observability/metrics-server.test.ts` | 驗證傳入 host 確實控制 listener，並保留 `/metrics` method/path/close contracts。                                                              |
| `apps/server/src/app.ts`                               | 用 `config.metricsHost` 建立 Metrics Server；Management 與 Artifact composition 不變。                                                        |
| `apps/server/package.json`                             | 將 production deploy allowlist 限定為 `dist`。                                                                                                |
| `package.json`                                         | 新增 `docker:platforms`、`docker:build`、`docker:smoke`，並把 Docker/Caddy文件加入 `docs:check`。這些gate不塞進一般`test`，由獨立CI job執行。 |
| `.github/workflows/ci.yml`                             | 新增唯讀 Buildx platform build與native Docker smoke job；不登入registry、不push image、不授予package write權限。                              |
| `README.md`                                            | 加入 Docker Compose 入口與 Server 單 replica、Management access control 警告。                                                                |

## Responsibility Map

| 元件                              | 負責                                                                                                        | 不碰                                                                            |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `Dockerfile`                      | Locked install、targeted build、pnpm production deploy、runtime filesystem、healthcheck與process contract。 | Runtime configuration、TLS、reverse proxy、Release publishing。                 |
| `compose.yaml`                    | 單機預設值、port/volume mapping、container hardening、沿用image health狀態與stop policy。                   | Health probe定義、DNS、certificate、Management authentication、多replica。      |
| `loadConfig`                      | 驗證`METRICS_HOST`與public origins，並以`public_host_conflict`/`metrics_host_invalid` stable issue ID分類。 | 判斷是否正在container內、以顯示訊息作machine contract或改變非Docker預設。       |
| Public origin identity            | 以DNS語意比較Management/Artifact hostname，忽略大小寫、port與trailing root dot。                            | 改寫使用者設定的public URL或把不同DNS hostname視為相同。                        |
| `MetricsServer`                   | 在指定 host/port 提供獨立 Prometheus listener，並等待 active connection 關閉。                              | 將 `/metrics` 掛進 Management 或 Artifact server、實作網路 ACL。                |
| `main.ts` / `Application.close()` | 接收 SIGTERM 並依既有順序 drain listeners、停止 background work、關閉 SQLite。                              | Docker-specific branching、強制 `process.exit()`。                              |
| `scripts/docker/platforms.mjs`    | 建立雙平台 OCI layout，遞迴驗證 descriptor、digest、media type 與 platform。                                | Push image、登入 registry、把 cross-build 宣稱成 cross-platform runtime smoke。 |
| `scripts/docker/smoke.mjs`        | 建立唯一 Compose project，走真實 Server 與 Caddy container journey，並持久化run-owned state。               | Mock Docker API、`docker system prune`、使用固定 shared resource name。         |
| `scripts/docker/smoke-state.mjs`  | 集中state schema、resource命名與ownership label。                                                           | 執行Docker命令或接受foreign workspace/state。                                   |
| `scripts/docker/cleanup.mjs`      | 驗證state identity後精確清理該run資源。                                                                     | 無state刪除、跨run刪除或廣域prune。                                             |
| `scripts/docker/command.mjs`      | 集中Docker subprocess、bounded diagnostic tail與禁止publish的command boundary。                             | Registry login/push、繞過wrapper啟動Docker或無界保存build log。                 |
| CI Docker job                     | 在乾淨 runner 建置與執行 smoke，提供合併 gate。                                                             | 發布 GHCR、使用 release credentials、重複執行整套 pnpm quality job。            |

## Interface Design

### Metrics listener 保留 loopback 預設

```ts
export type AppConfig = {
  // existing fields
  metricsEnabled: boolean;
  metricsHost: string;
  metricsPort: number;
};

export type MetricsServerOptions = {
  host: string;
  port: number;
};

export class MetricsServer {
  constructor(registry: Registry, options: MetricsServerOptions);
  address(): ReturnType<Server["address"]>;
  start(): Promise<void>;
  close(): Promise<void>;
}
```

`METRICS_HOST` 預設 `127.0.0.1`，因此 source deployment 的 network exposure 不變。Schema 接受 IPv4、IPv6 與 RFC 1123 hostname，包括 `localhost`；拒絕空白、URL、含 port/path 的字串、label 超長、前後為連字號或含非法字元的 hostname。無法解析的合法 hostname 會在 listener startup 失敗，並沿用既有 structured fatal error；語法錯誤則在 `loadConfig()` 直接拒絕。

Container 設定明確使用 `METRICS_HOST=0.0.0.0`，因為 container loopback 無法從 host port mapping 抓取。安全邊界由 Compose 的 `host_ip: 127.0.0.1` 提供。Metrics 仍只存在於獨立 listener 的 `GET /metrics`；Management 與 Artifact 不新增同名 route。

### Container ports 固定，host ports 可調整

| Plane      | Container env                                  | Container port | Compose host default | Public use                             |
| ---------- | ---------------------------------------------- | -------------: | -------------------- | -------------------------------------- |
| Management | `MANAGEMENT_HOST=0.0.0.0`                      |           3000 | `127.0.0.1:3000`     | Reverse proxy，且需要 access control。 |
| Artifact   | `ARTIFACT_HOST=0.0.0.0`                        |           3001 | `127.0.0.1:3001`     | Reverse proxy，可公開提供靜態頁面。    |
| Metrics    | `METRICS_ENABLED=true`, `METRICS_HOST=0.0.0.0` |           9464 | `127.0.0.1:9464`     | 僅 host 或受控監控網路。               |

Compose 以 long port syntax 分別提供 `OPENPAGE_*_BIND` 與 `OPENPAGE_*_PORT` interpolation。三個 bind 的預設都是 `127.0.0.1`。`.env.docker.example` 不示範 `0.0.0.0` host bind，避免把沒有內建 authentication 的 Management 直接公開到 Internet。

`MANAGEMENT_PUBLIC_URL` 與 `ARTIFACT_PUBLIC_BASE_URL` 仍由 Server 現有 validation 保證 hostname 不同。Compose 的本機範例使用兩個不同的 `*.localhost` hostname；production 管理者改成兩個 HTTPS origins。Listener address 與 public URL 分開設定，reverse proxy 不需要把 container 內部 port 寫進 Artifact URL。

### `/data` 是整體一致性的持久化邊界

```text
/data/
├── db/app.sqlite
├── db/app.sqlite-wal       # SQLite 開啟期間可能存在
├── db/app.sqlite-shm       # SQLite 開啟期間可能存在
├── artifacts/
├── tmp/
├── trash/
└── .mutation/
```

Named volume 掛在 `/data`；Dockerfile 預先建立目錄並交給 image 內的 non-root `node` user。Bind mount 也能使用，但 host 目錄需要先讓 container user 可寫。Runtime root filesystem 設為 read-only，Node 的一般暫存需求使用 `/tmp` tmpfs；應用程式需要和 artifacts 位於同一 filesystem 的 staging 仍使用 `/data/tmp`，符合 `assertAtomicStorageDirectories()` 的檢查。

服務運作時不支援只複製 `app.sqlite`。SQLite 使用 WAL，而且 metadata 與 artifacts 需要一起還原。第一版支援的備份方法是先正常停止 container，再備份整個 `/data` volume；restore 也以完整 volume 為單位。若未來要不停機備份，需要另做 SQLite online backup 與 artifact mutation coordination，本功能不假設一般 filesystem copy 具有一致性。

### Image 不含 build toolchain 與 dev-only 內容

Builder base 使用 `node:${NODE_VERSION}-bookworm-slim`，其中 `NODE_VERSION` 支援 24 或 26；透過 repository 宣告的 package manager pin 啟用 pnpm 11.19.0。Node 26 不一定內附 Corepack，activation script 會在必要時用 npm 安裝精確版本。Native build 所需的 compiler、Python 與 headers 只存在 builder。Builder 執行：

1. `pnpm install --frozen-lockfile`。
2. Build Server、Web 與其 workspace dependencies。
3. 將 Server production deploy 到 `/runtime/apps/server`。
4. 複製 Web dist 與 SQL migrations 到固定 runtime layout。
5. 用 runtime entrypoint 實際載入 `better-sqlite3`，在 builder 結束前提早發現 native module 不相容。

Runtime stage 使用與 builder 相同的 `node:${NODE_VERSION}-bookworm-slim` family，避免 glibc/ABI 漂移。它只從 `/runtime` 複製輸出，不複製 source tree、pnpm store 或 compiler。`USER node` 位於最後的 runtime 設定；Compose 再加 `cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、read-only root filesystem 與 `/tmp` tmpfs。

Build 支援 Docker 能原生執行的 x64 或 arm64 Linux host。這不等於本輪發布 multi-architecture image；CI會cross-build兩個architecture，但完整runtime journey只在GitHub-hosted runner的native architecture執行。README需分開陳述兩種coverage。

CI 另以 Buildx 和 QEMU 完成 `linux/amd64,linux/arm64` cross-build，輸出 `type=oci,tar=false` 的本機 OCI layout，不使用 `--push`。`scripts/docker/platforms.mjs` 從 `index.json` 開始解析 referenced blobs，驗證每個 descriptor 的 SHA-256、media type與檔案存在，最後要求 image manifests 的 platform set 精確等於 `linux/amd64`、`linux/arm64`。Buildx provenance descriptors若保留，validator會將其與 runnable image manifest分開，不把attestation誤算成第三個platform。

Runtime smoke 另以 Docker daemon回報的native architecture執行 `docker buildx build --load --platform linux/<native>`，只接受amd64或arm64。Cross-build證明兩個target能完成native dependency與image build；native smoke證明目前runner architecture的image可執行。兩項證據分開呈現。

### Healthcheck 檢查 ready，不只檢查 process

Dockerfile healthcheck 使用 Node 24／26 內建 `fetch` 呼叫 container 內 `http://127.0.0.1:3000/health`，不安裝 curl。Compose 固定 container Management port 為 3000；host port 如何映射不影響 healthcheck。

`/health` 會執行 SQLite `SELECT 1`。只有 listener 已啟動且 DB 可查詢時才回 200。建議參數為 5 秒 interval、3 秒 timeout、20 秒 start period、5 次 retries。Container 啟動失敗或 `/data` 不可寫時不會被標成 healthy。

### SIGTERM 使用現有 drain，Docker 提供最終上限

Compose 設定 `init: true` 與 `stop_grace_period: 30s`。Docker init 轉送 SIGTERM；Node signal handler 呼叫 `Application.close()`，Fastify 與 Metrics listener 會停止接受新連線並等待 active requests 結束，接著才關閉 scheduler、sampler、SQLite 與 logger。Container smoke 只接受正常 stop 的 exit code 0；若 30 秒後仍未完成，Docker 才送 SIGKILL，exit code 會讓測試失敗。

這一版不在應用程式內再加第二個 hard timeout，避免 `process.exit()` 截斷 SQLite 或 filesystem mutation。30 秒是部署層的最後上限；若真實流量需要更長的 artifact drain，管理者可調高 Compose stop grace period。

## Data Flow

### Journey 1：build 後首次啟動

```text
docker compose up --build
  -> builder: frozen install -> targeted workspace build -> pnpm deploy
  -> runtime: /opt/openpage fixed layout, USER node
  -> mount named volume at /data
  -> loadConfig(APP_DATA_DIR=/data, three listener settings)
  -> migrations + storage reconciliation
  -> Artifact listen :3001
  -> Management listen :3000
  -> Metrics listen :9464
  -> healthcheck GET 127.0.0.1:3000/health
  <- healthy only after SQLite SELECT 1 succeeds
```

### Journey 2：發布後從另一個 origin 讀取並觀察 Metrics

```text
Client -> host loopback/reverse proxy -> Management POST /api/sites
  -> SQLite transaction under /data/db
  -> artifact staging and atomic promote under /data
  <- response artifactUrl uses ARTIFACT_PUBLIC_BASE_URL

Browser -> Artifact reverse proxy -> Artifact GET /s/{slug}/
  -> metadata lookup + /data/artifacts read
  <- exact published HTML

Prometheus/host -> 127.0.0.1:9464/metrics
  <- page_http_requests_total + page_publish_operations_total

Management GET /metrics -> 404, body has no Prometheus series
Artifact GET /metrics   -> 404, body has no Prometheus series
```

### Journey 3：正常停止後用同一 volume 建立新 container

```text
docker compose stop
  -> SIGTERM
  -> listener drain
  -> schedulers/sampler stop
  -> SQLite + logger close
  <- exit 0 before 30-second grace expires

docker compose rm -> docker compose up --no-build
  -> mount unchanged named volume
  -> migrations are idempotent + storage reconciliation
  -> health returns 200
  -> GET site metadata returns exact deployment history and active deployment
  -> Artifact returns pre-stop content hash
```

### Journey 4：Caddy 只把指定 Host 送到對應 listener

```text
Host: publisher.example.test, no Authorization
  -> Caddy Basic Auth
  <- 401

Host: publisher.example.test, valid Basic Auth
  -> Management :3000/health
  <- 200 {status: "ok"}

Host: pages.example.test
  -> Artifact :3001/s/{slug}/
  <- exact published HTML

Host: metrics.example.test
  -> no matching Caddy route
  <- 404 without Prometheus content
```

`deploy/Caddyfile.example` 只監聽內部 HTTP port 8080，使用 environment 提供 Management hostname、Artifact hostname、Basic Auth username與bcrypt hash。它不包含真實 domain、password、certificate path或自動簽發設定。Production 的 TLS termination與certificate issuance由operator在Caddy前方或自己的Caddy TLS設定完成；container smoke只驗證routing與access-control contract，不宣稱驗證production TLS。

```caddyfile
:8080 {
  @management host {$OPENPAGE_MANAGEMENT_HOSTNAME}
  handle @management {
    basic_auth {
      {$OPENPAGE_MANAGEMENT_USER} {$OPENPAGE_MANAGEMENT_PASSWORD_HASH}
    }
    reverse_proxy server:3000
  }

  @artifact host {$OPENPAGE_ARTIFACT_HOSTNAME}
  handle @artifact {
    reverse_proxy server:3001
  }

  respond "Not Found" 404
}
```

Smoke 使用官方Caddy image的固定version與digest，先執行 `caddy hash-password` 產生一次性bcrypt hash，再把Caddy container接到該run的Compose network。Caddy只publish一個ephemeral host-loopback port；Metrics 9464不加入Caddy設定，也不publish到Caddy container。

## Build Sequence

1. **Metrics listener configuration（additive）**：新增 `METRICS_HOST`、typed config 與 Metrics Server options；補 UT，確認不設定時仍只綁 loopback。
2. **Production deploy shape（additive）**：限制 Server package files，新增 Dockerfile 與 `.dockerignore`；在本機 build image，inspect filesystem、user 與 entrypoint。
3. **Compose deployment（additive）**：新增三 listeners、named volume、loopback host ports、hardening與graceful stop，並沿用Dockerfile定義的healthcheck。
4. **Cross-platform build gate（additive）**：新增 Buildx OCI exporter與manifest validator，要求amd64/arm64都build成功且不push。
5. **Real container integration（additive）**：新增 `scripts/docker/smoke.mjs`、共享state contract與cleanup，透過Compose `--wait`沿用image healthcheck，完成publish/history、Artifact、Metrics isolation、invalid config、SIGTERM、fresh-container persistence、Caddy routing與owned cleanup journeys。
6. **CI gate（additive）**：將platform build與native smoke放進獨立唯讀job。Job不登入或寫入任何registry。
7. **Operations handoff（additive）**：補 Caddy example、README 與 operations 文件，明確寫出 reverse proxy access control、TLS ownership、single replica 與 stopped-volume backup 限制。

每個 phase 完成後，現有 source deployment 仍可運作。`METRICS_HOST` 未設定時不改變既有 exposure；Docker 檔案不加入 client GitHub Release assets。

## Infra Reuse

- `apps/server/src/main.ts`：production entrypoint、`defaultApplicationPaths()` 與 SIGINT/SIGTERM handler。
- `apps/server/src/app.ts`：三個 application lifecycle phases、Fastify drain、scheduler/process sampler/SQLite cleanup 與 storage same-filesystem assertion。
- `apps/server/src/controllers/site-controller.ts`：`GET /health` 的 SQLite readiness check。
- `apps/server/src/observability/metrics-server.ts`：獨立 Prometheus listener；只將 bind host 變成設定值。
- `apps/server/src/repositories/database.ts`：SQLite WAL、FULL synchronous、busy timeout 與 migrations。
- `apps/server/src/services/data-mutation-coordinator.ts`：`/data/.mutation` 上的 filesystem lock；它保護單一 Server process 內的 mutation，不把 shared-volume multi-replica 變成受支援拓撲。
- `scripts/acceptance.sh`：publish response、Artifact URL mapping 與內容 assertion 的既有行為參考；Docker smoke 重新走 container boundary，不呼叫或 mock application internals。
- `.github/workflows/ci.yml`：沿用 `contents: read`、pinned checkout action 與 bounded timeout。

## Test Strategy

架構測試只定義開發者 UT 與 IT。QA 仍從 design document 獨立驗證使用者 journey。

### Unit tests 保護設定與 listener contract

| 目標                            | 測試行為                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `loadConfig`                    | 未設定 `METRICS_HOST` -> `metricsHost === "127.0.0.1"`。                                                     |
| `loadConfig`                    | `127.0.0.1`、`0.0.0.0`、`::1`、`::`、`localhost` 與合法 hostname -> 接受且不改寫值。                         |
| `loadConfig`                    | 空白、URL、`host:9464`、path、超長/非法 DNS label -> `ZodError` 指向 `METRICS_HOST`。                        |
| `MetricsServer`                 | 指定 loopback 與動態 test port -> 只有該 address 的 `GET /metrics` 回 Prometheus content type/body。         |
| `MetricsServer`                 | 錯誤 path/method、重複 start、close during start、重複 close -> 保留既有 status 與 lifecycle contract。      |
| `createApplication` composition | Metrics enabled -> constructor options 取得 config 的 host/port；Metrics disabled -> 不建立第三個 listener。 |

UT 不讀 Dockerfile、不中介 Docker command，也不 mock Docker。Docker 行為由真實 container IT 保護，避免用字串 assertion 取代可執行證據。

### Cross-platform build gate 檢查 OCI manifests

`pnpm docker:platforms` 使用真實 Buildx builder 與 QEMU，不mock architecture。Builder一次建置`linux/amd64,linux/arm64`，輸出本機OCI layout。Validator從`index.json`遞迴解析每個referenced index/manifest，重算descriptor digest，要求runnable image manifests精確涵蓋兩個platform；任一platform build失敗、blob缺失、digest不符或多出非預期runnable platform都nonzero。此gate不啟動cross-built image，也不宣稱arm64 runtime已在x64 runner驗證。

### Native container IT 完成跨邊界因果鏈

`pnpm docker:smoke` 需要可用的 Docker Engine 與 Compose plugin。它使用 Node built-ins 和 Docker CLI，不使用測試替身。每次 run 產生不可預測、帶 ownership label 的 Compose project name；所有 container、network、volume 與 image tag 都從這個 identity 推導。

| Design Journey            | Test chain                                                                                                                                                                                                                                                                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Journey 1：首次啟動       | `docker compose config --format json` -> assert三個default `host_ip`都是`127.0.0.1` -> native Buildx `--load` -> up with ephemeral host ports -> inspect runtime user UID != 0、read-only root、`/data` writable -> wait Docker health `healthy` -> host `/health` exact 200。                                                                      |
| Journey 2：發布與讀取     | Management multipart POST HTML v1 -> POST deployment v2 -> exact 201 fields、immutable deployment IDs、version 1/2 history與不同Artifact hostname -> Artifact GET exact v2 bytes -> independent Metrics GET包含HTTP/publish series -> direct Management與Artifact `GET /metrics`各回404且body不含`# HELP`或`page_`。                                |
| Journey 3：正常關閉與重啟 | 記錄site ID、active deployment ID、完整`deployments` array、Artifact path/content hash -> `docker compose stop` -> exit code 0、OOMKilled false且不是137 -> 舊host listeners不可達 -> remove stopped container但保留volume -> `up --no-build`建立新container -> healthy -> Management GET的active ID與history逐欄exact equal -> Artifact hash相同。 |
| Journey 4：Reverse proxy  | 將fixed-digest Caddy接入run-owned network並載入tracked example -> publisher Host未授權401 -> 同Host有效Basic Auth後Management `/health` 200 -> pages Host不需認證即可讀exact Artifact -> 未定義Host的`/metrics` 404且無Prometheus內容 -> inspect Caddy只有8080一個published port。                                                                  |
| Invalid startup           | 分別以same Management/Artifact hostname、含unique secret/path marker的invalid `METRICS_HOST`啟動real container -> nonzero -> 每案exactly one parsed fatal JSON record -> record不含marker、host temp path或stack absolute path -> Management/Artifact/Metrics ports皆不可達 -> remove後無container/network/volume residue。                         |
| Journey 5：CI cleanup     | `finally`/signal handlers執行`docker compose down --volumes --remove-orphans`，再移除Caddy與local native image -> 只以本run project/labels檢查container、network、volume均不存在；OCI temp layout在run-owned temp root內清除。                                                                                                                      |

SIGTERM 的 request drain 另由 application integration test 以真實 Fastify listener 建立一個未完成請求，在 signal/`close()` 後確認新連線被拒絕、既有請求完成、SQLite 仍可重新開啟。Container smoke 驗證 Docker signal wiring、grace period與 clean exit；兩層分工避免在 shared CI runner 用網路 buffer timing 製造 flaky test。

Smoke 失敗時輸出 `docker compose ps`、container inspect 與 bounded logs；log 不回顯 environment。Cleanup 不使用 `docker system prune`、無 filter 的 `docker rm` 或固定 shared volume 名稱。

Invalid startup cases 不重用 healthy Server process。Smoke 以同一個已建置的native image建立獨立、帶run label的container，為三個listener配置ephemeral published ports，等待process結束後再檢查exit code與所有ports不可達。Log reader逐行解析JSON，只計算`level: "fatal"`的structured record並要求exactly one；任何無法解析的application log line、第二筆fatal或marker出現在stdout/stderr都讓測試失敗。Same-origin case要求`CONFIG_PUBLIC_HOST_CONFLICT`；invalid Metrics host case要求`CONFIG_METRICS_HOST_INVALID`，兩者都在開listener前拒絕輸入。兩案完成後逐一remove exact container，並用run label確認沒有owned resource。

History assertion不只比較array長度。Smoke保存v1/v2的deployment ID、version number、label、createdAt、isActive，以及site的`activeDeploymentId`；fresh container重啟後逐欄deep-equal。`lifecycle.lastActivityAt`可能因Artifact GET前進，不拿來冒充history equality。

### CI 不發布 image

`.github/workflows/ci.yml` 的 Docker job：

1. Checkout repository，且 `persist-credentials: false`。
2. Setup Node 24 或 26，供 OCI validator與smoke orchestrator使用；不需要host pnpm install。
3. 以固定commit SHA的QEMU與Buildx Actions建立builder，印出Docker Engine、Buildx、Compose versions與daemon native architecture。
4. 執行 `node scripts/docker/platforms.mjs`：Buildx建置`linux/amd64,linux/arm64`本機OCI layout，禁止push，解析manifests確認兩個platform。
5. 執行 `node scripts/docker/smoke.mjs`：另build/load native platform image，再跑Server、invalid config、restart與Caddy journeys；`scripts/docker/cleanup.mjs`在success/failure都驗證state後清理。
6. Job timeout 25分鐘；`always()`執行相同run identity的精確cleanup safeguard。

Workflow 保持 `permissions: contents: read`。沒有 `docker login`、Buildx push、GHCR package permission、image artifact upload或tag release trigger。雙平台OCI layout只存在runner temp目錄；native image只存在runner Docker daemon。是否發布image留待另一次設計處理signing、SBOM、provenance與retention。

### Coverage 要求

- 新增的 config hostname validator、Metrics Server bind 分支與 application composition：branch coverage 100%。
- Server 整體維持既有 coverage gate。
- Dockerfile、Compose、volume persistence、signal wiring與cleanup：由 real container smoke 作 executable gate，不以 coverage 百分比替代。

## 單 replica 與備份限制是部署契約

Compose 只定義一個 Server service instance；固定 host ports也會讓一般 `docker compose up --scale server=2` 發生 port conflict。但這不是分散式互斥保證；兩個 container 同時掛載並寫入同一 `/data` 屬於不支援的部署方式。

`better-sqlite3`、filesystem artifacts 與 `.mutation` lock 是單機一致性設計。多 replica、跨主機 shared filesystem、外部 database、object storage與 rolling update 都不在本輪支援範圍。升級步驟是先備份、正常停止舊 container、build 新 image，再用同一 volume 啟動一個新 container；不能同時啟動新舊版本寫同一 volume。

## 開放問題

無。第一版明確採 local image build，不發布 GHCR；若要發佈預建 image，另開功能決定授權、image signing、SBOM、provenance、multi-architecture testing與舊 tag retention。
