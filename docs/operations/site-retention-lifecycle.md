# Site 保留與自動清除操作手冊

## 目前不需要登入

目前版本尚未接 AuthN/AuthZ。任何能連到 Management API 的人都能查詢或管理 Site；owner 限制、Microsoft Entra ID 與 CLI 不在這個版本內。

本機預設使用兩個 origin：

- Management UI 與 API：`http://localhost:3000`
- Artifact：`http://127.0.0.1:3001/s/{slug}/`

## 一般 Site 預設保留 14 天

一般 Site 建立後是 `active`，預設在最後一次有效活動後保留 14 天。每個 Site 可以改成 1 至 365 天，或設成永不過期。

以下操作會更新 `lastActivityAt`，並從該時間重新計算完整保留期限：

- 建立 Site、發布新版或 rollback。
- 修改 retention。
- 恢復 Expired Site。
- 成功 GET 或 HEAD `/s/{slug}/` 或其中的有效檔案。

不存在的 slug、檔案或 Expired Site 所回傳的 404 不算活動。

## Retention API

Base URL：`http://localhost:3000`

| Method | Endpoint | 說明 |
|---|---|---|
| `POST` | `/api/sites` | 建立 Site；套用 `DEFAULT_SITE_RETENTION_DAYS` |
| `GET` | `/api/sites` | 列出 Active 與 Expired Site 的 retention 與 lifecycle |
| `GET` | `/api/sites/{siteId}` | 查詢 retention、lifecycle 與版本紀錄 |
| `PATCH` | `/api/sites/{siteId}/retention` | 將 Active Site 設成有限期限或永不過期 |
| `POST` | `/api/sites/{siteId}/restore` | 在 3 天恢復期結束前恢復 Expired Site |

### 建立並查詢預設期限

先準備入口 HTML：

```bash
printf '<!doctype html><p>retention example</p>\n' > /tmp/retention-example.html
```

建立 Site：

```bash
curl -sS \
  -F 'name=Retention example' \
  -F 'slug=retention-example' \
  -F 'artifact=@/tmp/retention-example.html;type=text/html' \
  http://localhost:3000/api/sites
```

從回應複製 `id`，再查詢 Site：

```bash
SITE_ID='<site-id>'
curl -sS "http://localhost:3000/api/sites/$SITE_ID"
```

預設回應包含：

```json
{
  "retention": { "mode": "finite", "days": 14 },
  "lifecycle": {
    "status": "active",
    "lastActivityAt": "<UTC timestamp>",
    "expiresAt": "<lastActivityAt + 14 days>"
  }
}
```

### 改成有限期限

```bash
curl -sS -X PATCH \
  -H 'content-type: application/json' \
  --data '{"mode":"finite","days":30}' \
  "http://localhost:3000/api/sites/$SITE_ID/retention"
```

`days` 必須是 1 至 365 的整數。`0`、`366`、小數、字串、多餘欄位或空 request body 都回 `400 INVALID_INPUT`，且不修改原設定。

### 改成永不過期

```bash
curl -sS -X PATCH \
  -H 'content-type: application/json' \
  --data '{"mode":"forever"}' \
  "http://localhost:3000/api/sites/$SITE_ID/retention"
```

成功後 `retention.mode` 是 `forever`，`lifecycle.expiresAt` 是 `null`。`forever` request 不接受 `days` 欄位。

### 用 Artifact access 延後到期

```bash
curl -I http://127.0.0.1:3001/s/retention-example/
curl -sS "http://localhost:3000/api/sites/$SITE_ID"
```

第一個 request 成功回應後，第二個回應中的 `lastActivityAt` 會更新；有限期限 Site 的 `expiresAt` 也會從新的活動時間重新計算。

### 恢復 Expired Site

Site 進入 Expired 後，在 `purgeAfter` 以前執行：

```bash
curl -sS -X POST "http://localhost:3000/api/sites/$SITE_ID/restore"
```

成功會回 `200` 與 Active Site detail，沿用原 slug、current deployment 與全部版本紀錄。Active Site 呼叫 restore 回 `409 SITE_NOT_EXPIRED`。當時間已到 `purgeAfter`，restore 回 `404 SITE_NOT_FOUND`，即使下一輪 sweep 尚未刪除資料也不再允許恢復。

## Expired 期間保留內容但 Artifact 統一回 404

Scheduler 判定有限期限 Site 已到 `expiresAt` 後，會將 lifecycle 改成 `expired`，並設定固定 3 天後的 `purgeAfter`。

- Management list/detail 仍會顯示 Site、`expiredAt` 與 `purgeAfter`。
- Artifact URL 對所有 request 回空 body 404，不揭露 Site 是不存在、過期或已刪除。
- Metadata、deployment history 與 artifact files 在恢復期內保持不變。
- Publish、rollback 或修改 retention 回 `409 SITE_EXPIRED`；必須先 restore。
- Manual delete 仍可使用。

`purgeAfter` 到期後，下一輪 sweep 會刪除 Site metadata、全部 deployments 與 artifact files。刪除後不保留產品內記錄，原 slug 可以重新使用。

## System Demo 永不過期且不能修改

System Demo 固定使用 forever retention，不會被 expiry 或 purge sweep 處理。對 System Demo 執行 retention update、restore 或 manual delete 會回 `409 SYSTEM_SITE_IMMUTABLE`。Demo seed 仍可更新它的 deployment。

## Scheduler 先完成首次 sweep 才開放連線

Server 啟動時會先完成一次 retention sweep，成功後才啟動 Management 與 Artifact listeners。之後依 `RETENTION_SWEEP_INTERVAL_SECONDS` 執行；同一時間只會有一輪 sweep。Server 關閉時會停止 timer，等待執行中的 sweep 完成，再關閉 listeners 與資料庫。

若首次 sweep 失敗，server 直接啟動失敗。週期 sweep 失敗時會記錄 error，下一個 interval 再重試。

## 兩個設定值在開啟資料庫前完成驗證

| Variable | Default | 有效範圍 |
|---|---:|---|
| `DEFAULT_SITE_RETENTION_DAYS` | `14` | 1–365 的整數 |
| `RETENTION_SWEEP_INTERVAL_SECONDS` | `60` | 1–86400 的整數秒 |

未設定時使用 default。設定為空字串、非整數或超出範圍時，程序會在開啟資料庫前停止。3 天恢復期是固定產品規則，沒有環境變數。

例如將一般 Site 的預設期限改成 30 天，並每 5 分鐘執行 sweep：

```bash
DEFAULT_SITE_RETENTION_DAYS=30 \
RETENTION_SWEEP_INTERVAL_SECONDS=300 \
pnpm start
```

## 用自動化測試驗證到期與恢復

Production runtime 不提供修改 clock 的 endpoint。不要為了測試直接修改 SQLite timestamp；使用注入 fake clock 的 integration tests 驗證到期、3 天邊界、恢復、永久刪除與競爭條件：

```bash
pnpm --filter @static-html-publishing/server test -- \
  test/integration/retention-journeys.test.ts \
  test/integration/retention-concurrency.test.ts
```

執行 real listener 與 curl journey，驗證建立、retention update、Artifact HEAD activity、restore guard 及既有發布流程：

```bash
pnpm build
pnpm acceptance
```

完整驗證：

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm coverage
pnpm acceptance
```
