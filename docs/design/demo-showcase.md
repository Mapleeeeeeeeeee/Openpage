# 單一 Demo Artifact Site

## Demo 收斂成一個真實發布站

目前三組 Demo 各自以一般 site 發布，和使用者內容在 Dashboard 中占相同比重。Demo 會保留給所有人查看，但改成一個 slug 為 `demo` 的 site，固定網址為 `http://127.0.0.1:3001/s/demo/`。

`/s/` 是 artifact server 的 site route prefix；`demo` 是這個 site 的 slug。三種範例收在同一份 ZIP：首頁總覽、純 HTML、照片與外部 CSS/JavaScript、多頁面與 JSON fetch。

Dashboard 會把標記為 system site 的 `demo` 從一般卡片清單分開，顯示成精簡的「功能 Demo」入口。Demo 仍可由所有能連到 artifact server 的人直接瀏覽，不需要登入。一般使用者建立的同名 site 不會取得 system marker，也不會被 seed 接管。

## 使用者從一個入口查看三種能力

### Journey 1：從 Dashboard 查看 Demo

1. 使用者打開 Dashboard。
2. 頁面以精簡入口顯示「功能 Demo」，不把它當成一般發布卡片。
3. 使用者開啟入口後前往 `/s/demo/`。
4. Demo 首頁列出三種能力並可進入巢狀頁面。

### Journey 2：驗證實際 artifact 能力

1. 使用者開啟 `/s/demo/examples/pure-html/`，看到單一 HTML 可承載的樣式與互動。
2. 使用者開啟 `/s/demo/examples/photo-site/`，看到 HTML 正確引用相對 PNG、外部 CSS 與 JavaScript；JavaScript 可呼叫允許 CORS 的第三方 No-as-a-Service API。
3. 使用者開啟 `/s/demo/examples/multi-page/`，可進入巢狀頁面並由相對路徑讀取同源 JSON。
4. 所有頁面都能返回 Demo 首頁，網址與相對資源在重新整理後仍有效。

### Journey 3：管理一般發布內容

1. Dashboard 一般內容區呈現非 system sites；沒有 system marker 的 `demo` 仍是一般內容。
2. Demo 入口保持精簡，不隨版本數量擴張。
3. 使用者建立、更新、rollback 或刪除一般 site 的流程不變。

## Demo 不能取得管理能力

- 第三方 API 無法連線時，只顯示可重試錯誤，其他 Demo 仍可使用。
- 外部 API 文字只能以文字節點顯示，不得注入 HTML。
- Demo ZIP 遵循既有副檔名、Zip Slip、檔案數、路徑深度與解壓大小限制。
- Demo 不從 artifact origin 呼叫 management API；artifact server 不開 CORS，也不暴露 management routes。
- Dashboard 不提供 Demo 的 update、rollback 或 delete 操作。Demo 更新由 seed 指令維護。

## 這次不做的項目

- 影片與 HTTP Range Requests。
- 新增登入或權限模型。
- 保證第三方 No-as-a-Service 永久可用。
- 保留舊三個 Demo artifact URLs。
- 新增可由管理 API 設定的 site 類型。

## 驗收條件

- Given 服務已啟動 / When 使用者開啟 Dashboard / Then 只看到一個精簡 Demo 入口與一般發布內容區。
- Given 使用者開啟 Demo 入口 / When artifact server 回應 / Then 固定 URL 是 `/s/demo/`，並能進入三個巢狀範例。
- Given Photo Demo 載入 / When 瀏覽器解析頁面 / Then 相對 PNG、CSS、JavaScript 可用，第三方 API 成功或顯示可重試錯誤。
- Given Multi-page Demo 載入 / When 使用者進入巢狀頁並重新整理 / Then 頁面與相對 JSON 仍可讀取。
- Given Dashboard 有 site `123` / When Demo 收斂完成 / Then `123` 仍存在，舊三筆 Demo records 已移除。
- Given 使用者操作一般 site / When create、publish、rollback 或 delete / Then 行為與既有版本一致。

## 開放問題

無。
