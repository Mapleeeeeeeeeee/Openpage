# Static HTML 發布服務架構

## 架構結論

MVP 採用 Node.js 24.x／26.x、TypeScript、Fastify、React、SQLite 與本機 filesystem，單一程序同時啟動管理服務和內容瀏覽服務。管理網址使用 `http://localhost:3000`，artifact 網址使用 `http://127.0.0.1:3001`。兩者不只 port 不同，host 也不同；日後管理介面加入 host-only cookie 時，使用者上傳的 JavaScript 也讀不到該 cookie。

每次上傳都先寫入隔離的暫存目錄。內容通過驗證後，以同一 filesystem 內的 `rename` 移入不可變的正式目錄，最後在 SQLite transaction 內新增 deployment 並切換 site 的 active deployment。SQLite commit 是內容對瀏覽者生效的時間點；檔案已移入但 transaction 失敗時，服務會刪除該目錄。

HostedAt 不作為程式碼基底。MVP 只沿用它已驗證合適的 domain model：site 與 immutable deployment 分離、active pointer、隔離解壓及錯誤清理。

## 已查證的技術選擇

查證日期：2026-08-14。

| 技術 | 採用範圍 | 版本策略與依據 |
|---|---|---|
| Node.js | 執行兩個 HTTP listener、filesystem I/O | `24.x` 或 `26.x`；不使用仍標為 release candidate 的內建 `node:sqlite` |
| Fastify | 管理 API、artifact HTTP handler、管理前端靜態檔案 | `5.12.x`；官方目前最新 v5 文件為 5.12.x，v5 支援 Node.js 20 以上 |
| `@fastify/multipart` | 串流接收單一上傳檔案 | 鎖定與 Fastify 5 相容的最新 stable；官方文件確認可限制 `fileSize`、`files`、`fields`、`parts`，且超限時會拋 `RequestFileTooLargeError` |
| `better-sqlite3` | metadata repository 與 transaction | `12.10.0`；官方 release 提供 Node.js 24／26 prebuild，transaction API 會在 callback 拋錯時 rollback，並提供 `immediate` 模式 |
| `yauzl` | 逐項解析 ZIP central directory | `3.x` 最新 stable；使用 Promise API、`strictFileNames: true`、預設的 `validateEntrySizes: true` 與逐項 async iterator |
| Zod | 環境設定、API request/response runtime schema | `4.x`；所有外部資料先 `safeParse`，共享 schema 同時產生 TypeScript type |
| React | Dashboard View | `19.x` stable |
| Vite | Dashboard 開發與 build | 鎖定 `8.2.x`；官方目前對 8.2 提供一般修正，minor 版 TypeScript type 可能不相容，因此不使用跨 minor range |
| Vitest | UT、IT 與 coverage | 鎖定和 Vite 8 相容的 stable minor |

外部 API 依據：[Fastify 5 reference](https://fastify.dev/docs/latest/Reference/)、[`@fastify/multipart` README](https://github.com/fastify/fastify-multipart)、[`better-sqlite3` API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md)、[`better-sqlite3` v12.10.0 release](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.10.0)、[`yauzl` README](https://github.com/thejoshwolfe/yauzl)、[Zod 4 basics](https://zod.dev/basics)、[Vite releases](https://vite.dev/releases)、[React `createRoot`](https://react.dev/reference/react-dom/client/createRoot)。

`@fastify/static` 不負責 artifact route。2026-07 公告的 path normalization 漏洞影響 `<=10.1.1`；artifact handler 會自行把已驗證的相對路徑映射到 active deployment。管理前端若採 `@fastify/static`，版本從已修正的 `10.1.2` 起跳。[官方 security advisory](https://github.com/fastify/fastify-static/security/advisories/GHSA-8pvw-jcv7-9cmj)

## Runtime Topology

```mermaid
flowchart LR
    Publisher["發布者瀏覽器"] -->|"http://localhost:3000"| Management["管理 Fastify instance"]
    Viewer["瀏覽者瀏覽器"] -->|"Artifact URL"| Artifact["Artifact Fastify instance"]
    Management --> Controller["Controllers"]
    Controller --> Service["PublishingService"]
    Service --> Repository["SQLite repositories"]
    Service --> Storage["ArtifactStorage"]
    Artifact --> Repository
    Artifact --> Reader["ArtifactReader"]
    Reader --> Storage
    Repository --> Database["SQLite"]
    Storage --> Files["Local filesystem"]
```

兩個 Fastify instance 只共享 application service、read-only query service、repository connection 與設定。Artifact instance 不註冊管理 API、Dashboard、multipart parser 或 CORS。正式內網可把管理服務放在 `publisher.internal`，內容服務放在 `pages.internal`，而管理 cookie 維持 host-only；若日後 private site 需要彼此隔離，再把 artifact URL 改為 `{slug}.pages.internal`，不改 storage 或 deployment model。

本機 network 設定也由 `config.ts` 驗證：

| Environment variable | Default |
|---|---|
| `MANAGEMENT_HOST` | `localhost` |
| `MANAGEMENT_PORT` | `3000` |
| `MANAGEMENT_PUBLIC_URL` | `http://localhost:3000` |
| `ARTIFACT_HOST` | `127.0.0.1` |
| `ARTIFACT_PORT` | `3001` |
| `ARTIFACT_PUBLIC_BASE_URL` | `http://127.0.0.1:3001` |
| `APP_DATA_DIR` | `<workspace>/data` |

`MANAGEMENT_PUBLIC_URL` 與 `ARTIFACT_PUBLIC_BASE_URL` 的 origin 不能相同，host 也不能相同。這項檢查避免日後加上 cookie 時，只靠不同 port 形成表面上的隔離。

## Files to Create or Modify

目前 workspace 沒有 production code。以下均為新檔，`docs/design/`、`docs/explore/` 與本文件不由 implementer 修改。

```text
.
├── package.json
├── pnpm-lock.yaml
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── .env.example
├── .gitignore
├── apps
│   ├── server
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src
│   │       ├── main.ts
│   │       ├── app.ts
│   │       ├── config.ts
│   │       ├── domain
│   │       │   ├── errors.ts
│   │       │   └── models.ts
│   │       ├── controllers
│   │       │   ├── site-controller.ts
│   │       │   └── artifact-controller.ts
│   │       ├── services
│   │       │   ├── publishing-service.ts
│   │       │   └── site-query-service.ts
│   │       ├── repositories
│   │       │   ├── database.ts
│   │       │   ├── migrations.ts
│   │       │   ├── site-repository.ts
│   │       │   └── deployment-repository.ts
│   │       └── storage
│   │           ├── artifact-storage.ts
│   │           ├── artifact-reader.ts
│   │           ├── upload-policy.ts
│   │           └── zip-extractor.ts
│   └── web
│       ├── package.json
│       ├── tsconfig.json
│       ├── vite.config.ts
│       ├── index.html
│       └── src
│           ├── main.tsx
│           ├── app.tsx
│           ├── api/site-api.ts
│           ├── view-models/use-dashboard.ts
│           ├── view-models/use-site-detail.ts
│           ├── views/dashboard-page.tsx
│           ├── views/site-detail-page.tsx
│           ├── components/upload-form.tsx
│           ├── components/version-list.tsx
│           └── styles.css
├── packages
│   └── contracts
│       ├── package.json
│       ├── tsconfig.json
│       └── src
│           ├── index.ts
│           ├── site-contracts.ts
│           └── error-contracts.ts
├── migrations
│   └── 001-initial.sql
├── examples
│   └── welcome
│       └── index.html
├── scripts
│   ├── seed.ts
│   ├── clean-data.ts
│   └── acceptance.sh
└── tests
    ├── fixtures
    ├── integration
    └── unit
```

測試可依責任面在 `tests/unit/` 和 `tests/integration/` 建立對應檔案。不要建立只為重複 production directory 的空 barrel、base class 或 interface 檔。

## Responsibility Map

### Backend 採 MVC 與 Repository Pattern

| Layer | 責任 | 不負責 |
|---|---|---|
| Controller | 解析 HTTP、呼叫 Zod schema、把 domain error 映射成 status/error response、串流 response | transaction、路徑組合、ZIP 規則、業務狀態切換 |
| Service | 建立、發布、rollback、刪除的 use case；協調 repository 與 storage；定義補償清理 | SQL、HTTP、ZIP entry 細節 |
| Repository | prepared statement、row mapping、SQLite transaction 與資料 invariant | filesystem、HTTP response |
| Storage | 暫存、驗證、解壓、promote、刪除、啟動清理；所有實體路徑只在這層出現 | site/deployment 是否存在、active pointer |
| Domain / contracts | domain type、error code、Zod request/response schema | I/O |

`PublishingService` 是寫入流程的唯一入口。Controller 不先寫 DB 再自行操作 filesystem；seed script 也呼叫同一個 service，避免第二套發布 invariant。

### Frontend 採 MVVM

| Layer | 責任 |
|---|---|
| View | 顯示表單、版本、錯誤和 loading state；發出使用者 intent |
| ViewModel | 取得與驗證 API response、持有 request state、防止重複送出、成功後刷新 site state |
| API client | `fetch`、FormData、Zod response parsing、`ApiError` 轉換 |

View 不直接呼叫 `fetch`，也不自行推導 active version。`useDashboard` 管理 list/create/delete，`useSiteDetail` 管理 detail/publish/rollback。

## Interface Design

### Shared HTTP Contracts

所有日期使用 UTC ISO 8601 字串。ID 由 server 以 `crypto.randomUUID()` 產生。Slug 在建立後不可修改，格式固定為 `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`。

```ts
type SourceKind = "html" | "zip";

type DeploymentResponse = {
  id: string;
  versionNumber: number;
  sourceKind: SourceKind;
  sourceFilename: string;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
  isActive: boolean;
};

type SiteSummaryResponse = {
  id: string;
  name: string;
  slug: string;
  artifactUrl: string;
  activeDeploymentId: string;
  createdAt: string;
  updatedAt: string;
};

type SiteDetailResponse = SiteSummaryResponse & {
  deployments: DeploymentResponse[];
};

type ErrorResponse = {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, string | number>;
  };
};
```

Zod schema 是 HTTP boundary 的單一真相來源，TypeScript type 由 `z.infer` 產生，不另寫一份等價 interface。前端對每個 JSON response 執行 schema parse；解析失敗顯示「伺服器回應格式不正確」，並保留原始 error 供開發 log 使用。

### Management API

| Method and path | Input | Success | Errors |
|---|---|---|---|
| `GET /api/sites` | 無 | `200 { sites: SiteSummaryResponse[] }`，依 `updatedAt DESC` | `500` |
| `POST /api/sites` | multipart：`name`、`slug`、單一 `artifact` | `201 SiteDetailResponse` | `400 INVALID_INPUT`、`409 SLUG_CONFLICT`、`413 LIMIT_EXCEEDED`、`422 INVALID_ARTIFACT` |
| `GET /api/sites/:siteId` | UUID path param | `200 SiteDetailResponse`，deployments 依版本新到舊 | `404 SITE_NOT_FOUND` |
| `POST /api/sites/:siteId/deployments` | multipart：單一 `artifact` | `201 SiteDetailResponse` | `404 SITE_NOT_FOUND`、`413 LIMIT_EXCEEDED`、`422 INVALID_ARTIFACT` |
| `POST /api/sites/:siteId/rollback` | JSON `{ deploymentId: string }` | `200 SiteDetailResponse`；已是 active 時回相同狀態 | `404 SITE_NOT_FOUND`、`404 DEPLOYMENT_NOT_FOUND` |
| `DELETE /api/sites/:siteId` | 無 | `204` | `404 SITE_NOT_FOUND` |
| `GET /health` | 無 | `200 { status: "ok" }`；確認程序和 DB query 可用 | `503` |

Multipart controller 使用 `request.parts()` 串流到作業系統的專用暫存目錄。完成 request validation 後，storage 才把檔案準備到 `data/tmp/{operationId}`。Controller 收到第二個檔案、未知欄位或被截斷的 stream 時，會刪除 request 暫存目錄並回 error。此處不使用 `toBuffer()` 或 `attachFieldsToBody`，避免整個 ZIP 進入記憶體，也避免 startup reconciliation 清除仍在接收的 multipart upload。

### Artifact HTTP Contract

| Request | Behavior |
|---|---|
| `GET /s/:slug` | `308` redirect 到 `/s/:slug/`，保證相對資源以 site root 解析 |
| `GET /s/:slug/` | 讀取 active deployment 的 `index.html` |
| `GET /s/:slug/*` | 只讀取同一 active deployment 下通過 path validation 的檔案；以 `/` 結尾時尋找該目錄的 `index.html` |
| `HEAD` | 與 GET 相同 status 和 headers，不傳 body |

不存在的 site、deployment、檔案及不合法 path 統一回 `404`，不洩漏 storage path。Artifact route 沒有 directory listing 或 management SPA fallback。所有成功內容都回 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-cache`。ETag 包含 deployment ID、相對路徑、檔案 size 與 mtime；固定網址切換 active deployment 後不會誤用舊 ETag。

Content-Type 只依 allowlist extension 查表，不採信上傳 MIME。HTML 回 `text/html; charset=utf-8`，CSS、JavaScript、JSON、文字格式也帶 UTF-8；upload policy 會在 promote 前擋下未知 extension。

### Internal Ports

```ts
type PreparedDeployment = {
  operationId: string;
  contentDirectory: string;
  sourceKind: "html" | "zip";
  sourceFilename: string;
  fileCount: number;
  totalBytes: number;
};

interface ArtifactStorage {
  prepareUpload(input: UploadStream): Promise<PreparedDeployment>;
  promote(prepared: PreparedDeployment, siteId: string, deploymentId: string): Promise<void>;
  discard(operationId: string): Promise<void>;
  removeSite(siteId: string): Promise<void>;
  reconcile(referencedDeployments: ReadonlySet<string>): Promise<void>;
}

interface SiteRepository {
  list(): SiteSummary[];
  findDetailById(siteId: string): SiteDetail | null;
  findActiveBySlug(slug: string): ActiveSite | null;
  createWithInitialDeployment(input: CreateSiteRecord): SiteDetail;
  addAndActivateDeployment(input: AddDeploymentRecord): SiteDetail;
  activateDeployment(siteId: string, deploymentId: string, updatedAt: string): SiteDetail | null;
  delete(siteId: string): boolean;
  listReferencedDeploymentKeys(): ReadonlySet<string>;
}
```

`createWithInitialDeployment`、`addAndActivateDeployment` 與 `activateDeployment` 各自包在 `BEGIN IMMEDIATE` transaction。Repository 找不到資料時回 `null` 或 `false`，SQL constraint violation 只轉換已知的 slug/version conflict；其他 `SqliteError` 向上傳播。Service 將已知 domain error 交給 controller，未預期錯誤由 Fastify error handler 記錄 request ID 並回不含 stack 的 `500 INTERNAL_ERROR`。

## SQLite Schema and Transaction Boundary

啟動時先設定：

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 5000;
```

每個程序使用一個 SQLite connection。WAL 允許 artifact read query 與管理寫入共存；`synchronous = FULL` 優先保留 metadata durability。Migration 在 listener 啟動前執行，失敗就終止程序，不提供部分可用服務。

同一個 `APP_DATA_DIR` 的 filesystem 變更由 heartbeat filesystem lock 串行化。Startup 取得 lock 後才讀取 DB referenced deployment keys 並執行 reconciliation；create、system create、publish 與 delete 從 prepare 到 metadata commit 和失敗補償都持有同一把 lock。Rollback 只切換既有 metadata，artifact read 不修改 filesystem，兩者不需取得 lock。

```sql
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  slug TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (
    length(slug) BETWEEN 1 AND 63
    AND slug = lower(slug)
    AND slug NOT GLOB '*[^a-z0-9-]*'
    AND substr(slug, 1, 1) <> '-'
    AND substr(slug, -1, 1) <> '-'
  ),
  active_deployment_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (id, active_deployment_id)
    REFERENCES deployments (site_id, id)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE deployments (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('html', 'zip')),
  source_filename TEXT NOT NULL CHECK (length(source_filename) BETWEEN 1 AND 255),
  file_count INTEGER NOT NULL CHECK (file_count > 0),
  total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
  created_at TEXT NOT NULL,
  UNIQUE (site_id, id),
  UNIQUE (site_id, version_number)
) STRICT;

CREATE INDEX deployments_by_site_and_version
  ON deployments (site_id, version_number DESC);

CREATE INDEX sites_by_updated_at
  ON sites (updated_at DESC);
```

複合 deferred foreign key 保證 active deployment 屬於同一 site，同時允許 transaction 先 insert site、再 insert 第一個 deployment。SQLite 只在 transaction commit 檢查 deferred constraint。[SQLite foreign key documentation](https://www.sqlite.org/foreignkeys.html)

交易邊界如下：

- 建立：filesystem promote 完成後，單一 transaction insert site 與 version 1 deployment。commit 後才可由 slug query 看到。
- 更新：先完成新版 promote；transaction 內讀取 `MAX(version_number) + 1`、insert deployment、更新 `active_deployment_id` 與 `updated_at`。`BEGIN IMMEDIATE` 避免同 site 的並行更新拿到相同版本號。
- Rollback：transaction 先確認 deployment 的 `site_id`，再更新 active pointer。選到目前版本時不新增資料，只回現況。
- 刪除：transaction delete site，deployment 由 foreign key cascade 刪除。commit 後 artifact query 立即回 404，再刪 filesystem site directory；刪除失敗只留下不可路由的 orphan，由啟動 reconciliation 清理。

SQLite transaction 不能和 filesystem 形成共同 transaction。DB active pointer 是唯一的可見性判準，filesystem 失敗則由 service 執行補償清理。

## Filesystem Layout and Atomic Operations

```text
data/
├── db/
│   ├── app.sqlite
│   ├── app.sqlite-wal
│   └── app.sqlite-shm
├── artifacts/
│   └── {siteId}/
│       └── {deploymentId}/
│           └── index.html
├── tmp/
│   └── {operationId}/
│       ├── upload.bin
│       └── content/
└── trash/
```

所有 ID 都由 server 產生，使用者提供的 slug 或 filename 不進入實體路徑。Startup 會確認 `data/tmp` 和 `data/artifacts` 位於同一 filesystem；不符合時終止啟動，因為 promote 依賴 atomic rename。

發布順序：

1. 建立 operation directory，將 multipart stream 寫到 `upload.bin`，檢查實際 byte count。
2. 判斷來源為 `.html` 或 `.zip`；單一 HTML 複製為 `content/index.html`，ZIP 逐項寫入 `content/`。
3. 驗證 root `index.html`、路徑、副檔名、symlink、數量及大小；任何失敗都遞迴刪除整個 operation directory。
4. `fsync` 已寫入的檔案，再把 `content` rename 成 `artifacts/{siteId}/{deploymentId}`。正式 deployment directory 從此不可修改。
5. Repository transaction 寫 metadata 並切換 active pointer。若 transaction 失敗，刪除剛 promote 的 deployment directory。
6. commit 後刪除剩餘 operation directory。清理失敗只記錄 warning，啟動 reconciliation 會處理。

Artifact handler 先由 DB 取得 `(siteId, activeDeploymentId)`，再交給 `ArtifactReader`。Reader 先從 raw request URL 擋下大小寫不分的 `%2f` 與 `%5c`，再對 path 執行一次 percent decode，拒絕 decode error、NUL、反斜線、絕對路徑、空 segment、`.` 與 `..`。接著以 `path.resolve` 確認結果仍位於 deployment root，最後使用 `lstat` 拒絕 symlink，僅串流 regular file。

Rollback 不碰 filesystem。刪除先讓 DB route 消失，再刪 `artifacts/{siteId}`；內容目錄即使暫時殘留，也不能透過 artifact service 存取。

## Upload Security Policy

所有限制由 `config.ts` 的 Zod schema 讀取環境變數，以下是 MVP 預設值：

| Environment variable | Default | Meaning |
|---|---:|---|
| `MAX_UPLOAD_BYTES` | `26214400` | multipart 中單一 `.html` 或 `.zip` 的最大 byte 數 |
| `MAX_EXTRACTED_BYTES` | `104857600` | ZIP 解壓後所有 regular file 的實際 byte 總和 |
| `MAX_FILE_BYTES` | `26214400` | 單一解壓檔案上限 |
| `MAX_ARCHIVE_ENTRIES` | `1000` | ZIP 的 file 與 directory entry 合計上限 |
| `MAX_PATH_BYTES` | `240` | 每個 UTF-8 relative path 上限 |
| `MAX_PATH_DEPTH` | `20` | 最多 path segments |

允許的副檔名以小寫比較，集中定義於 `upload-policy.ts`：

```text
.html .css .js .mjs .json .map .txt .xml .csv .pdf
.png .jpg .jpeg .gif .webp .avif .svg .ico
.woff .woff2 .ttf .otf .wasm .webmanifest
```

Directory entry 不檢查副檔名。Regular file 要有 allowlist extension；dotfile、extensionless file、macOS metadata `__MACOSX/` 與 `.DS_Store` 都拒絕，而不是靜默忽略，確保發布內容與驗證結果完全一致。

ZIP 處理還符合以下 invariant：

- `yauzl.openPromise(path, { strictFileNames: true, validateEntrySizes: true })`，逐一處理 `eachEntry()`，不平行解壓。
- 除 library 的 filename validation 外，再以相同的 path validator 檢查 entry path。
- 檢查 central directory 宣告的 `uncompressedSize`，並在輸出 stream 加 counting transform；任一數值超限立即停止。
- Unix mode 存在時，只接受 regular file 或 directory；拒絕 symbolic link 與其他特殊檔案。
- 拒絕 encrypted entry、無法 decode 的 compression method、重複 normalized path，以及在大小寫不敏感 filesystem 會碰撞的 path。
- 使用 `wx` 建立輸出檔，父目錄只由受驗證 segment 建立，不覆寫既有 path。
- ZIP 根目錄要有 regular file `index.html`，大小寫不同不算入口。

HTML 可以執行 JavaScript，MVP 不修改或 sandbox 內容。安全邊界是不同 origin、無管理 cookie、無 artifact CORS 與內網存取；這符合「上傳者可信」的前提，但不等同於可接收不可信內容。

## Data Flow 對應四條 PM Journey

### Journey 1：建立並分享

1. Dashboard View 把名稱、slug、檔案交給 `useDashboard.createSite`；ViewModel 建立 FormData。
2. Site controller 驗證文字欄位並把 stream 交給 `PublishingService.createSite`。
3. Service 先 `prepareUpload`，產生 site/deployment ID，再 `promote`，最後呼叫 repository 的 create transaction。
4. Controller 回傳包含固定 artifact URL 的 `SiteDetailResponse`；前端 parse schema 後顯示複製按鈕。
5. Artifact controller 以 slug 查 active deployment，Reader 串流 `index.html` 及相對資源。

### Journey 2：更新且網址不變

1. `useSiteDetail.publish` 把新檔送到既有 site endpoint。
2. Storage 建立另一個 immutable deployment；repository transaction 分配下一個 version number 並更新 active pointer。
3. API 回傳完整版本清單，ViewModel 以 response 取代現有 state。
4. 瀏覽者重新整理相同 `/s/{slug}/`；新的 DB pointer 讓 Reader 讀取新版目錄，`no-cache` 迫使瀏覽器 revalidate。

### Journey 3：Rollback

1. View 把選定 deployment ID 交給 ViewModel，送出 JSON request。
2. Service 要求 repository 確認該 deployment 屬於 site，transaction 只切換 active pointer。
3. 回應中的 `isActive` 由 repository query 比較 `sites.active_deployment_id` 產生；View 不自行改標記。
4. 固定網址下一次 request 解析到舊 deployment directory，其他版本仍保持不變。

### Journey 4：刪除

1. Dashboard 只有在使用者完成確認後才呼叫 `useDashboard.deleteSite`。
2. Repository transaction 刪除 site 與 deployment metadata；從 commit 起 artifact route 回 404。
3. Service 刪除 site directory。失敗時記錄可追蹤的 orphan key，但不把已成功的 metadata delete 回報成失敗。
4. ViewModel 從 list state 移除該項目；原固定網址不再提供內容。

## Error Semantics

| Code | Status | Trigger |
|---|---:|---|
| `INVALID_INPUT` | 400 | name、slug、UUID、multipart 欄位不合法 |
| `SLUG_CONFLICT` | 409 | case-insensitive slug unique constraint |
| `SITE_NOT_FOUND` | 404 | 管理 API 指定 site 不存在 |
| `DEPLOYMENT_NOT_FOUND` | 404 | rollback deployment 不存在或屬於別的 site |
| `LIMIT_EXCEEDED` | 413 | upload、單檔、總量、entry、path limit 任一超限 |
| `INVALID_ARTIFACT` | 422 | 格式、entry path、副檔名、symlink、encryption 或 root index 不合法 |
| `INTERNAL_ERROR` | 500 | 未預期 database/filesystem/programming error |

Domain error 是具名 class，controller 只捕獲這些 class。`SqliteError`、`ENOENT` 等只在能轉換成明確 domain 結果的 repository/storage 邊界捕獲；其他錯誤向上傳播。Artifact route 對讀取當下的 `ENOENT` 回 404，因為 PM 已定義 metadata 存在但檔案遺失時不改 active pointer。

## Startup, Seed, Shutdown and Cleanup

`pnpm dev` 先 build contracts，再平行啟動 Vite 與 server watch。開發時 management Fastify 將非 `/api` request proxy 到 Vite；`pnpm build && pnpm start` 則由 management instance 提供 `apps/web/dist`。

Server startup 固定依序執行：

1. Parse config，確認兩個 port 不同、limits 為正數、data subdirectories 位於同一 filesystem。
2. 建立 data directory，開 SQLite，設定 PRAGMA，執行 migration 與 `foreign_key_check`。
3. 取得 `APP_DATA_DIR` filesystem lock；在 lock 內讀取 DB referenced deployment keys，再刪除 `data/tmp` 內的未完成 operation、artifacts orphan 和 trash。
4. 先啟動 artifact listener，再啟動 management listener；任一失敗就關閉另一個 listener 和 DB。

`pnpm seed` 經 `PublishingService` idempotently 建立 slug `welcome`。已存在時不覆寫，並輸出既有 URL。Seed 不在一般 startup 自動執行，避免正式環境出現範例內容。

收到 `SIGINT` 或 `SIGTERM` 時，依序停止接收 management request、停止 artifact listener、等待 Fastify in-flight request 結束、關閉 DB。多個程序共用 data directory 時，發布、刪除與 startup reconciliation 會透過同一把 filesystem lock 排隊；各程序仍需使用不衝突的 listener port。

`pnpm clean:data -- --yes` 只供本機重置。Script 先以 `realpath` 驗證目標等於設定的 `APP_DATA_DIR`、目標不是 workspace root、home 或 `/`，缺少 `--yes` 時只顯示將刪除的絕對路徑並退出。Package script 不放無條件 `rm -rf`。

## Build Sequence

每項是一個可獨立驗收的責任面；同一時間只有 owner 可以修改列出的檔案。UT 跟著所屬責任面交付，不另派一個 agent 事後補測試。

1. **Workspace and contracts**：建立 root/pnpm/TypeScript 設定與 `packages/contracts`。交付物是可 build 的共享 HTTP schema package；這項工作不建立 server 或 UI。
2. **Database repository**：建立 migration、database bootstrap、兩個 repository 和 repository IT。交付物是用真實 temporary SQLite 驗證 create/update/rollback/delete transaction 的 persistence module。
3. **Artifact storage**：建立 upload policy、ZIP extractor、storage、reader 及其 UT/IT。交付物是能把 HTML/ZIP prepare、promote、read、remove、reconcile 的 filesystem module；不讀 SQLite。
4. **Publishing services**：建立 domain models/errors、`PublishingService`、`SiteQueryService` 和 service UT。交付物是透過 repository/storage ports 完成四個 use case 的 application layer。
5. **Management API**：建立 site controller、error handler、multipart handling 與 Fastify inject IT。交付物是表格所列全部 `/api` contract；不建立 artifact listener。
6. **Artifact server**：建立 artifact controller 與 artifact Fastify instance IT。交付物是固定 URL、relative asset、HEAD、cache/header、404 path behavior。
7. **Frontend ViewModels**：建立 API client、`useDashboard`、`useSiteDetail` 及 hook tests。交付物是已驗證 response schema 和完整 async state transition；不寫頁面樣式。
8. **Frontend Views**：建立 Dashboard、detail、upload/version components 與 CSS。交付物是可走完建立、更新、rollback、複製 URL、刪除確認的 React UI。
9. **Runtime composition and operations**：建立 `app.ts`、`main.ts`、Vite/static composition、env example、seed、clean script。交付物是 `pnpm dev`、`pnpm build`、`pnpm start` 可用且 restart 保留資料。
10. **Journey integration and curl acceptance**：建立跨 API、DB、filesystem、artifact listener 的 Journey IT 與 `scripts/acceptance.sh`。交付物是四條 PM Journey 的 causal chain 和真實 server acceptance 都通過。

依賴關係：1 完成後，2 與 3 可平行；4 依賴 2、3；5 與 6 依賴 4；7 可在 5 contract 穩定後進行，8 依賴 7；9 等 5、6、8；10 最後執行。

## Test Strategy

### Developer Tests

UT 不使用 DB、filesystem、HTTP 或 network：

- Slug、設定、artifact URL、entry path、symlink mode、extension、size/count policy 的 boundary table。
- Publishing service 用 in-memory fake port 驗證 observable state：成功後 active deployment、失敗後舊 active 不變、rollback 不新增 deployment、delete 後 query 不存在。不要只 assert fake method call count。
- ViewModel 驗證 loading/success/error state、重複送出保護及 malformed response；expected value 來自 shared contract 和 PM behavior。

IT 使用真實 temporary SQLite file、temporary filesystem、真實 ZIP bytes、Fastify `inject` 或綁定 ephemeral port：

- Repository transaction、deferred foreign key、case-insensitive slug、並行 version allocation。
- HTML 與含 nested relative assets 的 ZIP 從 multipart 到 artifact GET 的完整 causal chain。
- ZIP traversal、absolute path、backslash、symlink、duplicate normalized path、disallowed extension、encrypted/unsupported entry、每個 limit 的邊界值。
- Promote 後 DB transaction 失敗會補償刪除；DB delete 後 filesystem cleanup 失敗會在 restart reconciliation 清除。
- 關閉並重建 app 後，site、active version、history 和 artifact URL 仍可用。
- 四條 Journey 各一個 intent-driven IT；同一測試把前一步 response 的 ID/URL 帶入下一步，不拆成互不相干的 endpoint 測試。

只有以下 boundary 可以使用 fake：service 的 repository/storage port、前端的 HTTP transport。SQLite、filesystem、ZIP parser、multipart parser 與 artifact HTTP response 都至少有一組真實 integration test。每個 case 自建並清理 temporary fixture，不依賴 workspace 的 `data/`、seed row、wall clock 或執行順序；clock 和 ID generator 由 composition root 注入。

Coverage gate 對 statements、branches、functions、lines 分別設定：

- 核心模組 `services/`、`repositories/`、`storage/`：每項至少 90%。
- 全部 server、contracts 與 web ViewModel：每項至少 80%。
- 純 View styling、generated build output、migration SQL 不為了數字寫低價值測試。

不在架構文件預寫 QA 黑箱案例。QA 階段只讀 PM 文件，獨立從使用者入口驗證 Journey 與探索情境。

### Backend Curl Acceptance

`scripts/acceptance.sh` 對 `pnpm start` 啟動的真實 listener 執行，不使用 Fastify inject。Script 自建 temporary HTML/ZIP fixture，並依序驗證：

1. `POST /api/sites` 建立 HTML site，擷取 `id`、version 1 ID 與 `artifactUrl`，用 curl GET URL 比對 v1 marker。
2. 上傳含 `index.html` 與 `assets/logo.svg` 的 ZIP，確認 API 回 version 2、固定 URL 完全相同、HTML 與 relative asset 都回 200，頁面 marker 已變成 v2。
3. `POST /api/sites/{id}/rollback` 傳 version 1 ID，確認同一 URL 回 v1 marker，detail 仍列出兩個版本且只有 version 1 是 active。
4. `DELETE /api/sites/{id}`，確認 API 回 204、artifact URL 回 404、list 不再包含 site。
5. 另送一個含 `../escape.html` 的 ZIP，確認回 422，workspace 與 data root 外沒有新增檔案。

Acceptance script 任一步 status、JSON contract、response body 或 filesystem assertion不符就以 non-zero exit。它只驗證 backend 真實行為，不取代後續瀏覽器 QA。

## Architecture Acceptance Criteria

- 四條 PM Journey 都有明確 HTTP contract、service owner、transaction boundary 與 integration test causal chain。
- 新 deployment 在驗證及 promote 完成前不會出現在 DB；DB commit 前不會成為 artifact route 的 active 內容。
- Rollback 只切換 pointer，歷史 deployment 不變；delete commit 後固定 URL 立即失效。
- Artifact storage 不使用 slug 或原始 filename 當路徑，ZIP path、symlink、allowlist 及全部 limits 都在寫檔前或串流途中執行。
- 管理與 artifact 使用不同 host；瀏覽器不會把 host-only management cookie 傳到 artifact，兩邊也不啟用 CORS。
- Server restart 後資料可用，tmp/orphan 可清理，缺少 active 檔案時回 404 而不靜默更改 metadata。
- `pnpm test`、coverage gate、`pnpm build` 與真實 curl acceptance 全部通過後，MVP 才算完成。
