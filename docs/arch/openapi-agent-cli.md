# OpenAPI 與 Agent CLI 架構

## 架構結論

Management API 的 method、path、operation ID、request 與各 status response 收進同一份 Zod route contract。Fastify 用它註冊 route 與執行 runtime validation；`@fastify/swagger` 9.8.1 搭配 `fastify-type-provider-zod` 7.0.0，從同一份 contract 產生 committed OpenAPI 3.1 文件。Streaming multipart 繼續使用 `request.parts()` 與 disk staging，不改成 `attachFieldsToBody` 或記憶體 buffer；multipart route 只略過 Fastify 對整個 body 的自動驗證，handler 仍以該 route contract 的 field schema 驗證逐項收集的欄位。

Generated client 採 Orval 8.24.0 的 Fetch client。`packages/api-client` 只保存 generated transport；Web 與 CLI 各自在 adapter 驗證 exact status，並以 `packages/contracts` 的 Zod schema 驗證 JSON。Generated code 的 TypeScript type 不能取代 runtime validation。

`page deploy <path>` 每次建立新的 UUID Site。Server 產生一個 Site UUID，未提供 slug 或 name 時兩者都使用該 UUID；第一次 deployment 為 Version 1。`page deploy <path> --to <url-or-uuid>` 才更新既有 Site。更新 request 永遠帶 `expectedActiveDeploymentId`；Repository 在新增 deployment 與切換 active pointer 的同一個 `BEGIN IMMEDIATE` transaction 內比較，stale request 回 409。`--force` 只略過這個比較。

CLI 是新的 private workspace package `apps/cli`，binary 名稱為 `page`。它不建立 project-local config；每次沒有 `--to` 的 deploy 都是新的 Site。HTML 與 ZIP 直接串流上傳，directory 以 yazl 3.3.1 串流寫入 mode `0600` 的暫存 ZIP。成功、驗證失敗、network failure 與 signal interruption 都會清除暫存內容。

所有 Artifact response 加上 `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet`，Artifact origin 的 `/robots.txt` 回傳 `Disallow: /`。本功能仍不實作登入、owner 或 private/shared 切換。

## 已查證的技術選擇

查證日期：2026-08-19。Spike 使用 Node.js 24.14.0、TypeScript 7.0.2、Vite 8.2.0 與包含 multipart、nullable UUID、status-specific response 的 OpenAPI 3.1 representative spec。

| 選項                                                 | 實測結果                                                                                                                                                                                                                                            | 決定                                                                    |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Orval 8.24.0 Fetch client                            | 成功產生 multipart `FormData`、status discriminated response 與 runtime fetch injection；generated source通過 TypeScript 7.0.2 typecheck與Vite 8.2.0 build；Node 24以`File("site.zip")`呼叫後，multipart filename仍是`site.zip`                     | 採用                                                                    |
| `openapi-typescript` 7.13.0 + `openapi-fetch` 0.17.0 | npm peer contract只接受TypeScript `^5.x`；以`--legacy-peer-deps`安裝後，在TypeScript 7.0.2執行generator時因compiler API不相容而停止於`ts.factory.createKeywordTypeNode`；`openapi-fetch`另需每次提供multipart `bodySerializer`                      | 不採用                                                                  |
| Fastify route schema + Zod                           | `@fastify/swagger` 9.8.1與`fastify-type-provider-zod` 7.0.0從`z.file()`產出OpenAPI 3.1的`type: string, format: binary`；`attachFieldsToBody: false`下，route-specific body compiler略過整體body後，真multipart request仍由`request.parts()`成功處理 | 採用                                                                    |
| Commander 15.0.0、env-paths 4.0.0、open 11.0.1       | 三者的Node engine分別為`>=22.12.0`、`>=20`、`>=20`；符合Node 24                                                                                                                                                                                     | 分別用於CLI grammar、user config location與OS browser launch            |
| yazl 3.3.1                                           | 提供stream/backpressure、lazy file open、固定mtime/mode/compression與ZIP64                                                                                                                                                                          | 用於directory打包                                                       |
| Prettier 3.9.6                                       | Orval的peer dependency，Node engine為`>=14`                                                                                                                                                                                                         | exact pin並明確用作generated client formatter，確保不同安裝時間輸出一致 |

<details>
<summary>Codegen spike紀錄</summary>

```text
$ npm run gen:orval
🍻 orval v8.24.0 - A swagger client generator for typescript
🎉 page - Your OpenAPI spec has been converted into ready to use orval!

$ npm run typecheck
> tsc --noEmit

$ npm run build
vite v8.2.0 building client environment for production...
✓ built in 7ms

$ node runtime-check.mjs
201 201 200
[{"url":"http://localhost:3000/api/sites","method":"POST","filename":"site.zip","expected":null,"force":null},{"url":"http://localhost:3000/api/sites/550e8400-e29b-41d4-a716-446655440000/deployments","method":"POST","filename":"site.zip","expected":"550e8400-e29b-41d4-a716-446655440001","force":"false"},{"url":"http://localhost:3000/api/sites","method":"GET","filename":null,"expected":null,"force":null}]

$ ./node_modules/.bin/openapi-typescript openapi.json -o src/openapi-schema.d.ts
TypeError: Cannot read properties of undefined (reading 'createKeywordTypeNode')
    at file:///private/tmp/openpage-codegen-spike.wv4qpb/node_modules/openapi-typescript/dist/lib/ts.mjs:11:28
```

</details>

Orval 8.24.0要求Node.js `>=22.18.0`，符合專案Node 24限制。Fetch client能注入runtime fetch並保留HTTP status，適合Web與CLI各自提供base URL、timeout及未來credential。[Orval Fetch client](https://orval.dev/docs/guides/fetch/)、[Orval output options](https://orval.dev/docs/reference/configuration/output/)

`openapi-fetch`維護者已在2026 roadmap宣布進入maintenance mode；`openapi-typescript`本身仍持續維護，但目前版本的TypeScript peer與本專案不相容。[openapi-typescript 2026 roadmap](https://github.com/openapi-ts/openapi-typescript/discussions/2559)、[openapi-fetch multipart serializer](https://openapi-ts.dev/openapi-fetch/api)

Fastify Swagger 9支援Fastify 5；`fastify-type-provider-zod` 7支援Zod 4.2以上，且OpenAPI 3.1使用draft 2020-12 target。[Fastify Swagger compatibility](https://github.com/fastify/fastify-swagger)、[fastify-type-provider-zod](https://github.com/turkerdev/fastify-type-provider-zod)

yazl 以stream與backpressure輸出ZIP，`addReadStreamLazy`一次只開啟需要的input file，並能固定mtime、mode與compression level。[yazl API](https://github.com/thejoshwolfe/yazl)

## Runtime Topology

```mermaid
flowchart LR
    Web["React Web"] --> WebAdapter["Web SiteApi adapter"]
    CLI["page CLI"] --> CliAdapter["CLI PageApi adapter"]
    WebAdapter --> Generated["Generated Fetch client"]
    CliAdapter --> Generated
    Generated --> Management["Management Fastify instance"]
    Management --> Contracts["Zod route contracts"]
    Management --> Publishing["PublishingService"]
    Publishing --> Repository["SQLite repositories"]
    Publishing --> Storage["FilesystemArtifactStorage"]
    Contracts --> Spec["openapi/openapi.json"]
    Spec --> Generator["Orval generation"]
    Generator --> Generated
    Viewer["Artifact viewer"] --> Artifact["Artifact Fastify instance"]
    Artifact --> Repository
    Artifact --> Storage
```

`packages/contracts`仍是runtime data contract的單一來源。`openapi/openapi.json`與`packages/api-client/src/generated/page-api.ts`是由它產生並commit的consumer artifacts，只透過generation script更新。Web ViewModel與View不直接依賴generated code；CLI command與renderer也不直接依賴generated response shape。

## Files to Create or Modify

### 新增

```text
openapi/openapi.json
migrations/004-deployment-label.sql
scripts/api-generation.mjs
scripts/test/api-generation.test.mjs
packages/api-client/package.json
packages/api-client/tsconfig.json
packages/api-client/src/index.ts
packages/api-client/src/generated/page-api.ts
packages/artifact-policy/package.json
packages/artifact-policy/tsconfig.json
packages/artifact-policy/vitest.config.ts
packages/artifact-policy/src/index.ts
packages/artifact-policy/src/artifact-entry-policy.ts
packages/artifact-policy/src/artifact-entry-policy.test.ts
packages/contracts/src/route-contracts.ts
packages/contracts/test/route-contracts.test.ts
apps/server/src/openapi/openapi-document.ts
apps/server/src/openapi/openapi-document.test.ts
apps/server/test/integration/openapi-agent-cli-journeys.test.ts
apps/server/test/integration/deployment-conflict.test.ts
apps/cli/package.json
apps/cli/tsconfig.json
apps/cli/vitest.config.ts
apps/cli/src/main.ts
apps/cli/src/cli.ts
apps/cli/src/cli-error.ts
apps/cli/src/commands/deploy-command.ts
apps/cli/src/commands/site-commands.ts
apps/cli/src/commands/config-commands.ts
apps/cli/src/api/page-api.ts
apps/cli/src/api/page-api.test.ts
apps/cli/src/api/credential-provider.ts
apps/cli/src/artifacts/artifact-preparer.ts
apps/cli/src/artifacts/artifact-preparer.test.ts
apps/cli/src/artifacts/directory-zip.ts
apps/cli/src/artifacts/directory-zip.test.ts
apps/cli/src/artifacts/zip-preflight.ts
apps/cli/src/config/api-url.ts
apps/cli/src/config/config-store.ts
apps/cli/src/config/config-store.test.ts
apps/cli/src/output/renderer.ts
apps/cli/src/output/renderer.test.ts
apps/cli/src/runtime/browser-launcher.ts
apps/cli/src/runtime/signal-context.ts
apps/cli/src/targets/site-target.ts
apps/cli/src/targets/site-target.test.ts
apps/cli/test/cli.test.ts
apps/cli/test/integration/cli-journeys.test.ts
apps/cli/test/integration/file-backed-upload.test.ts
apps/cli/test/integration/built-cli-acceptance.test.ts
docs/operations/openapi-agent-cli.md
```

### 修改

```text
package.json
pnpm-lock.yaml
packages/contracts/src/index.ts
packages/contracts/src/site-contracts.ts
packages/contracts/src/error-contracts.ts
packages/contracts/test/site-contracts.test.ts
packages/contracts/test/error-contracts.test.ts
apps/server/package.json
apps/server/src/app.ts
apps/server/src/controllers/site-controller.ts
apps/server/src/controllers/site-controller.test.ts
apps/server/src/controllers/artifact-controller.ts
apps/server/test/controllers/artifact-controller.test.ts
apps/server/src/domain/errors.ts
apps/server/src/domain/models.ts
apps/server/src/repositories/deployment-repository.ts
apps/server/src/repositories/site-repository.ts
apps/server/test/repositories/site-repository.test.ts
apps/server/src/services/publishing-service.ts
apps/server/src/services/publishing-service.test.ts
apps/server/src/services/site-query-service.ts
apps/server/src/storage/artifact-storage.ts
apps/server/src/storage/upload-policy.ts
apps/server/src/storage/upload-policy.test.ts
apps/server/src/storage/zip-extractor.ts
apps/server/src/storage/artifact-reader.ts
apps/web/package.json
apps/web/src/api/site-api.ts
apps/web/src/api/site-api.test.ts
apps/web/src/components/version-list.tsx
apps/web/src/components/version-list.test.tsx
apps/web/src/view-models/use-site-detail.ts
apps/web/src/view-models/use-site-detail.test.ts
apps/web/src/test-fixtures.ts
scripts/acceptance.sh
```

Implementer不修改`docs/design/openapi-agent-cli.md`、其他`docs/design/`或`docs/arch/`。不新增Auth principal、owner column、visibility column、ACL、PostgreSQL、object storage、project-local config或公開npm發布流程。Retention scheduler、System Demo identity、Artifact directory layout與Management/Artifact origin隔離維持原設計。

## Responsibility Map

| 元件                     | 責任                                                                                                                                | 不負責                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Zod route contracts      | 每條Management route的method、path、operation ID、params/body/multipart fields、success與documented error response；共享wire schema | HTTP handler、SQL、CLI文案                         |
| Site controller          | 註冊contract、streaming multipart staging、把wire fields轉成service input、domain error對應status                                   | 自行定義另一份path/status/schema、buffer整個upload |
| OpenAPI document builder | 在無listener、DB與filesystem side effect下，從實際route registrar輸出deterministic OpenAPI 3.1                                      | 提供Swagger UI、服務runtime request                |
| API generation script    | 以同一設定寫入或在temp產生spec/client並逐檔比較                                                                                     | 以dirty worktree判斷drift、修改generated source    |
| Generated API client     | URL、method、path param、multipart serialization、status-specific compile-time type                                                 | runtime Zod validation、產品error分類、UI或CLI輸出 |
| Web `SiteApi` adapter    | 注入base-aware fetch、exact status與Zod parse、映射`ApiError`；維持既有port                                                         | ViewModel state、直接把generated type交給View      |
| CLI `PageApi` adapter    | target resolution、timeout/abort/credential-aware fetch、exact status與Zod parse、server error映射                                  | argv parsing、stdout/stderr排版、本機artifact掃描  |
| CLI command layer        | command grammar、選項互斥、use case順序與typed command result                                                                       | `console`、raw HTTP、filesystem invariant          |
| CLI renderer             | human/JSON/quiet的唯一stdout/stderr入口與exit code                                                                                  | remote operation、猜測成功結果                     |
| CLI config store         | user config的strict parse、permission與atomic replace                                                                               | token、project mapping、environment mutation       |
| Artifact preparer        | 識別HTML/ZIP/directory、preflight、directory ZIP、temp lifecycle                                                                    | Server數值limit、remote mutation                   |
| Shared artifact policy   | entry path、dotfile、type、collision、root index等Server/CLI共同結構規則                                                            | HTTP、DB、CLI message、環境可調的數值limit預設     |
| PublishingService        | UUID defaults、initial retention、label、prepare/promote/metadata/compensation use case                                             | SQL與OpenAPI                                       |
| SiteRepository           | label persistence與mapping、same-transaction version allocation/CAS/active switch                                                   | filesystem compensation、CLI `--force`語意         |
| Artifact controller      | no-index headers、robots.txt、既有read/activity flow                                                                                | visibility與owner授權                              |

## Existing Infrastructure Reuse

- Publishing仍走`DataMutationCoordinator`、`FilesystemArtifactStorage.prepare/promote/discard`與SQLite metadata transaction；CLI不建立第二套發布流程。
- CAS失敗使用現有`removeDeployment`補償，startup reconciliation繼續清理由cleanup failure留下且DB不可達的orphan。
- Retention沿用現有policy、activity與scheduler；create只把明確initial policy送進同一筆Site/deployment/retention transaction。
- Web沿用`SiteApi`port與兩個ViewModel；generated client只替換adapter下方transport。
- Artifact access沿用`ArtifactAccessService`的candidate、filesystem probe與durable activity順序；no-index只加HTTP policy，不改read concurrency。
- SQLite WAL、`BEGIN IMMEDIATE`、single-process filesystem與Management/Artifact origin隔離不變。本功能不引入message queue、object storage或另一個server process。

## Route Contract 與 OpenAPI 3.1

### 一條 route 只有一份 contract

`packages/contracts/src/route-contracts.ts`提供`defineJsonRoute`與`defineStreamingMultipartRoute`。每個contract同時供Fastify registration、OpenAPI與consumer generation使用：

```ts
const publishDeploymentRoute = defineStreamingMultipartRoute({
  method: "POST",
  url: "/api/sites/:siteId/deployments",
  operationId: "createDeployment",
  params: siteIdParamsSchema,
  multipart: {
    artifactField: "artifact",
    fields: publishDeploymentFieldsSchema,
  },
  responses: {
    201: siteDetailResponseSchema,
    400: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    413: errorResponseSchema,
    422: errorResponseSchema,
    500: errorResponseSchema,
  },
});
```

Multipart body schema由`fields`加上computed artifact key與`z.file()`建立，不另寫第二份OpenAPI request body。`artifactField`也是staging parser接受file part的唯一名稱。Field name從Zod object shape取得，不維護額外string array。

JSON route直接使用`validatorCompiler`與`serializerCompiler`。Streaming multipart route仍設`schema.body`，讓Swagger產生request body；route-specific `validatorCompiler`只對`httpPart === "body"`回傳原值，因為`attachFieldsToBody: false`時Fastify沒有可供整體驗證的body。`stageMultipartUpload`完成串流、限制與cleanup後，再對收集到的field object呼叫同一份`multipart.fields` schema。Params與responses仍由標準Zod compiler處理。

`@fastify/swagger`固定在route前註冊，設定`openapi.openapi = "3.1.0"`，transform使用：

```ts
createJsonSchemaTransform({
  zodToJsonConfig: { target: "draft-2020-12" },
});
```

OpenAPI只描述Management API與`/health`，不把Artifact file routes當成generated management client。每個operation有固定`operationId`；每個可能status都明列schema。204使用`z.undefined()`。未列出的2xx或JSON shape在adapter中一律視為malformed response。

### Multipart wire fields

Multipart field在wire上都是UTF-8 string，contract不假裝Fastify已把它轉成number或boolean：

```ts
type CreateSiteWireFields = {
  name?: string;
  slug?: string;
  label?: string;
  retentionDays?: string;
  forever?: "true";
};

type PublishDeploymentWireFields = {
  label?: string;
  expectedActiveDeploymentId: string;
  force?: "true";
};
```

Create的`retentionDays`與`forever`互斥；兩者都沒有時採server預設。`expectedActiveDeploymentId`在一般與force update都required；force request仍保留client開始操作時看到的版本，便於log與diagnosis，但Repository不比較。Label trim後接受1至120字元；未提供時以version推導response label。

Zod的cross-field refinement不會完整落進JSON Schema。OpenAPI field description會標明互斥，Web/CLI command先驗證，Server最後仍執行canonical Zod refinement；generated TypeScript type不宣稱能單獨排除矛盾組合。

### Deterministic generation與drift

`apps/server/src/openapi/openapi-document.ts`建立只用於schema discovery的Fastify instance：註冊Swagger、Zod compilers與真實site route registrar，注入throw-on-call service placeholders，不啟動listener，也不建立DB或directory。`app.ready()`後取得`app.swagger()`，遞迴排序object keys，再輸出末尾單一newline的JSON。

`scripts/api-generation.mjs`有兩種模式：

- `--write`：寫入`openapi/openapi.json`，再以Orval direct configuration寫入`packages/api-client/src/generated/page-api.ts`。
- `--check`：在`mkdtemp`建立spec與client，逐一byte-compare committed files；任何差異列出檔名並回非零，不查看`git status`。

Orval設定固定為Fetch client、`includeHttpResponseReturnType: true`、`useRuntimeFetcher: true`、formatter `prettier`，且不嵌入base URL。Web與CLI傳入自己的fetch function；generated URL保持relative。Generator設`throwOnError: true`，Orval與Prettier都exact pin。`api:generate`與`api:check`先build contracts/server，避免讀到過期dist。

前述representative spike只用來選型，不作為交付證據。所有route與schema完成後，implementation最後一步以`openapi/openapi.json`的actual final spec在Node 24.14.0、TypeScript 7.0.2、Vite 8.2.1重跑：Orval generation、`packages/api-client` typecheck、Web Vite production build、built CLI Node execution及真multipart filename test。相同spec連續生成兩次並比較bytes；結果不同即停止交付，不能用重新commit第二次輸出掩蓋non-determinism。

## Management API 與 Domain 演進

### API changes

| Operation ID          | Method and path                       | Input                                                                    | Success                                              | Documented errors                                                      |
| --------------------- | ------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------- |
| `listSites`           | `GET /api/sites`                      | 無                                                                       | `200 SiteListResponse`                               | `500`                                                                  |
| `createSite`          | `POST /api/sites`                     | multipart；artifact required，其餘create fields optional                 | `201 SiteDetailResponse`                             | `400`、`409 SLUG_CONFLICT`、`413`、`422`、`500`                        |
| `getSite`             | `GET /api/sites/:siteId`              | UUID params                                                              | `200 SiteDetailResponse`                             | `400`、`404`、`500`                                                    |
| `getSiteBySlug`       | `GET /api/sites/by-slug/:slug`        | slug params                                                              | `200 SiteDetailResponse`，Active與Expired都可resolve | `400`、`404`、`500`                                                    |
| `createDeployment`    | `POST /api/sites/:siteId/deployments` | multipart artifact、optional label、required expected ID、optional force | `201 SiteDetailResponse`                             | `400`、`404`、`409 SITE_EXPIRED/STALE_DEPLOYMENT`、`413`、`422`、`500` |
| `rollbackSite`        | `POST /api/sites/:siteId/rollback`    | `{ deploymentId }`                                                       | `200 SiteDetailResponse`                             | `400`、`404`、`409`、`500`                                             |
| `updateSiteRetention` | `PATCH /api/sites/:siteId/retention`  | RetentionPolicy                                                          | `200 SiteDetailResponse`                             | `400`、`404`、`409`、`500`                                             |
| `restoreSite`         | `POST /api/sites/:siteId/restore`     | empty                                                                    | `200 SiteDetailResponse`                             | `400`、`404`、`409`、`500`                                             |
| `deleteSite`          | `DELETE /api/sites/:siteId`           | 無                                                                       | `204`                                                | `400`、`404`、`409`、`500`                                             |
| `getHealth`           | `GET /health`                         | 無                                                                       | `200 HealthResponse`                                 | `503 ErrorResponse`                                                    |

既有create的name/slug從required改為optional，是additive。Deployment response新增required label、Error response把details改為required object、publish新增required expected ID，對strict consumer是breaking change；Server、Web adapter、committed OpenAPI與generated client放在同一個monorepo change內更新。

### UUID defaults與initial retention

External create input與System create input分開：

```ts
type CreateSiteInput = {
  name?: string;
  slug?: string;
  label?: string;
  retention?: RetentionPolicy;
  upload: UploadStream;
};

type CreateSystemSiteInput = {
  name: string;
  slug: string;
  upload: UploadStream;
};
```

`PublishingService`先完成artifact prepare，再產生`siteId`與`deploymentId`。External create用`name ?? siteId`與`slug ?? siteId`；不從HTML title、filename或cwd推導。System create維持明確name/slug、forever retention與system mutation guard。

Repository create record的`retentionPolicy`與`label`是required domain fields；label可為`null`，但不能以optional表示呼叫者忘記決策。Service將未指定retention解析成config default（目前為forever），再把明確policy交給Repository，使自訂30天、forever與default只有一條transaction寫入路徑。

### Deployment label migration

`004-deployment-label.sql`執行：

```sql
ALTER TABLE deployments
ADD COLUMN label TEXT
  CHECK (label IS NULL OR length(trim(label)) BETWEEN 1 AND 120);
```

Existing rows與未指定label的新deployment保存`NULL`。Repository mapping對外永遠回required string：Version 1的NULL為`Initial deployment`；Version N的NULL為`Deployment N`。顯式label在service trim後保存。Default label規則只存在server domain helper；Web與CLI不自行推導。

### Compare-and-set與force

`addAndActivateDeployment`輸入新增：

```ts
type AddDeploymentRecord = DeploymentRecord & {
  siteId: string;
  updatedAt: string;
  expectedActiveDeploymentId: string;
  force: boolean;
};
```

同一個`BEGIN IMMEDIATE` transaction依序：

1. 讀取Site、lifecycle與current active deployment。
2. Missing或Expired沿用既有result。
3. `force === false`且current不等於expected時，回`{ kind: "conflict", actualActiveDeploymentId }`，不配置version、不insert、不更新retention。
4. 配置下一個version、insert deployment、切換active、更新retention activity，回完整Site。

PublishingService仍遵守prepare → promote → SQLite commit順序。CAS失敗時只移除本次promoted deployment，再discard staging；原active、history與retention不變。Domain error為`STALE_DEPLOYMENT`，HTTP 409，required details包含`expectedActiveDeploymentId`與`actualActiveDeploymentId`。`force`不能略過missing、expired、future owner AuthZ或artifact validation。

全域`DataMutationCoordinator`繼續序列化單一process的filesystem mutation；SQLite CAS保護不同process或同一owner多client的stale state。Ownership日後另外加在Repository query scope，不能以CAS取代。

### Slug resolution

Repository新增`findDetailBySlug(slug)`，查詢Active與Expired並映射完整detail。它與`findArtifactCandidateBySlug`分開，後者刻意只回Active且服務Artifact access。CLI解析完整Artifact URL後只保存normalized slug與origin，再以slug呼叫`getSiteBySlug`。Response先由`siteDetailResponseSchema`驗證canonical Artifact URL與response slug一致；CLI接著要求response slug等於target slug，且Artifact URL origin等於target origin。Origin不一致時回exit 2 `INVALID_SITE_TARGET`；只允許read-only lookup，不能進入deploy、rollback、retention、restore或delete mutation。舊Tunnel URL失效後，使用Site UUID，或先從目前環境的`page list`／`page show`取得current URL。

未來Auth上線後，`getSiteBySlug`和其他Management query一起加owner scope，非owner與不存在同樣回404。

### Error contract

`ErrorResponse.error.details`改為required `Record<string, string | number>`，沒有細節時回`{}`。Server不把stack、local path、token或上傳內容放進details。所有controller/domain error mapping經一個`sendError`入口；CLI保留server code，不從message文字猜分類。

## Generated Client 與 Web Adapter

`packages/api-client`不依賴React、Node filesystem或Zod，generated Fetch client使用平台`fetch`、`FormData`、`Blob`與`File`。Orval把binary欄位型別產生成`Blob`；Web與CLI adapter實際傳`File`，保留原始`.html`或`.zip` filename。真multipart integration test驗證這個行為，不只檢查generated source。

Web保留現有`SiteApi`interface。`SiteApiClient`改成組合generated operations，不讓ViewModel看到status union。每個method：

1. 呼叫generated operation並注入base-aware fetch。
2. switch exact expected status。
3. Success以`siteDetailResponseSchema`等canonical Zod schema parse。
4. Documented error以`errorResponseSchema` parse並轉`ApiError`。
5. 未列status、invalid JSON或schema mismatch轉`MALFORMED_RESPONSE`。

`useSiteDetail.publish`從目前Site取`activeDeploymentId`並送入adapter；ViewModel public method仍是`publish(artifact)`，第一版Web不提供force UI。Version list以label為主文案，source filename為次要資訊。

## CLI Architecture

### Composition與grammar

`main.ts`只建立dependency、signal context與process exit；`runCli(argv, dependencies)`可在測試注入API、artifact preparer、config store、browser launcher、credential provider、stdout、stderr、cwd與environment。

Commander 15定義PM文件中的command。Parse前先掃raw argv：

- 辨識`--json`與`--quiet`，讓Commander parse error也使用正確renderer。
- 拒絕同一global option重複出現，不採最後一個值。
- 拒絕`--json --quiet`與不支援quiet的command。
- Global option在subcommand前後語意相同。

Command handler只回typed success data或丟`CliError`，不直接寫console。`delete`缺`--yes`在任何network call前回exit 2。`open --json`只回`opened: false`，不呼叫browser launcher。

### Target normalization

`site-target.ts`接受：

- `siteIdSchema`可解析的UUID。
- HTTP或HTTPS URL；拒絕username、password、query或fragment；pathname只接受精確的`/s/{slug}/`。Slug percent-decode一次後通過`slugSchema`，encoded slash與多餘segment拒絕。

UUID走`getSite`；URL走`getSiteBySlug`。Target parser拒絕credentials、query與fragment，並將encoded slug與origin正規化。Lookup response的canonical URL規則由shared response schema驗證；CLI只額外比對response slug與target slug，以及response Artifact URL與target的origin。所有mutation通過比對後只用response中的Site ID與Artifact URL。`page open`不直接開使用者輸入的URL。

`page rollback <target> <version>`先取得history，將正整數version解析成immutable deployment ID，再呼叫既有rollback endpoint。找不到version時回本機可理解錯誤，不猜最近版本。

### API URL與config

有效API URL只接受HTTP/HTTPS origin，拒絕credentials、query、fragment或非根path；normalize時移除尾端slash。解析順序：

1. `--api-url`。
2. `PAGE_API_URL`。
3. user config。
4. `http://localhost:3000`。

環境變數存在但為空或無效時直接回exit 2，不能靜默fallback。`config get/list`不接受`--api-url`，回PM定義的effective與source。

`env-paths("openpage")`只用來取得OS user config directory，檔名固定`config.json`。Schema為strict `{ "apiUrl": string }`；未知key或malformed JSON回config error，不忽略。Directory mode `0700`、file mode `0600`。寫入使用同directory的unique temp file：`open("wx", 0o600)`、write、file fsync、close、rename，再在支援的平台fsync directory；失敗清除temp並保留舊config。Config不保存token。

Config只有`apiUrl`一個欄位，因此`config unset api-url`移除整個`config.json`，不保存空object。Unset先讀取並驗證existing file；`ENOENT`回`removed: false`。Existing file先atomic rename成同directory的unique tombstone並fsync directory，commit後unlink tombstone再fsync；rename前或rename失敗時舊file不變。Commit前fsync失敗會rename回原名並回error；commit後unlink失敗只留下不會被config loader讀取的tombstone，回`removed: true`並在下次config operation清理。這避免delete一半或把malformed existing config當成已成功unset。

### Credential與transport

```ts
interface CredentialProvider {
  getCredential(
    signal: AbortSignal,
  ): Promise<{ scheme: "Bearer"; token: string } | null>;
}
```

第一版注入`AnonymousCredentialProvider`並回null。Adapter只有在credential存在時加入Authorization header；token不進error details、log、config或command result。未來Entra provider不改generated client與command。

所有request合併command signal與timeout signal：普通管理request 30秒，artifact upload 5分鐘，browser launch 10秒。Timeout映射exit 6；SIGINT/SIGTERM不是timeout，先abort scan/ZIP/fetch並cleanup，再分別以130/143結束。Main等待finally完成後設定exit code，不用立即`process.exit()`跳過cleanup。

Output mode完成pre-parse後收到signal時，renderer依當前模式輸出一次`INTERRUPTED`錯誤；JSON模式仍維持單一JSON document。若signal發生在argv尚未完成pre-parse的bootstrap階段，只寫stderr，再執行相同cleanup與signal exit。

### Output與exit code

Renderer是唯一輸出入口：

- Human success寫stdout；human error與diagnostic寫stderr。
- JSON success或failure的stdout各只有一個JSON document；stderr可放不含secret的diagnostic。
- Quiet成功只寫Artifact URL；failure stdout保持空，錯誤寫stderr。

JSON success/error shape與exit code完全依PM文件。Server 404一律exit 3；`STALE_DEPLOYMENT`為exit 4；其他documented拒絕或malformed response為exit 7。Auth exit 5只保留，不在第一版產生。Browser launcher使用`open`的`wait: false`，不使用會等待browser application結束的`wait: true`。Default adapter依實際child的public `spawnfile` basename決定completion：`open`、`powershell`與`pwsh`等待child close；`xdg-open`使用具名的250 ms `LAUNCHER_HANDOFF_MS`觀察exit；未知launcher保守採handoff，避免CLI等到browser關閉。這項判斷不讀`process.platform`，因此WSL啟動PowerShell時仍等待close，其他系統啟動`xdg-open`時仍使用handoff。Exit mode的spawn failure、nonzero exit或整體10秒timeout回exit 8；timeout會終止並回收child。Handoff window內exit 0成功、nonzero失敗；window後仍存活則移除listeners、`unref`且不kill child，此後才發生的failure無法觀察。Adapter沒有回child時視為OS已接受request。CLI在等待exit或handoff時若收到SIGINT/SIGTERM，會終止並回收launcher，再回傳cancel。以上成功只代表OS接受request，不宣稱頁面已載入。

## Artifact Input 與 Temp Lifecycle

### Shared structural policy

現有`upload-policy.ts`的以下規則移到Node-only `packages/artifact-policy`：relative POSIX path、NFC normalization、dotfile/`__MACOSX`、allowed extension/content type、case-insensitive collision、file/child conflict、root `index.html`、ZIP encryption/compression與non-regular entry classification。Server的extractor與CLI preflight都餵entry給同一個manifest validator。

Server仍獨自持有可由environment調整的upload bytes、extracted bytes、single-file bytes、entry count、path bytes與depth limits。CLI沒有capability endpoint，不複製這些數字；超限由Server回精確error。

### Source behavior

- HTML：只接受可讀regular `.html` file；CLI以原filename建立`File`，Server照既有行為發布成root `index.html`。
- ZIP：CLI以yauzl讀central directory，檢查結構、root index與entry metadata；不解壓、不把內容讀入memory。CRC、實際uncompressed bytes與所有數值limit仍由Server驗證。
- Directory：root需要regular `index.html`；recursive `lstat`拒絕symlink、dotfile與non-regular entry，使用shared manifest policy後依normalized POSIX path排序。

### File-backed multipart body

HTML、使用者提供的ZIP與directory產生的temp ZIP都以Node 24 stable `fs.openAsBlob(path, { type })`建立file-backed Blob，再用`new File([blob], sourceFilename, { type })`保留multipart filename。ArtifactPreparer與adapter不得呼叫`readFile`、`Blob.arrayBuffer()`或先建立完整`Buffer`；fetch從file-backed Blob按需讀取，Server仍以streaming multipart接收。[Node.js 24.14 `fs.openAsBlob`](https://nodejs.org/download/release/v24.14.0/docs/api/fs.html#fsopenasblobpath-options)

`ArtifactFileFactory.open(path, contentType)`封裝`openAsBlob`，production composition只注入這個file-backed implementation；unit可注入recording Blob但command無buffer fallback。Source filename由validated basename或固定`artifact.zip`傳入`File`，不接受generated client使用預設`blob` filename。

Prepared upload持有Blob、File與temp ownership直到fetch完成或abort promise settled。Signal/timeout先abort fetch，等待body停止讀取，再釋放Blob/File reference；只有directory-owned temp ZIP在此之後刪除。HTML與使用者ZIP只釋放reference，永不刪除。`openAsBlob`偵測建立後的file修改並以`DOMException`失敗，CLI映射`SOURCE_CHANGED`或transport interruption，不重試成另一份內容。

### Directory ZIP

Directory打包使用yazl `addReadStreamLazy`，output stream經`pipeline`寫入CLI-owned temp directory的`artifact.zip`。每個entry固定：

- DOS-local `1980-01-01 00:00:00` mtime。
- `forceDosTimestamp: true`，避免UTC extension讓相同local固定時間因timezone產生不同bytes。
- regular file mode `0o100644`。
- compression level 6。
- 不寫empty directory entry。

掃描時保存每個file的device、inode、size、mtime與完整manifest。`addReadStreamLazy`真正讀取entry時採secure open：POSIX以`O_RDONLY | O_NOFOLLOW`開啟，接著`fstat`確認regular file及dev/inode/size/mtime仍等於snapshot，再由同一個FileHandle建立帶AbortSignal的read stream；stream close/error/abort都關閉該handle。Path只用來取得這個fd，後續不重新以path開stream。

不支援`O_NOFOLLOW`的平台先以read-only開啟，再同時比較opened fd的`fstat`、path的`lstat`及scan snapshot；path當下不是regular file、identity不一致或平台無法提供stable identity時，關閉fd並回`SAFE_OPEN_UNAVAILABLE`或`SOURCE_CHANGED`，不退回不受保護的path stream。ZIP完成後再掃一次完整manifest，新增、刪除或替換entry都使deploy停止。這個fallback的安全點是資料從已驗證fd讀取，而不是在檢查後再次follow path。

Yazl的source stream error、destination error與abort都匯入同一個promise。任何entry失敗會destroy ZIP output、關閉目前fd，等待pipeline settled後才清temp。

Temp root以`mkdtemp`建立mode `0700`，ZIP file使用exclusive create與`0600`。Prepared artifact實作`dispose()`，command以`await using`或try/finally在success、preflight error、HTTP error、timeout、SIGINT與SIGTERM後呼叫。對使用者提供的HTML/ZIP永不刪除。

## Artifact No-index Policy

Artifact Fastify instance在最前面的`onRequest` hook設定header，讓所有可解析request後續的route、framework 404與error handler response都繼承：

```http
X-Robots-Tag: noindex, nofollow, noarchive, nosnippet
```

`GET /robots.txt`與`HEAD /robots.txt`回：

```text
User-agent: *
Disallow: /
```

Header是主要保證，因為robot不一定先讀robots.txt；robots.txt提供crawler discovery policy。不能修改使用者HTML或依賴meta tag。Private/shared狀態與owner read authorization留給Auth feature；本次只落實所有目前Artifact都不應被索引。

Malformed URL在Fastify route hooks前失敗，因此Artifact server另設定`onBadUrl`，直接在raw response加同一個header再回400。Artifact error handler在送500前也呼叫同一個`setNoIndexHeader` helper，避免未來hook順序重構漏掉。保證範圍是Artifact Fastify產生的所有HTTP response，包括root 308、GET/HEAD內容與asset、ordinary 404、bad URL 400、handler 500及robots.txt；Node HTTP parser在Fastify接管前拒絕的connection-level錯誤不屬於application response。

## PM Journey Data Flow

### Journey 1：Fire-and-forget 建立新 Site

1. `runCli`解析path、output mode與API URL；ArtifactPreparer在本機驗證HTML/ZIP，或把directory串流到temp ZIP。
2. CLI adapter建立保留filename的`File`，generated `createSite`組成multipart並以5分鐘timeout送出。
3. Controller streaming到server staging，使用route contract驗fields，再呼叫PublishingService。
4. Service完成prepare後產生Site/deployment UUID，填入UUID name/slug default與retention policy；Storage promote後Repository在單一transaction寫Site、Version 1、label與retention。
5. Adapter只接受201並以Zod parse；renderer輸出URL、Site ID與version。CLI finally清除自己的temp ZIP；沒有project config被寫入。

### Journey 2：更新既有 URL

1. CLI把UUID或URL正規化，ArtifactPreparer先完成本機驗證與必要的directory打包。
2. CLI在upload前呼叫`getSite`或`getSiteBySlug`取得canonical Site與最新active deployment；generated `createDeployment`接著送artifact、label、expected active ID與optional force。
3. Server prepare/promote後，Repository transaction比較active ID。相同才新增下一版並切換；不同回conflict。
4. Conflict使Service刪除promoted directory並保留原active/history；HTTP回409 `STALE_DEPLOYMENT`。
5. CLI一般模式映射exit 4。使用者重新執行並明確`--force`時，仍先resolve目前Site，但Repository略過active比較；其他安全與lifecycle條件不變。

### Journey 3：查看 history 並 rollback

1. `page history` resolve Site並顯示API回傳的version、required label、createdAt與active。
2. `page rollback <target> 2`從同一份detail找Version 2的deployment ID；不存在就停止，不發mutation。
3. Generated rollback operation送deployment ID；既有Repository transaction切換active與retention activity，不insert deployment。
4. Adapter Zod parse完整Site；renderer顯示rollback後active，Artifact URL保持API回傳值。

### Journey 4：AI Agent 串接部署結果

1. Pre-parser在Commander前確認`--json`，所有parse/preflight/remote error都走JSON renderer。
2. Deploy成功只在stdout寫一個`{ "ok": true, "data": ... }`，stderr不混入progress；data來自已通過Zod的Site與Deployment。
3. 失敗只寫一個stable error document，details必為object並使用分類exit code；不輸出部分URL/version。
4. Signal abort先結束stream/fetch並清temp，再以標準signal exit code結束。

### Journey 5：API contract 變更

1. 維護者修改Zod route contract與handler，不直接改OpenAPI/generated file。
2. `pnpm api:generate`從真實route registrar產生canonical OpenAPI 3.1，再由Orval產生Fetch client。
3. `pnpm api:check`在temp重產並byte-compare；route、multipart field、status或schema任何drift都使gate失敗。
4. Web與CLI adapters在compile time接收generated變更，runtime tests再驗exact status、multipart filename與Zod malformed response。
5. Web與CLI Journey integration tests通過後才能交付。

## Build Sequence

1. **Additive infrastructure**：建立`packages/artifact-policy`、route contract helper、OpenAPI document builder與generation script；先讓現有route行為不變，產出baseline spec。
2. **Additive persistence**：套用Migration 004，Repository讀寫nullable label並在response映射required default；既有deployment與Demo不變。
3. **Breaking API unit**：同時實作create optional defaults、initial retention fields、publish expected ID/CAS、required error details與slug resolver；更新Web adapter/tests後才結束此logical unit。
4. **Generated client unit**：commit OpenAPI與Orval output，建立`packages/api-client`，把Web transport換到generated operation，保留`SiteApi`與runtime Zod。
5. **CLI foundation**：實作grammar、renderer、exit code、target、config、anonymous credential、timeout與browser boundary；尚未接deploy時先完成UT。
6. **Artifact deploy**：實作HTML/ZIP preflight、directory yazl pipeline、temp/signal cleanup與全部remote commands。
7. **No-index與integration**：加入Artifact header/robots、五條PM Journey IT、real multipart filename與CAS compensation tests。
8. **Final actual-spec spike與delivery gates**：以Node 24.14.0、TypeScript 7.0.2、Vite 8.2.1對最終OpenAPI重跑Orval、兩次byte stability、API client typecheck、Web build、built CLI與multipart filename；接著把`api:check`納入root gate，更新acceptance與operations，再跑build、typecheck、test、coverage、acceptance及demo check。

每個logical unit可獨立commit。第3步是唯一wire-breaking unit，不能只上Server而留下舊Web；其他步驟保持additive或internal refactor。

## Test Strategy

### Unit tests

| 範圍                   | 使用真實元件                                         | 可替換邊界                                      | 保護的regression                                                                                                                                                                                                                                                                               |
| ---------------------- | ---------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Route contracts        | 真Zod、真Swagger transform                           | Service placeholders                            | operationId、multipart required/optional、3.1 binary schema、每個status與required details                                                                                                                                                                                                      |
| Repository             | 真SQLite temp DB與真migration                        | Clock/IDs以輸入控制                             | label backfill mapping、CAS success/conflict/force、conflict不配置version或更新retention                                                                                                                                                                                                       |
| PublishingService      | 真service state machine                              | Fake repository/storage、deterministic ID/clock | UUID defaults、retention、label、stale promotion compensation與cleanup failure handling                                                                                                                                                                                                        |
| Shared artifact policy | 真path/manifest logic                                | 無                                              | traversal、NFC/case collision、dotfile、symlink metadata、file-child conflict、root index與extensions                                                                                                                                                                                          |
| CLI parser/renderer    | 真Commander與renderer                                | Fakecommand dependencies、memory streams        | global option位置/duplicate、JSON純度、quiet限制、exit mapping、delete confirmation；分別驗`deploy --to … --name …`、`deploy --to … --days …`、`deploy --to … --forever`、`deploy --force`缺`--to`、`config get --api-url …`與`config list --api-url …`，每個case都exit 2且API adapter零次呼叫 |
| Target/config          | 真URL/Zod、temp filesystem config                    | env/cwd注入                                     | URL grammar與encoded slug normalization、response slug/origin match、foreign-origin lookup後零mutation、precedence、empty env failure、set/get/list/unset、missing unset、permission、atomic replace/delete與failure保留舊file                                                                 |
| ArtifactPreparer       | temp real files、真yauzl/yazl與Node file-backed Blob | injected signal、scan/open barrier              | HTML/ZIP/directory、禁止buffer API、deterministic ZIP、symlink/regular-file swap、跨平台safe-open fallback、source changed、stream error與每條cleanup path                                                                                                                                     |
| Web/CLI adapter        | 真generated functions、FormData、Zod                 | recording fetch                                 | path/method、filename、exact status、error details、malformed JSON/schema、credential與timeout                                                                                                                                                                                                 |

UT不assert generated檔案每一行，也不以mock call count取代observable state。Default label、exit code與timeout expected values來自PM/本架構常數，不從SUT輸出反推。

### Integration tests按PM Journey建立causal chain

1. **Journey 1**：compiled CLI command engine + dynamic真Management/Artifact listeners + temp SQLite/filesystem。從directory deploy開始，確認UUID ID/name/slug、Version 1、label、retention、fixed URL與nested assets可讀；再確認cwd沒有`.openpage.json`。
2. **Journey 2**：建立Site後啟動兩個合法client都讀同一active。Client A更新成功；Client B用舊expected上傳得到409/exit 4，DB history、active與filesystem沒有B的deployment；B force重試成功且URL不變。另把Site推進Expired後以force更新，仍回`SITE_EXPIRED`且history/files不變；built CLI以force提交本機unsafe source時preflight不發request，direct HTTP再以`force=true`提交unsafe ZIP並確認Server仍回422、metadata/files不變。
3. **Journey 3**：建立三版、history取得label，再用CLI version 2 rollback。確認deployment count不增加、active改為既有ID、Artifact response內容是Version 2。
4. **Journey 4**：以child process執行built `page --json`，捕捉真stdout/stderr/exit。Success JSON能餵下一個show command；invalid directory、404、conflict與network timeout各只有一份error JSON且沒有部分成功資料。
5. **Journey 5**：以最終actual spec連續生成兩次並byte-compare，再驗committed `api:check`成功；在temp修改actual route輸出或committed copy，spec drift與client drift各自使check失敗。Generated client在Node 24.14.0／TS 7.0.2 typecheck、Web Vite 8.2.1 build及CLI multipart runtime全部通過。

另有real HTTP multipart測試直接檢查Server收到的HTML與ZIP filename，不用檢查`FormData`內部implementation。File-backed test在upload、single-file與extracted limits提高的isolated server分別使用128 MiB HTML與128 MiB stored ZIP，Server讀滿1 MiB後暫停；child透過IPC回報baseline與pause期間RSS，assert增量低於64 MiB且command尚未完成。恢復read後完成upload，證明memory不隨完整source size成長且transport遵守backpressure。ArtifactPreparer unit以injected `openAsBlob` factory回傳`arrayBuffer()`會立即失敗但`stream()`可讀的Blob，證明adapter不走buffer API；production module不匯入`readFile`。

Directory TOCTOU test在scan與lazy open之間設barrier，分別把entry換成指向root外sentinel的symlink與另一個regular file；兩者都回`SOURCE_CHANGED`/`SAFE_OPEN_UNAVAILABLE`，ZIP與request不含替換內容，所有fd及temp都關閉。POSIX另assert走`O_NOFOLLOW`；其他平台執行fstat/lstat identity fallback，若平台不提供stable identity則assert安全拒絕，不skip成不受保護的path read。

Artifact no-index IT逐一驗root GET 308、root HEAD 308、HTML GET/HEAD、asset GET、ordinary 404、malformed URL 400、forced handler 500、robots GET/HEAD都有完整`X-Robots-Tag`；robots body精確為`User-agent: *\nDisallow: /\n`，所有HEAD無body。Malformed URL case經dynamic listener送raw malformed target，確實走`onBadUrl`而非`inject`正規化；forced 500只在test app註冊throwing route，不加入production surface。

### Built CLI acceptance matrix

Acceptance執行`apps/cli/dist`的compiled code，不從TypeScript source直接呼叫。一般case安裝tarball後spawn真正`page`bin；需要隔離OS browser或user config的case由child driver import built `dist/cli.js`，注入`DefaultBrowserLauncher`的deterministic OpenUrl child、ConfigStore root、captured streams，以及用來驗證reserved exit 5輸出契約的CredentialProvider。CredentialProvider fixture不代表production已有Auth path；除此之外不能用它製造一般internal error。Exit 1由ConfigStore boundary的非預期失敗驗證。Main另有bin smoke驗shebang、argv、signal forwarding及final exit code，因此driver不會繞過command/parser/renderer。

| Case                          | 因果流程與assertion                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create options                | `page deploy index.html --name "Report" --label "First" --days 30 --json`建立一個Site，show/history回name、label、30天；另一個`--forever`建立不同UUID Site且expiresAt為null；days+forever在network前exit 2                                                                                                                                                                                            |
| Fire-and-forget與source forms | HTML、既有ZIP、directory各自不帶`--to`建立新UUID URL；directory nested assets可讀；每次再跑都建立新Site                                                                                                                                                                                                                                                                                               |
| List latest state             | 建立至少兩個Site，更新其中一個後執行`page list`。Human output以完整字串fixture驗一個header與兩個Site rows（Site ID、name、lifecycle、updatedAt、Artifact URL），更新Site的row反映新updatedAt；`page list --json` stdout exact shape為`{ "ok": true, "data": { "sites": SiteSummary[] } }`且沒有額外top-level key，其中updated Site的`activeDeploymentId`、`updatedAt`與隨後`page show --json`完全相同 |
| Update/conflict/force         | 兩client stale chain回exit 4且無半成品；force retry成功。Expired target加force仍拒絕；unsafe path/ZIP加force仍拒絕且Server metadata/files不變                                                                                                                                                                                                                                                         |
| History/rollback              | 建立三版、history顯示explicit/default labels，rollback version 2後deployment count不變且Artifact內容回到v2                                                                                                                                                                                                                                                                                            |
| Retention/restore/delete      | finite Site透過isolated controllable clock到Expired，built CLI restore成功；grace equality後restore exit 3；retention days/forever反映API；delete缺yes無request，帶yes後404且slug可重用                                                                                                                                                                                                               |
| Open modes                    | Human與quiet都把API回傳的canonical Artifact URL交給launcher；human顯示摘要，quiet只顯示URL。JSON回`opened:false`且launcher零次；`open`／PowerShell／`pwsh`的late nonzero、`xdg-open`在handoff window內nonzero、spawn rejection與timeout都回exit 8且stdout不輸出成功文案或URL；`xdg-open`與未知launcher在handoff後仍存活則成功且不kill child                                                           |
| Config lifecycle              | isolated user root依序set→get→list→unset→get→list→再次unset；確認stored/effective/source與`removed true/false`。另驗flag→env→user→default precedence、empty env error、malformed config不被unset、rename/fsync failure回error且舊bytes不變、post-commit tombstone可於下次operation清理                                                                                                                |
| Output/error                  | human、JSON、quiet對success與local/server/network/browser failure維持stdout/stderr contract及exit 1至8分類；JSON output可直接餵show command                                                                                                                                                                                                                                                           |
| SIGINT/SIGTERM                | 以unique temp root對slow upload各跑一次built child；看到Server首chunk後送SIGINT或SIGTERM。JSON mode輸出單一`INTERRUPTED` document，human/quiet只在stderr報中斷；exit分別130/143，Server無Site/Version，CLI temp空、fd關閉且child在bounded timeout內結束                                                                                                                                               |

Config atomic test另覆蓋不存在file的unset不建立directory/file並回`removed:false`；existing config的unset只移除`apiUrl`所代表的單欄位file，不留下可被loader誤讀的empty object。

IT使用真SQLite、filesystem、Fastify listeners、ZIP library與built CLI；只替換clock、ID、browser launcher及外部OS browser。測試不連公司API，也不依賴user config、wall clock或既有data directory。

本節定義developer UT/IT，不定義QA案例。QA仍只依PM文件從CLI entry point獨立設計L1至L4。

## Coverage 與交付 Gate

- Server維持現有global 80%，repositories/services/storage 90%。新OpenAPI與controller code納入global threshold。
- Web維持現有threshold；generated client排除coverage，Web adapter不可排除。
- `apps/cli` global 80%；`commands/`、`api/`、`artifacts/`、`config/`、`output/`與`targets/`各90%。只有shebang composition `main.ts`可由built-binary smoke test取代branch coverage。
- `packages/artifact-policy` statements/lines/functions/branches皆90%。
- `packages/api-client/src/generated/**`不設coverage數字；以generation drift、typecheck、Vite build、Node 24 runtime multipart與兩個consumer integration證明。

Root gates新增：

```bash
pnpm api:generate
pnpm api:check
pnpm build
pnpm typecheck
pnpm test
pnpm coverage
pnpm acceptance
pnpm demo:check
```

`pnpm test`包含`api:check`或等價mandatory script，避免開發者只跑workspace Vitest而漏掉drift。`pnpm acceptance`執行上方built CLI matrix，不以單一happy path取代create options、restore、open modes、config lifecycle、force safety與signals。所有listener、temp config/data、fd與child process都用dynamic port及bounded cleanup。
