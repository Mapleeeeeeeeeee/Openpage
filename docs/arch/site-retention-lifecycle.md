# Site 保留與自動清除架構

## 架構結論

Retention 是 Site aggregate 的一部分，但不把欄位直接加進現有 `sites` table。Migration 新增一對一的 `site_retention` table，由 `site_id` cascade 關聯 `sites`。這樣不必重建目前由 `sites.active_deployment_id` 與 `deployments` 形成的 deferred circular foreign key，也能用同一個 SQLite transaction 建立 Site、切換 deployment 與更新 activity。

每次成功的 artifact GET 或 HEAD 都在回應前執行一次 atomic SQLite activity update，不做記憶體 debounce。單機 MVP 的寫入量尚未證明需要 coalescing；先保證程序 crash、排程交錯及使用者看到的 `expiresAt` 都反映最近一次成功存取。若日後量測顯示 SQLite writer 是瓶頸，再另行設計 durable high-watermark；不能只把最後時間留在記憶體。

排程器在 listener 啟動前先 sweep 一次，之後依固定 interval 非重疊執行。Active 到 Expired、restore、permanent purge 與 artifact activity 都用 conditional transaction 決定結果：先成功提交的操作改變 predicate，後取得 write lock 的操作依最新狀態失敗或跳過。Restore、publish、rollback、設定變更、manual delete 與 purge 另外沿用 `DataMutationCoordinator`，避免 filesystem cleanup、startup reconciliation 與 metadata mutation 互相穿插。

Grace deadline 由 `purgeAfter` 本身決定，不依賴 scheduler 是否準時執行。Restore transaction 必須滿足 `purge_after > restoredAt`；deadline 相等或已經超過時，對外與不存在相同地回 404，row/files 留在 Expired 等下一輪 sweep 清除。

永久刪除沿用現有順序：先從 DB 刪除 Site 與 deployments，讓 URL 立即失效，再 idempotently 呼叫 `ArtifactStorage.removeSite(siteId)`。清理失敗只留下無法經由 HTTP 路由的 orphan；startup reconciliation 依 DB references 再清除，不新增 tombstone 或第二套刪除 state machine。

本功能不實作 AuthN/AuthZ。現階段 Management API 與 Dashboard 仍沿用目前「能進管理服務的人可看到及操作全部一般 Site」的行為，文件中的 Owner 表示未來授權後的管理者。後續驗證使用 Microsoft Entra access token 的 scopes/app roles，授權採 global `User`/`Admin` RBAC 加 resource owner；需要指定分享對象時才增加 ACL grants。JWT 不保存 per-site ACL。本次不先加假的 `owner_id`、principal 或 permissive `AuthorizationPort`。

## Files

### 新增

```text
migrations/003-site-retention.sql
apps/server/src/domain/site-retention.ts
apps/server/src/services/artifact-access-service.ts
apps/server/src/services/site-retention-service.ts
apps/server/src/services/retention-scheduler.ts
apps/server/src/services/artifact-access-service.test.ts
apps/server/src/services/site-retention-service.test.ts
apps/server/src/services/retention-scheduler.test.ts
apps/server/test/integration/retention-journeys.test.ts
apps/server/test/integration/retention-concurrency.test.ts
```

### 修改

```text
.env.example
packages/contracts/src/site-contracts.ts
packages/contracts/src/error-contracts.ts
packages/contracts/src/index.ts
packages/contracts/test/site-contracts.test.ts
packages/contracts/test/error-contracts.test.ts
apps/server/src/config.ts
apps/server/src/config.test.ts
apps/server/src/domain/errors.ts
apps/server/src/domain/models.ts
apps/server/src/repositories/site-repository.ts
apps/server/test/repositories/site-repository.test.ts
apps/server/src/services/publishing-service.ts
apps/server/src/services/publishing-service.test.ts
apps/server/src/services/site-query-service.ts
apps/server/src/controllers/artifact-controller.ts
apps/server/test/controllers/artifact-controller.test.ts
apps/server/src/controllers/site-controller.ts
apps/server/src/controllers/site-controller.test.ts
apps/server/src/app.ts
apps/server/src/app.test.ts
apps/web/src/api/site-api.ts
apps/web/src/api/site-api.test.ts
apps/web/src/view-models/use-dashboard.ts
apps/web/src/view-models/use-dashboard.test.ts
apps/web/src/view-models/use-site-detail.ts
apps/web/src/view-models/use-site-detail.test.ts
apps/web/src/views/dashboard-page.tsx
apps/web/src/views/dashboard-page.test.tsx
apps/web/src/views/site-detail-page.tsx
apps/web/src/views/site-detail-page.test.tsx
apps/web/src/styles.css
apps/web/src/test-fixtures.ts
```

現有 `ArtifactReader`、ZIP/upload policy、deployment schema、artifact directory layout 與 Management/Artifact origin 隔離不變。Implementer 不修改 `docs/design/site-retention-lifecycle.md`、其他 `docs/arch/`、authentication、CLI、notification 或 backup 相關檔案。

## Responsibility Map

| 元件                    | 責任                                                                                                         | 不負責                                               |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Shared contracts        | Retention request、lifecycle response、error code 的 Zod schema 與 inferred type                             | DB row、日期計算、UI 文案                            |
| `site-retention.ts`     | 3 天 grace constant、以 UTC clock 計算 expiry/purge timestamp、retention domain type                         | DB、timer、HTTP                                      |
| `SqliteSiteRepository`  | Site 與 retention row mapping；create/publish/rollback/touch/expire/restore/purge 的 conditional transaction | filesystem cleanup、timer、HTTP response             |
| `ArtifactAccessService` | 依序找 active candidate、確認實體檔案存在、記錄 activity；任一步失敗就不提供內容                             | route parsing、header、streaming、AuthZ policy       |
| `SiteRetentionService`  | 修改 policy、restore、執行一次 sweep；協調 repository、storage、mutation coordinator                         | 自己建立 timer、UI countdown、通知                   |
| `RetentionScheduler`    | startup sweep、periodic non-overlap、stop 並等待 in-flight sweep                                             | lifecycle SQL、filesystem deletion                   |
| `PublishingService`     | create/publish/rollback/delete 時維持 retention invariant，所有 mutation 經 coordinator                      | artifact read activity、排程                         |
| Artifact controller     | 解析 raw artifact path、redirect/headers/GET/HEAD、統一 404                                                  | 直接查 repository 或自行寫 activity                  |
| Site controller         | 驗證 PATCH/restore request，把 domain error 映射 HTTP                                                        | lifecycle state transition、SQL                      |
| Query service           | 把 repository aggregate 映射成 shared response                                                               | 自行推算或改寫 lifecycle                             |
| Web API client          | 呼叫新 endpoint 並 parse shared response schema                                                              | 畫面 state、權限判斷                                 |
| ViewModel               | async request ownership、單一 mutation pending state、成功後以 API response 取代 Site state                  | 複製一份可由 response 推導的 expired/forever boolean |
| View                    | 顯示 retention/lifecycle、expired recovery UI 與適用操作                                                     | `fetch`、自行假設 Owner/AuthZ                        |

`ArtifactReader` 維持純 filesystem boundary。它只回答指定 `(siteId, deploymentId, rawPath)` 是否可安全讀取；它不知道 lifecycle，也不更新 DB。

## Shared Contracts

日期使用 UTC ISO 8601 字串。Request object 使用 strict discriminated union，避免 `{ mode: "forever", days: 14 }` 這類語意矛盾的 payload 被 Zod strip 後誤收。

```ts
const retentionPolicySchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("finite"),
      days: z.number().int().min(1).max(365),
    })
    .strict(),
  z.object({ mode: z.literal("forever") }).strict(),
]);

const activeLifecycleSchema = z.object({
  status: z.literal("active"),
  lastActivityAt: utcDateTimeSchema,
  expiresAt: utcDateTimeSchema.nullable(),
});

const expiredLifecycleSchema = z.object({
  status: z.literal("expired"),
  lastActivityAt: utcDateTimeSchema,
  expiredAt: utcDateTimeSchema,
  purgeAfter: utcDateTimeSchema,
});

const siteLifecycleSchema = z.discriminatedUnion("status", [
  activeLifecycleSchema,
  expiredLifecycleSchema,
]);

const updateRetentionRequestSchema = retentionPolicySchema;
```

`SiteSummaryResponse` 與 `SiteDetailResponse` 都新增：

```ts
type SiteRetentionFields = {
  retention: { mode: "finite"; days: number } | { mode: "forever" };
  lifecycle:
    | {
        status: "active";
        lastActivityAt: string;
        expiresAt: string | null;
      }
    | {
        status: "expired";
        lastActivityAt: string;
        expiredAt: string;
        purgeAfter: string;
      };
};
```

Forever Site 的 `expiresAt` 固定為 `null`。Expired response 不再另外回傳 `expiresAt`，避免 UI 同時呈現「原本何時到期」與「何時永久刪除」兩個相似但用途不同的 deadline。

## Management API

| Method and path                      | Input                         | Success                                                                            | Errors                                                                                     |
| ------------------------------------ | ----------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `PATCH /api/sites/:siteId/retention` | strict `RetentionPolicy` JSON | `200 SiteDetailResponse`；修改時間成為 activity                                    | `400 INVALID_INPUT`、`404 SITE_NOT_FOUND`、`409 SITE_EXPIRED`、`409 SYSTEM_SITE_IMMUTABLE` |
| `POST /api/sites/:siteId/restore`    | 無 body                       | `200 SiteDetailResponse`；僅限 `now < purgeAfter`，沿用 current deployment 與 slug | `404 SITE_NOT_FOUND`、`409 SITE_NOT_EXPIRED`、`409 SYSTEM_SITE_IMMUTABLE`                  |

既有 endpoint 的新增規則：

- `POST /api/sites` 建立一般 Site時，request未指定retention便採用config的預設值；目前預設為forever。
- `GET /api/sites` 與 `GET /api/sites/:siteId` 同時列出 Active 與 Expired Site，並回 retention/lifecycle。
- Expired Site 呼叫 publish 或 rollback 回 `409 SITE_EXPIRED`；這些操作不能隱式恢復。
- Expired Site 仍可 manual delete。
- System Demo 的 retention patch、restore 與 manual delete 回 `409 SYSTEM_SITE_IMMUTABLE`。既有 seed 更新 System Demo deployment 的流程維持可用。
- Restore 僅在 request timestamp 嚴格早於 `purgeAfter` 時成功。當 `now >= purgeAfter`，即使 scheduler 尚未執行、row/files 仍存在，也回 `404 SITE_NOT_FOUND` 且不改資料；後續 sweep 負責 purge。Equality 也視為 grace 已結束。

管理 API 的 `404`/`409` 是已進入 Management origin 的產品錯誤。Artifact origin 則對 missing、expired、未來的 private denial 與已刪除 Site 使用相同的空 body `404`。

## SQLite Schema

`003-site-retention.sql` 新增：

```sql
CREATE TABLE site_retention (
  site_id TEXT PRIMARY KEY REFERENCES sites (id) ON DELETE CASCADE,
  retention_days INTEGER
    CHECK (retention_days IS NULL OR retention_days BETWEEN 1 AND 365),
  lifecycle_status TEXT NOT NULL
    CHECK (lifecycle_status IN ('active', 'expired')),
  last_activity_at TEXT NOT NULL,
  expires_at TEXT,
  expired_at TEXT,
  purge_after TEXT,
  CHECK (
    (
      lifecycle_status = 'active'
      AND expired_at IS NULL
      AND purge_after IS NULL
      AND (
        (retention_days IS NULL AND expires_at IS NULL)
        OR (retention_days IS NOT NULL AND expires_at IS NOT NULL)
      )
    )
    OR
    (
      lifecycle_status = 'expired'
      AND retention_days IS NOT NULL
      AND expires_at IS NOT NULL
      AND expired_at IS NOT NULL
      AND purge_after IS NOT NULL
    )
  ),
  CHECK (expired_at IS NULL OR purge_after > expired_at)
) STRICT;

CREATE INDEX site_retention_due_expiry
  ON site_retention (expires_at, site_id)
  WHERE lifecycle_status = 'active' AND retention_days IS NOT NULL;

CREATE INDEX site_retention_due_purge
  ON site_retention (purge_after, site_id)
  WHERE lifecycle_status = 'expired';
```

Timestamps 由 application 以同一個 injected clock 產生，不由各 SQL statement 分別讀 wall clock。所有新寫入的 `expires_at` 等於 activity timestamp 加完整 `retention_days`；`purge_after` 等於真正轉為 Expired 的 timestamp 加固定 3 天。

Migration backfill 規則：

- 同一個 migration transaction 先擷取一次 UTC migration timestamp。
- `sites.is_system = 1` 寫成 Active + forever，`expires_at = NULL`。
- 其他 legacy Site 寫成 Active + 14 天，`last_activity_at` 使用 migration timestamp，`expires_at` 使用該 timestamp 加 14 天。
- 不以舊 `sites.updated_at` 回推，避免 upgrade 完成後立即把既有資料判為 Expired。
- Migration 完成後每個 `sites.id` 恰有一筆 retention row；repository 的 inner join 若遇到缺 row 視為資料 invariant error，不靜默補 default。

SQLite 無法用同 table `CHECK` 讀 `sites.is_system`。System Demo forever 由 create transaction、migration backfill、system mutation guard，以及 sweep/purge query 的 `sites.is_system = 0` 四層保證，不增加難以維護的 cross-table trigger。

`sites.updated_at` 保留「內容或設定被修改」的原語意。Artifact read 只寫 `site_retention.last_activity_at`/`expires_at`，因此熱門 Site 不會一直浮到 Dashboard 的「最近更新」排序頂端。Retention policy update、publish、rollback、restore 是管理 mutation，會同時更新 `sites.updated_at` 與 retention activity。

## Repository Interface and Transaction Results

Retention row 與 Site row 一起 map 成 aggregate：

```ts
type RetentionPolicy = { mode: "finite"; days: number } | { mode: "forever" };

type SiteLifecycle =
  | { status: "active"; lastActivityAt: string; expiresAt: string | null }
  | {
      status: "expired";
      lastActivityAt: string;
      expiredAt: string;
      purgeAfter: string;
    };

type ArtifactCandidate = {
  siteId: string;
  activeDeploymentId: string;
};

type ActiveMutationResult =
  | { kind: "updated"; site: SiteDetail }
  | { kind: "missing" }
  | { kind: "expired" };
```

`SiteRepository` 擴充以下 synchronous methods；每個 write method 內部使用 `BEGIN IMMEDIATE`：

```ts
interface SiteRepository {
  findArtifactCandidateBySlug(slug: string): ArtifactCandidate | null;
  recordArtifactAccess(input: {
    siteId: string;
    expectedDeploymentId: string;
    accessedAt: string;
  }): boolean;

  updateRetention(input: {
    siteId: string;
    policy: RetentionPolicy;
    activityAt: string;
  }): ActiveMutationResult | { kind: "system" };

  restore(
    siteId: string,
    restoredAt: string,
  ):
    | { kind: "restored"; site: SiteDetail }
    | { kind: "missing" }
    | { kind: "graceElapsed" }
    | { kind: "active" }
    | { kind: "system" };

  expireDueSites(expiredAt: string, purgeAfter: string): number;
  listDuePurgeCandidates(now: string): ReadonlyArray<{
    siteId: string;
    expectedPurgeAfter: string;
  }>;
  deleteExpiredIfDue(input: {
    siteId: string;
    expectedPurgeAfter: string;
    now: string;
  }): boolean;
}
```

既有 methods 的調整：

- `createWithInitialDeployment` 在建立 Site/deployment 的同一 transaction insert retention row。一般 Site 使用設定的 default policy（未設定時為 forever）；System Site 使用 forever。
- `addAndActivateDeployment` 與 `activateDeployment` 只更新 Active Site，並在同一 transaction 更新 `updated_at`、`last_activity_at` 與下一個 `expires_at`。它們回 `ActiveMutationResult`，讓 service 區分 missing 與 expired。
- `delete` 回傳 missing/system/deleted 的 discriminated result；Expired 一般 Site 仍可刪除。
- 所有 list/detail query inner join retention row，response 不接受 optional retention。

`recordArtifactAccess` 的 transaction 重新讀取當下 policy，不採用 controller 先前看到的 retention days；若 Site 仍 Active 且 `sites.active_deployment_id` 仍等於 `expectedDeploymentId`，以 `max(last_activity_at, accessedAt)` 保持 timestamp 單調，再以這個結果和 transaction 內的最新 policy 計算 `expires_at`。若 lifecycle 已 Expired、Site 已刪除或 active deployment 已切換則回 `false`。這個 expected deployment check 也避免 publish 與 read 交錯時送出已不再 active 的舊版本。

`expireDueSites` 只更新 join 到 `sites.is_system = 0`、Active、finite 且 `expires_at <= expiredAt` 的 row。`deleteExpiredIfDue` 再次檢查 status、`purge_after = expectedPurgeAfter`、`purge_after <= now` 與非 system，不能只依先前列出的 candidate 無條件 delete。

`restore` 在同一個 conditional transaction 內要求 `lifecycle_status = 'expired' AND purge_after > restoredAt`。不存在的 row 回 `missing`；Expired 但 `purge_after <= restoredAt` 回 `graceElapsed`，row、deployment pointer 與 files 維持不變；Active 與 System 各回明確 result。Service 對外把 `missing` 和 `graceElapsed` 都映射為 `SITE_NOT_FOUND`，避免 scheduler interval 造成 deadline 過後仍可復活的窗口。

## Artifact Access and Concurrency

目前 `/s/:slug` 無條件回 308，會讓不存在與 Expired slug 看起來存在。改為兩條 route 都經 `ArtifactAccessService`：

```mermaid
sequenceDiagram
    participant V as Viewer
    participant C as Artifact controller
    participant A as ArtifactAccessService
    participant R as SiteRepository
    participant F as ArtifactReader

    V->>C: Artifact GET 或 HEAD
    C->>A: resolve(slug, rawPath)
    A->>R: findArtifactCandidateBySlug
    R-->>A: Active candidate 或 null
    A->>F: read(siteId, deploymentId, rawPath)
    F-->>A: ReadArtifact 或 null
    A->>R: recordArtifactAccess(expectedDeploymentId, now)
    R-->>A: active deployment 仍相同？
    A-->>C: ReadArtifact 或 null
    C-->>V: 200/308，否則統一 404
```

`/s/:slug` 用 empty raw path probe root `index.html`。只有 Reader 找到有效 root file，且 activity transaction 成功，controller 才回 `308 /s/:slug/`；HEAD 使用相同判斷且不含 body。`/s/:slug/*` 也先完成 activity transaction，再設定 headers 和開 stream。不存在的 slug/path、Reader validation failure、Expired Site、active deployment 已切換及未來的 private denial 都不寫 activity。

Artifact access 不取得 filesystem mutation lock。它在 read probe 後用 `BEGIN IMMEDIATE` 與 expiry transaction 排序：

- Access 先 commit：`expires_at` 被推到未來，隨後的 expiry predicate 不成立，request 正常成功。
- Expiry 先 commit：access 看到 Expired，activity update 回 false，controller 回 404 且不開 stream。
- Purge 在 read probe 和 touch 之間刪除：touch 找不到 row，controller 回 404。
- Publish 在 read probe 和 touch 之間切換 active deployment：expected deployment 不符，controller 回 404；下一次 request 會讀新版。
- 多個 assets 同時完成：每個成功 request 都以 monotonic timestamp 更新，較晚取得 DB lock 但帶較舊 timestamp 的 request 不會把 activity 倒退。

只有已經完成 file resolution 並成功更新/確認 activity 的 request 才叫「成功存取」。因此 scheduler 在 file probe 尚未完成時先把 Site 設為 Expired，該 request 最終是 404，不構成被忽略的成功 access。

`expires_at` 是「可被 sweep 判為 Expired」的時間，不是 request path 另外計算的虛擬狀態。Site 在 scheduler transaction commit 前仍是 Active；到期時間後才抵達、但先於 sweep 完成 activity transaction 的有效 request 可以重新推遲到期。這是 access 與 expiry 競爭時「先 commit 者生效」的直接結果，避免 scheduler interval 邊界丟掉真實使用。

## Retention Service and Scheduler

`SiteRetentionService.updatePolicy` 與 `restore` 都包在 `DataMutationCoordinator.runExclusive`。它們把 repository result 映射成 `SITE_NOT_FOUND`、`SITE_EXPIRED`、`SITE_NOT_EXPIRED` 或 `SYSTEM_SITE_IMMUTABLE`，其中 restore 的 `graceElapsed` 與 `missing` 使用相同 404；成功時交給 `SiteQueryService.mapDetail`。

一次 sweep 的順序：

1. 取得 injected clock 的單一 `now`，計算 `purgeAfter = now + 3 days`。
2. 在 coordinator 內呼叫 `expireDueSites(now, purgeAfter)`。
3. 以同一個 `now` 列出 due purge candidates。
4. 每個 candidate 呼叫 CAS `deleteExpiredIfDue`；成功後才呼叫 idempotent `storage.removeSite(siteId)`。
5. `removeSite` 失敗記錄 structured warning，Site metadata 已刪且 URL 維持 404。現有 startup reconciliation 下次啟動會依 DB reference 清掉 orphan。

Expiration 只改 DB，不刪檔；單一 transaction 失敗時 row 保持 Active。Purge 的 DB-first 順序與現有 manual delete 相同，不嘗試把 SQLite 與 filesystem 包成不存在的 distributed transaction。

Scheduler interface：

```ts
interface SchedulerTimer {
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
}

class RetentionScheduler {
  start(): Promise<void>; // 先 await startup sweep，再建立 interval
  stop(): Promise<void>; // clear interval，await in-flight sweep
}
```

Interval callback 若上一輪仍在執行就不開第二輪；不排隊累積 missed ticks。Sweep error 由 logger 記錄，程序保持運作，下一個 interval 再試。`start()` 的首次 sweep 若失敗則 startup fail-fast，不啟動 listener，因為服務不能在未知 lifecycle 狀態下開始提供 artifacts。

## Configuration and Runtime Composition

新增集中設定：

| Environment variable               | Default | Validation                   |
| ---------------------------------- | ------: | ---------------------------- |
| `DEFAULT_SITE_RETENTION_DAYS`      |    `-1` | `-1`，或integer 1–365        |
| `RETENTION_SWEEP_INTERVAL_SECONDS` |    `60` | positive integer，最大 86400 |

3 天 grace 是已確認的產品規則，定義在 `site-retention.ts`，不增加 optional environment variable。兩個新 env 若存在但空白、非整數或超出範圍，`loadConfig` 在開 DB 前直接失敗；未提供時使用表中明確 default。

`createApplicationResources` 建立 repository、storage、query/publishing/retention services，但不自行開 timer，讓 seed scripts 不會在短命程序留下 interval。`createApplication` 組合 `ArtifactAccessService` 與 `RetentionScheduler`。

Runtime 順序：

1. Load/validate config。
2. Migration、foreign key check 與 startup storage reconciliation。
3. 建立兩個 Fastify instance。
4. `application.start()` 先 `await retentionScheduler.start()`，首次 sweep 成功後才 listen artifact 與 management ports。
5. Listener 啟動失敗時先 stop scheduler，再關 listeners 與 DB。
6. `application.close()` 先 stop/await scheduler，再停止 listeners，等待 in-flight request，最後 close DB。

這個順序避免 timer 在 DB close 後繼續執行。Fastify close 等待已接受 request，所以 in-flight artifact touch 仍能在 DB 關閉前完成。

## Web MVVM Changes

Dashboard card 顯示 finite days、last activity 與預計到期時間；forever 顯示「永不過期」。Expired card 顯示永久刪除時間與剩餘恢復時間，移除「開啟內容」動作；只有 current time 嚴格早於 `purgeAfter` 才提供「恢復」。Deadline 已到但 sweep 尚未執行時顯示「等待永久刪除」，不提供 restore。它仍可進 detail 及 manual delete。System Demo 保留目前單一精簡入口，不顯示 retention controls。

Detail page：

- Active 一般 Site 顯示 retention selector（1–365 或 forever）、last activity、expiry；保留 share、publish、rollback、delete。
- Expired Site 顯示 recovery panel、`purgeAfter` 與 delete；只有 `now < purgeAfter` 才 render restore。不 render share URL、ArtifactActions、upload form 或 rollback button。
- System Demo 不走一般 detail management flow；即使直接取得 detail，也不 render retention mutation 或 delete。

ViewModel 不把 `isExpired`、`isForever` 或 `expiresAt` 複製進 React state。它們直接由 `site.lifecycle`/`site.retention` 在 render 推導。Detail mutation 用單一 discriminated pending value，例如 `null | { kind: "publish" } | { kind: "rollback"; deploymentId } | { kind: "retention" } | { kind: "restore" }`，避免多個 boolean 組合出互相矛盾的 UI。剩餘恢復時間可由 injected/current `now` 與 `purgeAfter` 顯示；若做即時倒數，只有 clock tick 是 state，lifecycle 仍不是 derived state。

## Data Flow 對應 PM Journeys

### Journey 1：建立或調整保留期限

1. Create multipart 經 `PublishingService.createSite`，在 coordinator 內 prepare/promote artifact。
2. `createWithInitialDeployment` 的同一 transaction 寫 site、deployment 與 default retention；forever policy的expires為NULL。
3. API detail response 帶 forever policy、last activity 與 null expires；Dashboard 直接 parse shared schema。
4. Owner PATCH retention；controller 驗證 strict union，`SiteRetentionService` 在 coordinator 內 conditional update policy、`sites.updated_at`、activity 及下一個 expiry。
5. Forever policy 把 `retention_days`/`expires_at` 設為 NULL；query 回 `mode: forever` 與 `expiresAt: null`。

### Journey 2：Viewer access 延後到期

1. Artifact controller 將 slug/raw path 交給 `ArtifactAccessService`。
2. Repository 只回 Active candidate；Reader 確認 current deployment 下的有效 regular file。
3. Repository transaction 確認 lifecycle 和 expected deployment 未變，再用 request clock 更新 last activity/expiry。
4. Transaction 成功後 controller 才回 file 或 root redirect。HTML 後續載入的每個有效 asset 各自走同一條 causal chain。
5. Management query 讀到更新後時間；無需另行 flush 記憶體 watermark。

### Journey 3：System 設為 Expired

1. Scheduler tick 取得 deterministic `now`，呼叫 `SiteRetentionService.sweep`。
2. Repository conditional update 所有 due Active finite normal Site，保留 deployment pointer 與 files。
3. List/detail query 立即回 Expired lifecycle；UI 只顯示 restore/delete。
4. Artifact candidate query 不再回該 Site，因此 root、asset、GET、HEAD 都是相同 404 且不寫 activity。

### Journey 4：Owner restore

1. Dashboard/detail 呼叫 `POST /restore`，ViewModel 進入 restore pending state。
2. Service 在 coordinator 內呼叫 repository restore transaction；transaction 僅接受 Expired 且 `purge_after > restoredAt` 的 row。
3. Transaction 保留 active deployment/slug，清空 expired/purge timestamp，以 restore time 寫 activity，並依原 policy 重算完整 expiry。
4. API 回完整 detail，ViewModel 取代 state；下一次 artifact request 讀原 current deployment。

若 `restoredAt >= purgeAfter`，repository 回 `graceElapsed`，service 回與 missing 相同的 404。它不清空 expired state，也不刪 metadata/files；後續 Journey 5 的 sweep 仍會 permanent purge。

### Journey 5：System permanent purge

1. Sweep 列出 `purge_after <= now` 的 Expired normal Site。
2. CAS delete 再確認 lifecycle/deadline；site delete cascade 清掉 retention 與 deployments，slug unique constraint 同時釋放。
3. Service 呼叫 `removeSite` 清除全部 artifact files；失敗的 unreachable orphan 留給 startup reconciliation。
4. List/detail 不再包含 Site，artifact 404；建立相同 slug 會得到全新 IDs、version 1 與 retention row。

## Error Semantics

| Code                    | Status | Trigger                                                                                |
| ----------------------- | -----: | -------------------------------------------------------------------------------------- |
| `INVALID_INPUT`         |    400 | retention union、days 或 path param 不合法                                             |
| `SITE_NOT_FOUND`        |    404 | Management 指定 Site 不存在、grace deadline 已到，或已 purge；restore 不區分這三種情況 |
| `SITE_EXPIRED`          |    409 | 對 Expired Site 執行 retention update、publish 或 rollback                             |
| `SITE_NOT_EXPIRED`      |    409 | 對 Active Site 執行 restore                                                            |
| `SYSTEM_SITE_IMMUTABLE` |    409 | 修改 System Demo retention、restore 或 delete                                          |
| `INTERNAL_ERROR`        |    500 | migration invariant、database/filesystem/programming error                             |

Artifact service 不回這些 JSON domain errors。Lifecycle、slug、path 或未來 AuthZ 哪一步失敗都回空 body 404；未預期程式錯誤仍由既有 error handler 記錄 request ID 並回 500。

## Build Sequence

每項是一個可獨立委派與驗證的 deliverable。同一檔案同一時間只有一個 owner；UT 跟隨責任面，不最後集中補測試。

1. **Contracts and domain time rules**：修改 contracts/error schema，新增 `site-retention.ts` 與 boundary table UT。交付物是不需 DB 即可驗證 1/365/forever、14 天 expiry 與 3 天 purge timestamp。
2. **Migration and repository aggregate**：新增 migration，擴充 repository row mapping、conditional write 與 real SQLite tests。交付物是 legacy backfill、system forever、atomic create/publish/rollback/touch/expire/restore/purge。
3. **Artifact access service**：新增 service，改 artifact controller，使用 fake clock/repository port 的 UT 加真實 Reader/controller IT。交付物是有效 file 成功才 touch、root redirect 不再洩漏、GET/HEAD 一致。
4. **Retention service and scheduler**：新增 service/scheduler 與 deterministic timer tests。交付物是 startup sweep、non-overlap、stop/await、DB-first purge cleanup。
5. **Publishing integration**：create/publish/rollback/delete 接上 retention result 與 coordinator；特別把目前未經 coordinator 的 rollback 收進同一 boundary。交付物是 Expired mutation 409、System Demo protection、管理 mutation 刷新 activity。
6. **Management API**：新增 PATCH/restore routes、domain error mapping 與 controller tests。交付物是表中完整 HTTP contract。
7. **Frontend API and ViewModels**：擴充 client/schema parse、dashboard/detail mutation state。交付物是不複製 derived lifecycle state，且 stale response 不覆寫新 state。
8. **Frontend Views**：實作 Active/forever/Expired/System 四種畫面與操作可見性。交付物是 Dashboard/detail 元件測試與 responsive UI。
9. **Runtime composition**：config、env example、startup/close 接 scheduler。交付物是首次 sweep 早於 listener、close 早於 DB，server restart 保持狀態。
10. **Journey and concurrency integration**：用 real SQLite/filesystem/listener 完成 Journey 1–5 及 barrier-controlled races，最後跑 build、coverage、既有 acceptance 與新增 retention curl journey。

依賴關係：1 完成後做 2；3 與 4 依賴 2 且可平行；5 依賴 2/4；6 依賴 4/5；7 依賴 1/6；8 依賴 7；9 依賴 3/4/5；10 最後整合。

## Test Strategy

### Unit Tests

UT 不使用 SQLite、filesystem、HTTP listener 或 wall clock：

- `site-retention.ts`：1、14、365 天與跨月/年計算；forever expiry 為 null；3 天 grace；expected values 由 PM 天數及固定 UTC fixture 手算。
- Contract：finite 1/365 成功，0/366/fraction/extra key 失敗，forever 帶 days 失敗；Active/Expired response 缺必要 timestamp 或多出矛盾欄位失敗。
- `ArtifactAccessService`：candidate missing、file missing、touch conflict 都回 null；只有 Reader 已確認且 transaction 接受才回 artifact。Assertion 看結果與 fake observable state，不只檢查 mock call count。
- `SiteRetentionService`：repository discriminated result 到 domain error 的 mapping；restore 的 missing/graceElapsed 都是 404；storage cleanup failure 不把已完成的 metadata purge 回成可恢復。
- `RetentionScheduler`：首次 sweep fail 使 start reject；interval tick 不重疊；長 sweep 期間的 ticks 不排隊；stop 清 timer 並等待 in-flight promise。使用 controllable fake timer/deferred barrier，不呼叫 sleep。
- ViewModels：update retention/restore success/error、mutation mutual exclusion、unmount/stale response ownership；assert rendered model/state，不 snapshot business data。

### Integration Tests

IT 使用 real temporary SQLite file、real temporary artifact filesystem、real Fastify listener 或 `inject`，clock/ID/timer 可注入：

- Migration：從 002 schema 建立 system/normal legacy rows，再執行 003，確認 normal 從 migration 時刻得到新 14 天、system forever，且 invalid cross-column SQL 被 CHECK 擋下。
- Repository：create 同時產生 retention；publish/rollback/policy update atomically 更新 activity；Expired mutation 不改 pointer/files；restore 只在 `restoredAt < purgeAfter` 保留 deployments 並恢復；`restoredAt == purgeAfter` 與 deadline 之後都回 `graceElapsed` 且不改資料；purge cascade 後 slug 可重用。
- Artifact：不存在 `/s/:slug` 不再 308；有效 root GET/HEAD 才 308 並更新 activity；有效 root slash/asset 200；missing path、Expired 與切版 conflict 404 且 activity 不變。
- Scheduler/runtime：app start 前的 due Site 已 Expired，listener 開放後第一次 request 就 404；periodic sweep 可 expire/purge；close 後推進 fake timer不再讀已關閉 DB。
- Filesystem compensation：purge delete metadata 後 `removeSite` 成功清空 Site directory；注入 cleanup failure 後 URL/DB 仍刪除，重建 app 的 reconciliation 清掉 orphan。

### Journey Causal Chains

- **Journey 1**：POST create → GET detail 驗證default forever → PATCH finite 1 day → GET list 看到同一policy/activity → PATCH forever → 推進clock+sweep仍Active。
- **Journey 2**：建立 nested ZIP → GET root redirect → GET HTML → GET asset → 每一步帶固定 clock 前進 → GET management detail 的 `lastActivityAt` 等於最後 asset 且 expiry 是完整 retention；missing asset 不改時間。
- **Journey 3**：建立 finite Site → 推進到 threshold → sweep → GET detail 顯示 Expired/purgeAfter → artifact root/file 的 GET/HEAD 全 404 →再次 detail 確認 deadline/activity 未變。
- **Journey 4**：承接 Expired Site → 在 deadline 前 POST restore → response current deployment ID 不變 → artifact GET 回原 marker → detail expiry 從 restore time 重算。另建立 deadline 已到但 scheduler 尚未 sweep 的 Expired row：在 `restoredAt == purgeAfter` 及 `restoredAt > purgeAfter` POST restore 都回 404，metadata/files 暫時保留；執行 sweep 後兩者被 purge。
- **Journey 5**：承接 Expired Site → 推進 3 天並 sweep → list/detail/artifact 都找不到 → filesystem directory 不存在 →用原 slug POST create 成功且 IDs/history 全新。

每條 Journey 在同一個 test 裡把上一步 response 的 Site ID、deployment ID 或 URL 帶到下一步，不拆成互不相干的 endpoint tests。

### Deterministic Concurrency Tests

Concurrency IT 用 barrier 控制 transaction 前後位置，不用 `setTimeout` 猜 race：

- **Access vs expire**：Reader 已找到 file 後暫停；讓 access touch 先取得 write transaction再放行 sweep，確認 200 且 Site Active。反向讓 expiry 先 commit，確認 request 404 且 deadline 不延長。
- **Restore vs purge**：restore 使用 deadline 前的 timestamp，purge 使用 deadline 到達後的 timestamp，兩者同時等待 coordinator；restore 先進時 Site 回 Active，purge CAS 失敗且 artifacts 保留。Purge 先進時 restore 回 404，metadata/files 移除。另以 `restoredAt == purgeAfter` 驗證兩種 lock 順序都無法 restore。
- **Publish/rollback vs expire**：management mutation 先進 coordinator 時更新 activity，sweep 不 expire；sweep 先進時 mutation 回 `SITE_EXPIRED` 且 active pointer 不變。
- **Concurrent asset touches**：較新的 timestamp 先 commit、較舊 request 後 commit，最終 `last_activity_at` 不倒退。

SQLite、filesystem、Fastify、migration runner 與 `DataMutationCoordinator` 在上述至少一組測試使用真實實作。Fake 僅用於 clock、timer、ID、logger，以及 service UT 的 repository/storage ports。不要 assert 私有 method 或 SQL call count，不依賴 seed data、workspace `data/`、wall clock、test order 或 sleep。

Coverage gate 維持既有專案門檻；新增 domain/services/repository/controller/ViewModel 的 branches 涵蓋 finite/forever、Active/Expired、success/conflict/missing/system 分支。Migration SQL 與 CSS 不為 coverage 數字寫低價值測試。

QA 階段只讀 PM design，從使用者入口獨立驗證；本文件不預寫 QA 黑箱步驟。

## Infrastructure Reuse

- 沿用 `better-sqlite3`、WAL、`BEGIN IMMEDIATE` 與現有 migration runner，不引入 queue、cron framework 或第二個 database。
- 沿用 `DataMutationCoordinator` 的 cross-process filesystem lock；補齊 rollback，retention service/scheduler 共同使用。
- 沿用 `FilesystemArtifactStorage.removeSite` 與 startup `reconcile`；不新增 trash workflow、tombstone 或 backup。
- 沿用 `ArtifactReader` 的 path/symlink/extension 安全檢查；lifecycle validation 放在 reader 外側。
- 沿用 shared Zod contracts、API client runtime parsing與 MVVM；不引入 OpenAPI/codegen 作為本 feature 的前置重構。
- 沿用兩個 origin 與 artifact 統一 404；不在 retention feature 內增加 cookie、CORS 或 Entra dependency。

## Auth Integration Seam and Out of Scope

未來 Auth feature 的順序是：驗證 Entra access token signature/issuer/audience/expiry/tenant → delegated user 檢查 `scp`、service principal 檢查 app role → global Admin override → resource owner → explicit ACL grant → visibility read → default deny。Private denial 在 artifact route 仍是 404，而且只有 AuthZ 通過後才可進 `ArtifactAccessService` 記 activity。

Management route guard 之後會把 authenticated principal 注入 controller/use case，再由 `AuthorizationPort` 判斷 global role、owner 或 grant。Artifact side 則讓 authorized candidate lookup 接收 principal，在 Reader 前完成 visibility/AuthZ 判斷。這兩個 seam 現在只保留為邊界，不新增永遠 allow 的實作，也不讓 controller 先記 activity 再判斷權限。

Access token 只保存 identity、tenant、client、scopes 與 global roles，不放 Site ACL；per-site owner/grant 每次由 DB 查最新狀態。Refresh token 由登入 client/BFF 保存，不會送進 artifact 或 management API。這些是後續 Auth architecture 的 constraint，不是本次交付物。

以下不在本功能實作：

- Microsoft Entra app registration、JWT validation、access/refresh token storage。
- `owner_id`、RBAC tables、ACL grants、Private/Internal/Unlisted schema 與管理篩選。
- CLI command、OpenAPI/codegen、通知、backup、可查詢 tombstone。
- Activity coalescing、distributed scheduler leader election、多主機 shared storage。

目前單一程序/本機 filesystem 是 MVP boundary。若多個程序共用 `APP_DATA_DIR`，coordinator 與 SQLite transaction 仍可串行 mutation，但每個程序會各自跑 scheduler；conditional SQL 保證 correctness，重複 sweep 只增加工作量。真正多主機部署需另行設計 leader election 與 shared filesystem，不在這份架構內假設已解決。

## Architecture Acceptance Criteria

- 每個一般 Site 有 finite 1–365 或 forever retention；normal create default forever，System Demo 固定 forever。
- Migration 不重建 circular-FK tables，legacy normal Site 不因 upgrade 立即過期。
- Artifact root redirect、HTML、asset 的 GET/HEAD 只有在 active candidate、有效 file 和 atomic activity update 全成功時才提供；其他狀況統一 404 且不更新 activity。
- Access/expiry、restore/purge、publish/expiry 的結果由 conditional transaction/coordinator 排序，測試不靠 sleep。
- Expired 保留完整 metadata/deployments/files 3 天，只有 deadline 前的 restore 與 delete 可操作；restore 沿用 URL/current deployment，`restoredAt >= purgeAfter` 都回 404 且等待 sweep purge。
- Grace 後 DB cascade 與 filesystem removal 完成，產品無 tombstone且 slug 可重用；cleanup failure 可由 startup reconciliation 收斂。
- Scheduler 首次 sweep 早於 listener，periodic 不重疊，shutdown 在 DB close 前 stop/await。
- Dashboard/detail 不顯示 Expired artifact action或 mutation controls；System Demo 不顯示 retention/delete controls。
- 本功能沒有新增假的 owner 或 AuthZ bypass abstraction；後續 Auth 可在 route/service boundary 插入 principal/authorization，且 private denial 不會記 activity。
- `pnpm test`、coverage、`pnpm build`、既有 acceptance、Journey 1–5 IT 與 concurrency IT 全部通過後才算完成。
