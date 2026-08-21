# Static HTML 發布服務操作手冊

## 啟動後可從兩個網址操作

Auth：MVP 不需要登入。

- 管理介面與 API：`http://localhost:3000`
- 發布內容：`http://127.0.0.1:3001/s/{slug}/`

兩者必須使用不同 hostname。只改 port 不符合服務的 origin 隔離檢查。

## 從管理介面完成發布流程

1. 開啟 `http://localhost:3000`。
2. 輸入名稱並確認自動產生的網址識別字。
3. 選擇單一 `.html` 或 `.zip` 後發布。
4. 從內容明細複製固定網址，或直接開啟發布內容。
5. 選擇新檔案並發布新版；重新整理原固定網址確認內容已更新。
6. 從版本紀錄選擇舊版本並確認 rollback；原固定網址會顯示該版本。
7. 刪除內容前確認提示；完成後原網址回傳 404。

ZIP 根目錄必須包含 `index.html`。若網站引用 `assets/logo.svg`，ZIP 內也要保留相同相對目錄。

## Management API

Base URL：`http://localhost:3000`

| Method   | Endpoint                          | 說明                                                                                               |
| -------- | --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET`    | `/health`                         | 確認程序與資料庫可用                                                                               |
| `GET`    | `/api/sites`                      | 依最近更新時間列出內容                                                                             |
| `POST`   | `/api/sites`                      | 以 multipart `name`、`slug`、`artifact` 建立內容與第一版                                           |
| `GET`    | `/api/sites/{siteId}`             | 取得內容資料與版本紀錄                                                                             |
| `POST`   | `/api/sites/{siteId}/deployments` | 以 multipart `artifact`、`expectedActiveDeploymentId` 發布新版；成功後從 response 刷新 expected ID |
| `POST`   | `/api/sites/{siteId}/rollback`    | 以 JSON `{ "deploymentId": "..." }` 切換目前版本                                                   |
| `DELETE` | `/api/sites/{siteId}`             | 刪除內容與全部版本                                                                                 |

Artifact listener 不提供以上 API，也不提供 directory listing、CORS 或 SPA fallback。

## 環境設定

| Variable                   |                 Default | 說明                                    |
| -------------------------- | ----------------------: | --------------------------------------- |
| `MANAGEMENT_HOST`          |             `localhost` | 管理 listener 綁定位置                  |
| `MANAGEMENT_PORT`          |                  `3000` | 管理 listener port                      |
| `MANAGEMENT_PUBLIC_URL`    | `http://localhost:3000` | UI 與 API 對外網址                      |
| `ARTIFACT_HOST`            |             `127.0.0.1` | Artifact listener 綁定位置              |
| `ARTIFACT_PORT`            |                  `3001` | Artifact listener port                  |
| `ARTIFACT_PUBLIC_BASE_URL` | `http://127.0.0.1:3001` | 固定網址的 base URL                     |
| `APP_DATA_DIR`             |                `./data` | SQLite、artifact 與發布作業暫存資料位置 |
| `MAX_UPLOAD_BYTES`         |              `26214400` | 上傳串流上限                            |
| `MAX_EXTRACTED_BYTES`      |             `104857600` | 單次發布解壓總量上限                    |
| `MAX_FILE_BYTES`           |              `26214400` | 單檔上限                                |
| `MAX_ARCHIVE_ENTRIES`      |                  `1000` | ZIP 項目數上限                          |
| `MAX_PATH_BYTES`           |                   `240` | ZIP 相對路徑長度上限                    |
| `MAX_PATH_DEPTH`           |                    `20` | ZIP 目錄深度上限                        |
| `WEB_DEV_SERVER_URL`       | `http://127.0.0.1:5173` | 開發模式 Vite 網址                      |
| `VITE_PORT`                |                  `5173` | Vite port                               |
| `AUDIT_RETENTION_DAYS`     |                    `90` | Audit保留天數，範圍1到3650              |
| `METRICS_ENABLED`          |                 `false` | 是否啟用loopback metrics listener       |
| `METRICS_PORT`             |                  `9464` | Metrics listener port                   |

`MANAGEMENT_PUBLIC_URL` 與 `ARTIFACT_PUBLIC_BASE_URL` 的 hostname 必須不同。正式內網可分別設定為 `publisher.internal` 與 `pages.internal`。

Metrics啟用時只綁定`127.0.0.1`，不使用Management或Artifact hostname。Audit查詢、structured logs、metrics與效能指令請見[可觀測性與效能操作手冊](observability-performance-baseline.md)。

Multipart 上傳會先寫入作業系統的 `static-html-publishing-uploads` 暫存目錄，不會放進 `APP_DATA_DIR/tmp`。使用同一個 `APP_DATA_DIR` 的服務與 seed 程序會讓啟動清理、發布和刪除共用 filesystem lock，不會在發布尚未寫入 SQLite 時把新 artifact 當成 orphan 清除。

## 驗證與資料操作

執行完整驗證：

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm coverage
pnpm acceptance
```

只建立或更新 system Demo：

```bash
pnpm demo:seed
```

Demo 使用固定網址 `/s/demo/`。第一次執行會建立 Demo；內容未變時不新增 deployment；`examples/demos/demo-site.zip` 改變後會發布新版。若一般 site 已使用 slug `demo`，seed 會停止，不會覆寫內容。`pnpm seed` 仍可同時維護 welcome 與 Demo。

升級前若仍有 `demo-single-html`、`demo-photo-site`、`demo-multipage`，先確認新 `/s/demo/` 可用，再逐筆核對 site ID 與完整 slug 後呼叫 `DELETE /api/sites/:siteId`。不要用 `demo%` 或名稱前綴批次刪除；刪除後重新查詢 site list，確認一般內容仍在。

清除目前 `APP_DATA_DIR` 中的服務資料：

```bash
pnpm clean:data -- --yes
```

清除指令只接受服務資料目錄，不接受 workspace root 或其他廣泛路徑。未傳入 `--yes` 時不會刪除資料。
