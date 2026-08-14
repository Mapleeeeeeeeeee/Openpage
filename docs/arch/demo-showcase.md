# Demo Showcase 架構

## Demo 會由管理前端直接提供，不再建立發布紀錄

新增純前端 `/demo` 頁面，把現有三組範例的能力、操作與下載入口放在同一個長頁。範例檔仍以 `examples/demos/` 為單一來源，由 Vite 的 `publicDir` 在開發環境提供，build 時複製到管理前端輸出目錄；Demo 不呼叫發布 API，也不建立 site 或 deployment。

頁面不使用 iframe。若把範例 HTML 放進同 origin iframe，範例 JavaScript 仍可能存取管理 API；即使加 sandbox，也會讓展示行為和實際 artifact 不一致。Demo 改以 React 元件呈現各能力的代表結果，並提供原始 HTML 與 ZIP 下載。

既有三筆 Demo records 不透過 migration、slug filter 或啟動程式處理。功能驗證完成後，操作人員依精確 site ID 刪除這三筆資料，再確認使用者建立的內容仍存在。

## 檔案變更集中在前端 route、靜態資產設定與 production fallback

### 建立

```text
apps/web/src/
├── view-models/
│   ├── use-demo-showcase.ts
│   └── use-demo-showcase.test.ts
└── views/
    ├── demo-page.tsx
    └── demo-page.test.tsx
```

### 修改

```text
apps/web/
├── index.html
├── vite.config.ts
└── src/
    ├── app.tsx
    ├── app.test.tsx
    ├── styles.css
    └── views/
        ├── dashboard-page.tsx
        └── dashboard-page.test.tsx

apps/server/src/
├── app.ts
└── app.test.ts
```

`examples/demos/` 保持原路徑，不複製進 `apps/web`，也不修改 ZIP 內容。若實作過程需要更新範例來源，應同時依 README 現有 deterministic rebuild command 重建對應 ZIP；這不屬於本功能的預設變更。

## 每個責任面只有一個資料來源

| 責任面 | Owner | 邊界 |
|---|---|---|
| Pathname routing | `app.tsx` | 辨識 `/demo` 與 `/demo/`、處理 history/popstate；不載入 Demo 資料 |
| Demo UI | `demo-page.tsx` | 呈現能力區塊、下載連結及 loading/success/error；不直接寫 management API |
| Demo state | `use-demo-showcase.ts` | 讀取同源 JSON、呼叫 No-as-a-Service、驗證 response、處理 timeout/retry 與重複請求 |
| Static assets | `vite.config.ts` + `examples/demos/` | 將既有範例公開在 `/demos/*`；不建立 artifact record |
| Production fallback | `apps/server/src/app.ts` | 讓 `/demo` 與 `/demo/` 回傳 SPA `index.html`；不把未知 route 導向 Demo |
| Dashboard entry | `dashboard-page.tsx` | 提供 `/demo` 導覽入口；site list 仍只呈現 `GET /api/sites` 回傳資料 |

`App` 目前在所有 route 都建立 `useDashboard()`。實作時把需要 Dashboard ViewModel 的 route 放進獨立子元件，讓 `/demo` 不會因 mount 而查詢 site list。這個元件邊界也保證 Demo 在管理 API 暫時不可用時仍能顯示靜態說明與下載入口。

## 前端介面只涵蓋兩個唯讀請求

Demo 沒有新的 backend API 或 shared contract。前端 ViewModel 接受可替換的 fetch transport，production 使用綁定 `globalThis` 的 browser fetch，測試傳入 fake transport。

```ts
type DemoMetrics = {
  publishedPages: number;
  localAssets: number;
  externalRequests: number;
};

type DemoShowcaseViewModel = {
  metrics: DemoMetrics | null;
  metricsError: string | null;
  reason: string | null;
  reasonError: string | null;
  isLoadingMetrics: boolean;
  isLoadingReason: boolean;
  requestReason(): Promise<void>;
  retryMetrics(): Promise<void>;
};

type FetchTransport = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;
```

ViewModel 只呼叫：

| Method | URL | 驗證 |
|---|---|---|
| `GET` | `/demos/multi-page/data/metrics.json` | 三個欄位都必須是有限且不小於零的 number |
| `GET` | `https://naas.isalman.dev/no` | HTTP success 且 `reason` 是 trim 後非空字串 |

No-as-a-Service 請求使用 `AbortController` 與 10 秒 timeout。同一時間只允許一個請求；成功與錯誤都解除 loading，錯誤訊息提供重試。外部回傳內容只交給 React 文字節點，不使用 `dangerouslySetInnerHTML`。

下載入口使用固定的 same-origin URL，不經 API 產生：

```text
/demos/single-html.html
/demos/photo-site.zip
/demos/multi-page.zip
```

展示圖片與資料也從 `/demos/*` 讀取。Vite 設定把 workspace root 的 `examples/` 指定為 `publicDir`，因此來源路徑 `examples/demos/photo-site/assets/photo.png` 對外是 `/demos/photo-site/assets/photo.png`。Production build 會把相同結構複製到 `apps/web/dist/demos/`，由既有 `@fastify/static` 提供。

## 三條 Journey 都不會進入發布流程

### Journey 1：查看完整展示

1. Dashboard 的 Demo 入口呼叫既有 `onNavigate("/demo")`。
2. `App` 將 pathname 解析為 `demo` route，只 mount `DemoPage` 與 `useDemoShowcase`。
3. 頁面直接引用本地圖片，並讀取同源 metrics JSON；任一資產失敗只影響所屬區塊。
4. 使用者要求拒絕理由時，ViewModel 呼叫 No-as-a-Service，將狀態更新為 loading、success 或 error。
5. 瀏覽器停用 JavaScript 時，`index.html` 的 `<noscript>` 顯示用途說明與三個靜態下載連結；互動範例維持不可用。

### Journey 2：取得可上傳範例

1. 使用者選擇單一 HTML、照片 ZIP 或多頁 ZIP。
2. 瀏覽器直接向 management origin 的 `/demos/*` 下載 committed file。
3. 請求由 Vite dev server 或 production `@fastify/static` 處理，不經 site controller、repository 或 artifact storage。

### Journey 3：管理正式內容

1. Dashboard mount 後仍由 `useDashboard` 呼叫 `GET /api/sites`。
2. View 逐筆呈現 API response，不插入內建 Demo，也不以 slug 隱藏資料。
3. `/demo` mount 不建立 `useDashboard`，且 Demo ViewModel 沒有 management write endpoint。
4. 功能與下載驗證通過後，操作人員記錄目前 site list，以三筆既有 Demo 的精確 site ID 逐筆刪除，再重新查詢 list；只有這三筆可以消失。

清理是一次性操作，不提交自動刪除程式。若無法確認精確 ID，就停止清理，不能用名稱或 slug 的模糊比對代替。

## Production 只為已知 SPA route 加 fallback

Development 沿用 Vite history fallback。Production 在現有 `/sites/*` fallback 之外，明確註冊 `/demo` 與 `/demo/`，兩者都回 `index.html`。`/demos/*` 先由 static plugin 配對實體檔案；缺少的資產維持 404。其他未知 route 不應回 Demo 頁。

這項變更不修改 artifact server、SQLite schema、repository、PublishingService、shared contracts、上傳限制或 origin 隔離。

## Build 依三個可獨立驗收的階段進行

1. **靜態資產與 server fallback**：設定 Vite `publicDir`，加入 production `/demo` fallback，確認開發與 production 都能取得三個下載檔及既有圖片、JSON。
2. **Demo state 與 page**：完成 ViewModel 和單頁 View，涵蓋純 HTML、相對圖片、分離的 CSS／JavaScript、同源 JSON、多頁相對路徑及跨來源 API；完成各自 developer tests。
3. **Routing、navigation 與 cleanup**：加入 `/demo` route 和 Dashboard 入口，確認 Demo route 不建立 Dashboard ViewModel；完成 build 與 Journey integration 後，再以精確 site ID 清理舊 Demo records。

前一階段通過測試後才進下一階段。舊 Demo records 在最後清理，避免 UI 尚未可用時先移除現有範例入口。

## Developer tests 驗證行為，不呼叫真實第三方服務

### Unit tests

Unit tests 使用 jsdom 與 fake fetch transport，不使用 SQLite、filesystem、server listener 或外部網路：

- `app.test.tsx` 驗證 direct `/demo`、`/demo/`、Dashboard 導覽、back/forward；route 為 Demo 時 management site API 不被呼叫，未知 route 不顯示 Demo。
- `use-demo-showcase.test.ts` 驗證 metrics schema、No-as-a-Service success、HTTP error、malformed JSON、空白 reason、timeout、retry，以及 pending 時重複操作不會產生第二個請求。Expected values 來自 PM contract 與 committed metrics fixture，不從 SUT 輸出反推。
- `demo-page.test.tsx` 驗證所有能力說明與三個確切下載 URL 可見；操作 API 範例時顯示 loading、成功或可重試錯誤。以文字節點檢查惡意 API 字串，不斷言 CSS class、內部 state 或 callback call count。
- `dashboard-page.test.tsx` 驗證 Demo 入口發出 `/demo` navigation intent，且 site list 內容完全由傳入 ViewModel 決定。

### Integration tests

Integration tests 使用 Fastify inject 或 ephemeral production listener，不呼叫 No-as-a-Service：

- `apps/server/src/app.test.ts` 的 production fixture 加入 `demos/` 靜態檔，驗證 `/demo` 與 `/demo/` 回 SPA index、三個下載 path 回 200 且 bytes 不變、缺少的 `/demos/*` 回 404、未知 route 不會誤回 Demo。
- Journey 1 的前端整合把 fake transport 回應帶入 ViewModel，再由頁面顯示具體 metrics 與 reason，保留「使用者操作 → request response → 可見結果」的因果鏈。
- Journey 2 從 production management listener 下載三個檔案，比對 committed fixture 的 bytes 或 checksum；這條測試涵蓋 Vite build output 時，由 build 驗證 `publicDir` 複製結果，server IT 只負責靜態服務行為。
- Journey 3 在進入 `/demo`、讀 metrics 與下載檔前後比較 `GET /api/sites` response，確認沒有新增、更新或刪除 site/deployment。測試自建 temporary database，不依賴本機現有 Demo records。

Developer tests 不以真實第三方 API 可用性作為 pass condition。外部 API 的瀏覽器 CORS、實際 loading 與 retry 由 QA 依 PM 文件從使用者入口驗證。`pnpm test`、`pnpm typecheck`、`pnpm build`、coverage 與既有 `pnpm acceptance` 都必須通過；既有 backend Journey 仍是發布功能沒有被這次前端變更破壞的回歸證據。

## 架構完成條件

- `/demo` 與 `/demo/` 在 development 和 production 可直接開啟及重新整理。
- 單頁同時呈現核心能力、三個下載入口、同源 JSON 與跨來源 API 狀態。
- Demo route 不呼叫 management write API，也不建立任何 site 或 deployment。
- Dashboard 不加入內建資料或 slug filter；清理舊 Demo records 後，只顯示資料庫中的正式內容。
- 缺少靜態資產或外部 API 失敗時，其他 Demo 區塊與下載仍可使用。
- 沒有 iframe、`dangerouslySetInnerHTML` 或可讓外部文字變成 HTML 的路徑。
- 新增測試通過，既有 build、typecheck、coverage 與 acceptance 維持通過。
