# Site 保留與自動清除操作手冊

## 目前不需要登入

目前版本尚未接 AuthN/AuthZ。任何能連到 Management API 的人都能查詢或管理 Site；owner 限制、Microsoft Entra ID 與 CLI 不在這個版本內。

本機預設使用兩個 origin：

- Management UI 與 API：`http://localhost:3000`
- Artifact：`http://127.0.0.1:3001/s/{slug}/`

## 用隔離資料與自訂 port 啟動 Production server

Listener 與 public URL 是兩組用途不同、且不會互相推導的設定：

- `MANAGEMENT_HOST`、`MANAGEMENT_PORT` 決定 Management listener 實際綁定的位址；`MANAGEMENT_PUBLIC_URL` 是 UI、API client 與回應中使用的對外 origin。
- `ARTIFACT_HOST`、`ARTIFACT_PORT` 決定 Artifact listener 實際綁定的位址；`ARTIFACT_PUBLIC_BASE_URL` 是發布內容固定網址使用的對外 origin。

服務直接對外時，public URL 的 port 應與對應 listener port 相同。若前方有 reverse proxy，public URL 可改成 proxy 對外的 scheme、hostname 與 port，流量則由 proxy 送到這裡設定的 listener。

目前 config 另有以下限制：

- Management 與 Artifact 使用相同 listener port 時，config 會拒絕啟動。
- `MANAGEMENT_PUBLIC_URL` 與 `ARTIFACT_PUBLIC_BASE_URL` 使用相同 origin 或 hostname 時，config 也會拒絕啟動；即使 port 不同，也不能都使用 `localhost`。
- 兩個 public URL 都只能是 `http` 或 `https` 的 origin root，可有結尾 `/`，不能包含 path、query、fragment 或帳密。

`APP_DATA_DIR` 決定 SQLite、artifact 與服務暫存資料的位置。每個獨立驗證程序使用不同目錄，便不會讀寫預設 `./data` 或另一個執行中程序的資料。

以下範例使用 `localhost` 與 `127.0.0.1` 兩個不同的 public hostname，並以 `mktemp -d` 建立本次操作專用的 `APP_DATA_DIR`。若 `43100` 或 `43101` 已被其他程序使用，請換成兩個未使用且不同的 port，並同步修改對應 public URL：

```bash
pnpm build

export MANAGEMENT_PORT=43100
export ARTIFACT_PORT=43101
export MANAGEMENT_URL="http://localhost:$MANAGEMENT_PORT"
export ARTIFACT_URL="http://127.0.0.1:$ARTIFACT_PORT"
export APP_DATA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/site-retention-data.XXXXXX")"
export STARTUP_LOG="$(mktemp "${TMPDIR:-/tmp}/site-retention-server.XXXXXX")"

MANAGEMENT_HOST=127.0.0.1 \
MANAGEMENT_PORT="$MANAGEMENT_PORT" \
MANAGEMENT_PUBLIC_URL="$MANAGEMENT_URL" \
ARTIFACT_HOST=127.0.0.1 \
ARTIFACT_PORT="$ARTIFACT_PORT" \
ARTIFACT_PUBLIC_BASE_URL="$ARTIFACT_URL" \
APP_DATA_DIR="$APP_DATA_DIR" \
pnpm start >"$STARTUP_LOG" 2>&1 &
export SERVER_PID=$!
```

啟動 log 會在首次 retention sweep 與兩個 listener 都成功啟動後，才列出設定的 public URL。以下指令等待該訊息；程序提前結束或 30 秒內未啟動時，會印出完整 log：

```bash
for attempt in {1..30}; do
  grep -q '^Artifact base URL:' "$STARTUP_LOG" && break
  kill -0 "$SERVER_PID" 2>/dev/null || break
  sleep 1
done

if ! grep -q '^Artifact base URL:' "$STARTUP_LOG"; then
  cat "$STARTUP_LOG"
  exit 1
fi

grep -E '^(Management UI|Artifact base URL):' "$STARTUP_LOG"
```

預期會看到：

```text
Management UI: http://localhost:43100
Artifact base URL: http://127.0.0.1:43101
```

Log 顯示的是 public URL，不是 listener 綁定位址。再直接對兩個 listener 發 request，確認自訂 port 確實可連線；Management health 應回 `200`，不存在的 Artifact 路徑應由 Artifact listener 回 `404`：

```bash
curl -sS -o /dev/null -w 'management %{http_code}\n' \
  "http://127.0.0.1:$MANAGEMENT_PORT/health"
curl -sS -o /dev/null -w 'artifact %{http_code}\n' \
  "http://127.0.0.1:$ARTIFACT_PORT/s/not-found/"
```

預期輸出：

```text
management 200
artifact 404
```

完成本頁操作後停止背景 server：

```bash
kill "$SERVER_PID"
wait "$SERVER_PID"
```

本頁後續指令共用 `MANAGEMENT_URL` 與 `ARTIFACT_URL`。若沒有執行上述自訂啟動範例，先套用預設值：

```bash
MANAGEMENT_URL="${MANAGEMENT_URL:-http://localhost:3000}"
ARTIFACT_URL="${ARTIFACT_URL:-http://127.0.0.1:3001}"
```

## 一般 Site 預設永久保留

一般 Site 建立後是 `active`，預設永不過期。每個 Site 可以改成最後一次有效活動後保留 1 至 365 天，也可再改回永不過期。

以下操作會更新 `lastActivityAt`，並從該時間重新計算完整保留期限：

- 建立 Site、發布新版或 rollback。
- 修改 retention。
- 恢復 Expired Site。
- 成功 GET 或 HEAD `/s/{slug}/` 或其中的有效檔案。

不存在的 slug、檔案或 Expired Site 所回傳的 404 不算活動。

## Retention API

Base URL：`$MANAGEMENT_URL`（預設為 `http://localhost:3000`）

| Method  | Endpoint                        | 說明                                                  |
| ------- | ------------------------------- | ----------------------------------------------------- |
| `POST`  | `/api/sites`                    | 建立 Site；套用 `DEFAULT_SITE_RETENTION_DAYS`         |
| `GET`   | `/api/sites`                    | 列出 Active 與 Expired Site 的 retention 與 lifecycle |
| `GET`   | `/api/sites/{siteId}`           | 查詢 retention、lifecycle 與版本紀錄                  |
| `PATCH` | `/api/sites/{siteId}/retention` | 將 Active Site 設成有限期限或永不過期                 |
| `POST`  | `/api/sites/{siteId}/restore`   | 在 3 天恢復期結束前恢復 Expired Site                  |

### 建立並查詢預設保留政策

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
  "$MANAGEMENT_URL/api/sites"
```

從回應複製 `id`，再查詢 Site：

```bash
SITE_ID='<site-id>'
curl -sS "$MANAGEMENT_URL/api/sites/$SITE_ID"
```

預設回應包含：

```json
{
  "retention": { "mode": "forever" },
  "lifecycle": {
    "status": "active",
    "lastActivityAt": "<UTC timestamp>",
    "expiresAt": null
  }
}
```

### 改成有限期限

```bash
curl -sS -X PATCH \
  -H 'content-type: application/json' \
  --data '{"mode":"finite","days":30}' \
  "$MANAGEMENT_URL/api/sites/$SITE_ID/retention"
```

`days` 必須是 1 至 365 的整數。`0`、`366`、小數、字串、多餘欄位或空 request body 都回 `400 INVALID_INPUT`，且不修改原設定。

### 改成永不過期

```bash
curl -sS -X PATCH \
  -H 'content-type: application/json' \
  --data '{"mode":"forever"}' \
  "$MANAGEMENT_URL/api/sites/$SITE_ID/retention"
```

成功後 `retention.mode` 是 `forever`，`lifecycle.expiresAt` 是 `null`。`forever` request 不接受 `days` 欄位。

### 用 Artifact access 延後到期

```bash
curl -I "$ARTIFACT_URL/s/retention-example/"
curl -sS "$MANAGEMENT_URL/api/sites/$SITE_ID"
```

第一個 request 成功回應後，第二個回應中的 `lastActivityAt` 會更新；有限期限 Site 的 `expiresAt` 也會從新的活動時間重新計算。

### 恢復 Expired Site

Site 進入 Expired 後，在 `purgeAfter` 以前執行：

```bash
curl -sS -X POST "$MANAGEMENT_URL/api/sites/$SITE_ID/restore"
```

成功會回 `200` 與 Active Site detail，沿用原 slug、current deployment 與全部版本紀錄。Active Site 呼叫 restore 回 `409 SITE_NOT_EXPIRED`。當時間已到 `purgeAfter`，restore 回 `404 SITE_NOT_FOUND`，即使下一輪 sweep 尚未刪除資料也不再允許恢復。

## Expired 期間保留內容但 Artifact 統一回 404

Scheduler 判定有限期限 Site 已到 `expiresAt` 後，會將 lifecycle 改成 `expired`，並設定固定 3 天後的 `purgeAfter`。

- Management list/detail 仍會顯示 Site、`expiredAt` 與 `purgeAfter`。
- Artifact URL 對所有 request 回空 body 404，不揭露 Site 是不存在、過期或已刪除。
- Metadata、deployment history 與 artifact files 在恢復期內保持不變。
- Publish、rollback 或修改 retention 回 `409 SITE_EXPIRED`；這些操作要先 restore。
- Manual delete 仍可使用。

`purgeAfter` 到期後，下一輪 sweep 會刪除 Site metadata、全部 deployments 與 artifact files。刪除後不保留產品內記錄，原 slug 可以重新使用。

## System Demo 永不過期且不能修改

System Demo 固定使用 forever retention，不會被 expiry 或 purge sweep 處理。對 System Demo 執行 retention update、restore 或 manual delete 會回 `409 SYSTEM_SITE_IMMUTABLE`。Demo seed 仍可更新它的 deployment。

## Scheduler 先完成首次 sweep 才開放連線

Server 啟動時會先完成一次 retention sweep，成功後才啟動 Management 與 Artifact listeners。之後依 `RETENTION_SWEEP_INTERVAL_SECONDS` 執行；同一時間只會有一輪 sweep。Server 關閉時會停止 timer，等待執行中的 sweep 完成，再關閉 listeners 與資料庫。

若首次 sweep 失敗，server 直接啟動失敗。週期 sweep 失敗時會記錄 error，下一個 interval 再重試。

## 兩個設定值在開啟資料庫前完成驗證

| Variable                           | Default | 有效範圍              |
| ---------------------------------- | ------: | --------------------- |
| `DEFAULT_SITE_RETENTION_DAYS`      |    `-1` | `-1`，或 1–365 的整數 |
| `RETENTION_SWEEP_INTERVAL_SECONDS` |    `60` | 1–86400 的整數秒      |

未設定或設為 `-1` 時，新 Site 預設永不過期。設為 1 至 365 時，新 Site 使用對應的有限期限。空字串、其他負數、`0`、小數、超出範圍或非數字都會讓程序在開啟資料庫前停止。這項設定只影響之後建立的 Site，不修改既有資料。3 天恢復期是固定產品規則，沒有環境變數。

例如將一般 Site 的預設期限改成 30 天，並每 5 分鐘執行 sweep：

```bash
DEFAULT_SITE_RETENTION_DAYS=30 \
RETENTION_SWEEP_INTERVAL_SECONDS=300 \
pnpm start
```

## 用 QA Harness 驗證完整時間 Journey

獨立 QA 要把到期、期限前恢復、期限等值拒絕、永久刪除與 slug 重用標成 PASS 時，依照 [Retention QA Harness 操作手冊](retention-qa-harness.md) 使用真實 HTTP listener、SQLite 與 filesystem 驗證。正式 runtime 不提供修改 clock 的入口。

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
