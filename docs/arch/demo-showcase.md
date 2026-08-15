# 單一 Demo Artifact 架構

## Demo 使用既有發布與讀取路徑

Demo 是一個真正發布的 artifact site，不是 management SPA 的 `/demo` route。

```text
Management Dashboard (localhost:3000)
  └─ compact Demo entry
       └─ Artifact Server (127.0.0.1:3001)
            └─ /s/demo/
                 ├─ examples/pure-html/
                 ├─ examples/photo-site/
                 └─ examples/multi-page/
                      └─ details/
```

`/s` 是 artifact server 的 site route prefix，`demo` 是保留 slug。`sites.is_system` 是持久化 ownership marker，API response 以 `isSystem` 回傳；管理 create 一律寫入 `false`，只有內部 seed path 能建立 `true`。Demo 其餘行為沿用既有 `deployments`、filesystem storage 與 active deployment pointer。

## 一份 ZIP 包含首頁與三個巢狀範例

新增 `examples/demos/demo-site/` 與可重建的 `examples/demos/demo-site.zip`：

```text
demo-site/
├── index.html
├── assets/
│   ├── shared.css
│   └── shared.js
├── data/
│   └── metrics.json
└── examples/
    ├── pure-html/
    │   └── index.html
    ├── photo-site/
    │   ├── index.html
    │   └── assets/
    │       ├── app.js
    │       ├── photo.png
    │       └── styles.css
    └── multi-page/
        ├── index.html
        ├── data/
        │   └── metrics.json
        ├── details/
        │   └── index.html
        └── assets/
            ├── app.js
            └── styles.css
```

所有 archive entries 使用既有 allowlist。每個目錄都有 `index.html`，因此既有 directory-index routing 可以直接服務。No-as-a-Service 只由 photo page 的 JavaScript 呼叫，回傳值以 `textContent` 顯示。

## Seed 指令以固定網址更新 Demo

Demo 由 idempotent `pnpm demo:seed` 指令維護，不在 application startup 靜默修改資料：

1. 查詢 slug `demo`。
2. 不存在時以 system marker 建立 site 並發布 `demo-site.zip`。
3. 已存在但沒有 system marker 時停止，不能接管一般內容。
4. 已存在且內容未變時保持 current deployment，不新增版本。
5. 已存在且內容有變時發布新 deployment，固定 URL 不變。

指令使用既有 service、repository 與 storage 邊界，不直接寫 SQL 或 artifact directory。新 Demo 驗證完成後，才以精確 IDs 刪除三筆舊 Demo；`123` 不得被清理流程選中。

## Dashboard 只給 Demo 一個精簡入口

Dashboard ViewModel 載入包含 `isSystem` 的 site list；View 只把 system marker、名稱與 slug 都符合的 Demo 分組：

- `demo`：緊湊的橫向「功能 Demo」入口，只提供開啟固定 artifact URL。
- 其他 sites：沿用既有卡片、detail navigation 與 delete 操作。

沒有 marker 的 `demo` 與 `demo-*` 都維持一般內容。Seed 建立 system Demo 後，一般 create 會因 slug uniqueness 回 409。

Demo 不進入一般 detail page，因此 UI 不提供 delete、update、history 或 rollback。底層仍使用既有資料模型，讓 seed 指令可以發布新版。

## 變更不影響一般發布流程

### 新增

- `examples/demos/demo-site/**`
- `examples/demos/demo-site.zip`
- Demo seed/upsert 指令
- `sites.is_system` migration 與 response field
- 對應的 artifact 與 Journey tests

### 修改

- Dashboard View：把 `demo` 和一般 sites 分組，呈現精簡入口。
- README 與 operations：說明 `/s/demo/`、ZIP rebuild、seed/update 與舊 Demo cleanup。
- 必要的 package scripts。

### 不修改

- Artifact `/s/:slug[/...]` routing。
- ZIP validation、安全限制與 MIME registry。
- 一般 site create、update、rollback、delete 流程。

## 測試要跨過真實發布邊界

### Developer tests

- Demo ZIP contract test：root index、三個 directory indexes、所有 local references、JSON、allowlist、CRC 與 deterministic rebuild。
- Dashboard View test：`demo` 只顯示 compact entry，不顯示一般 card actions；非 Demo sites 保持原有 navigation與 delete。
- Seed integration test：create、unchanged no-op、changed publish；每次 URL 都是 `/s/demo/`，且不直接寫 SQL 或 filesystem。
- Artifact integration test：使用真 filesystem、SQLite 與 listener，驗證三個 nested pages、PNG、CSS、JavaScript、JSON bytes 與 MIME。
- Cleanup acceptance：新 Demo 正常後，精確刪除三個舊 IDs；assert `123` 仍存在。

### Required gates

- `pnpm build`
- `pnpm typecheck`
- `pnpm test`
- `pnpm coverage`
- `pnpm acceptance`
- 使用真 listener 與 curl 走 `/s/demo/`、三個 nested examples 與 Dashboard site list。

### QA

獨立黑箱 QA 從 Dashboard 開始，驗證 compact entry、三個 nested examples、外部 API success/error affordance、手機寬度、直接 URL refresh，以及一般 site `123` 未受影響。

## 完成時只剩一筆 Demo site

- 系統只有一筆保留 Demo site，固定 URL 為 `/s/demo/`。
- 三種能力在同一 artifact 的巢狀頁面可用。
- Dashboard Demo 比重低於一般發布內容。
- 舊三筆 Demo records 已安全移除，`123` 保留。
- Developer gates、真 listener acceptance、review 與 QA 全部通過。
