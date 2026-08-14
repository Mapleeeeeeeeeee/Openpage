# Demo Showcase — Codebase Explore

## 建議邊界

- 新增純前端 `/demo` 長頁，不建立 site、deployment 或新的 API model。
- 以 Vite `publicDir` 指向既有 `examples/`，直接提供範例下載與展示資產，避免複製後漂移。
- Production management server 為 `/demo` 與 `/demo/` 提供 SPA fallback；development 延用 Vite history fallback。
- Dashboard 導覽列提供 Demo 入口；已發布內容清單仍只使用 API 回傳的 sites，不加入 slug filter 或內建 Demo 資料。
- 三筆既有 Demo records 在實作驗證後以精確 site ID 刪除，保留使用者建立的 `123`。

## 相關檔案

- `apps/web/src/app.tsx`：pathname router、history、popstate 與 view dispatch。
- `apps/web/src/views/dashboard-page.tsx`：Dashboard topbar 與導覽 intent。
- `apps/web/src/styles.css`：shell、topbar、panel、button 與 responsive primitives。
- `apps/web/vite.config.ts`：加入 `publicDir` 的位置。
- `apps/server/src/app.ts`：production static files 與 SPA fallback。
- `apps/web/src/app.test.tsx`：direct route、pushState、popstate 測試模式。
- `apps/web/src/views/dashboard-page.test.tsx`：導覽 intent 測試模式。
- `apps/server/src/app.test.ts`：production SPA fallback integration test。
- `examples/demos/`：單一 HTML、照片 ZIP、多頁 ZIP、JSON 與下載來源。

## 新增元件

- `apps/web/src/views/demo-page.tsx`：單頁展示、下載入口及外部 API 狀態。
- `apps/web/src/views/demo-page.test.tsx`：可觀察 UI 行為與錯誤路徑。

## 可重用資產

- `/demos/single-html.html`
- `/demos/photo-site.zip`
- `/demos/multi-page.zip`
- `/demos/photo-site/assets/photo.png`
- `/demos/multi-page/data/metrics.json`

## 風險

- 不使用 iframe 執行完整範例，避免 Demo script 與管理介面共享 origin 後可接觸管理 API。
- No-as-a-Service 是第三方依賴，必須有 loading、success、error 與 retry；回應以文字呈現。
- ZIP source 與 committed ZIP 需由 README 的 deterministic rebuild command 維持一致。
- Demo route 不應因 component mount 而執行管理 API 寫入。

## CLAUDE.md

目前沒有 project-level `CLAUDE.md`。這次沒有新增值得跨功能保存的穩定 convention，因此不建立新的 CLAUDE.md。
