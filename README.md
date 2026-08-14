# Static HTML Publishing

公司內網使用的 HTML 發布服務。上傳單一 HTML 或完整網站 ZIP 後，服務會提供固定網址；更新與 rollback 都不會改變分享連結。

MVP 不需要 Git，也沒有登入或權限區分。所有能存取管理介面的人都能建立、更新、rollback 及刪除內容。

## 本機啟動

需求：Node.js 24、pnpm 11。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

開啟 [http://localhost:3000](http://localhost:3000)。發布內容由 `http://127.0.0.1:3001` 提供，與管理介面使用不同 origin。

## Production 模式

```bash
cp .env.example .env
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

資料預設保存在 `./data`。停止並重新啟動服務不會移除內容或版本紀錄。

## 上傳內容

- 單一 HTML：副檔名必須是 `.html`，系統會將它發布為 `index.html`。
- 完整網站 ZIP：ZIP 根目錄必須包含 `index.html`；相對路徑的圖片、CSS、JavaScript 及其他允許檔案會保留。
- ZIP 不接受路徑跳脫、絕對路徑、symlink、未知副檔名或超過安全上限的內容。

預設上限可在 `.env` 調整：上傳 25 MiB、解壓總量 100 MiB、單檔 25 MiB、1,000 個項目、路徑 240 bytes、目錄深度 20 層。

## Demo 可直接上傳驗證三種網站組合

範例位於 `examples/demos/`。所有版面與圖片都從上傳內容載入；照片網站另用公開 API 示範跨來源 `fetch`。

| 檔案 | 上傳類型 | 展示內容 |
|---|---|---|
| `single-html.html` | 單一 HTML | Inline CSS、inline JavaScript、響應式版面、主題切換與即時時鐘 |
| `photo-site.zip` | ZIP | HTML 以相對路徑引用 PNG、CSS 與 JavaScript；JavaScript 呼叫 No-as-a-Service 公開 API，呈現 loading、成功與錯誤狀態 |
| `multi-page.zip` | ZIP | 巢狀頁面導覽、共用 CSS/JavaScript，以及各頁使用正確相對路徑 fetch JSON |

修改來源後，在專案根目錄重建 ZIP：

```bash
(cd examples/demos/photo-site && zip -X -FS -r ../photo-site.zip .)
(cd examples/demos/multi-page && zip -X -FS -r ../multi-page.zip .)
```

ZIP 根目錄會直接包含 `index.html`，不會多包一層資料夾。服務啟動後可用管理介面上傳，或用 API 建立範例：

照片網站會從瀏覽器呼叫 `https://naas.isalman.dev/no`。這項互動需要網路與第三方 API 的 CORS 支援。官方目前列出的 rate limit 是每個 IP 每分鐘 120 次；API 網址、rate limit 與可用性由第三方管理，可能會變更或停止服務。即使 API 無法連線，ZIP 內的 HTML、PNG、CSS 與 JavaScript 仍可載入。

```bash
curl --fail-with-body \
  -F 'name=單檔 HTML Demo' \
  -F 'slug=single-html-demo' \
  -F 'artifact=@examples/demos/single-html.html;type=text/html' \
  http://localhost:3000/api/sites

curl --fail-with-body \
  -F 'name=照片網站 Demo' \
  -F 'slug=photo-demo' \
  -F 'artifact=@examples/demos/photo-site.zip;type=application/zip' \
  http://localhost:3000/api/sites

curl --fail-with-body \
  -F 'name=多頁網站 Demo' \
  -F 'slug=multi-page-demo' \
  -F 'artifact=@examples/demos/multi-page.zip;type=application/zip' \
  http://localhost:3000/api/sites
```

## 常用指令

```bash
pnpm seed        # 建立可重複執行的 welcome 範例
pnpm test        # 執行全部測試
pnpm coverage    # 執行 server 與 web coverage gates
pnpm acceptance  # 啟動真實 server 並以 curl 驗證完整 Journey
pnpm clean:data -- --yes  # 刪除本機服務資料
```

`clean:data` 會刪除目前 `APP_DATA_DIR` 內的資料庫、artifact、暫存與垃圾目錄。未傳入 `--yes` 時只會顯示提示，不會刪除資料。

完整 API 與環境設定請見 [操作手冊](docs/operations/static-html-publishing.md)。
