# 用 QA Harness 驗證 Retention 時間 Journey

這份手冊讓獨立 QA 不必等待 4 天，就能用真實 HTTP listener、SQLite 與 artifact filesystem 驗證 Site 到期、恢復、永久刪除及 slug 重用。Harness 只在明確執行 `pnpm qa:retention` 時啟動；正式 `pnpm start` 沒有 `/clock`、`/sweep` 或其他時間控制入口。

這輪結果只能用來更新 retention 的時間 Journey。AuthN/AuthZ、Private Site、owner 隔離與 System Demo 不在這個 harness 的範圍內，不能因為以下步驟通過就標成 PASS。

## Node.js 24.x 或 26.x 與本機工具是執行前提

在 repository root 執行：

```bash
node --version
pnpm --version
curl --version
zip -v | head -n 1
```

`node --version` 必須是 `v24.x` 或 `v26.x`。先執行 `pnpm install --frozen-lockfile`，確認依賴已安裝。

以下 shell 區塊可在 bash 或 zsh 執行。第二個 terminal 的所有區塊必須在同一個 shell session 依序執行，讓變數與 functions 保留；第一個區塊會啟用 fail-fast，任何 assertion 失敗都會立即停止。

不要設定 `APP_DATA_DIR`。Harness 會拒絕該變數，避免連到既有資料；也不要把 ready file 裡的 `dataDirectory` 改成或複製到正式資料目錄。

## 只用專用指令啟動 Harness

在第一個 terminal 的 repository root 執行：

```bash
unset APP_DATA_DIR
pnpm qa:retention
```

建置完成後會出現一行：

```text
Retention QA ready file: /absolute/path/to/ready.json
```

保持第一個 terminal 的 command 在前景運行，不要加 `tee` pipeline 或移到背景；結束時要讓 `Ctrl-C` 直接送到 harness，等待它完成 cleanup。這個 stdout 只會顯示 ready file path，不會顯示 control token。

## 從 0600 Ready File 取得本次連線資料

在第二個 terminal 切到 repository root，將 stdout 顯示的 ready file path 填入第一行，再執行整段：

```bash
set -euo pipefail

READY_FILE='/貼上 Retention QA ready file 後面的 absolute path'
test -n "$READY_FILE" && test -f "$READY_FILE"
QA_CLIENT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/retention-qa-client.XXXXXX")"

file_mode() {
  if stat -f '%Lp' "$1" >/dev/null 2>&1; then
    stat -f '%Lp' "$1"
  else
    stat -c '%a' "$1"
  fi
}

test "$(file_mode "$READY_FILE")" = '600'
test "$(file_mode "$(dirname "$READY_FILE")")" = '700'

json_value() {
  node - "$1" "$2" <<'NODE'
const fs = require("node:fs");
const [filename, propertyPath] = process.argv.slice(2);
const document = JSON.parse(fs.readFileSync(filename, "utf8"));
let value = document;
for (const segment of propertyPath.split(".")) value = value[segment];
if (value === undefined || value === null) process.exit(1);
process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
NODE
}

assert_canonical_utc() {
  node - "$1" <<'NODE'
const value = process.argv[2];
const canonicalUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const parsed = new Date(value);
if (!canonicalUtcPattern.test(value) || Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) process.exit(1);
NODE
}

assert_one_day_deadline() {
  node - "$1" "$2" <<'NODE'
const fs = require("node:fs");
const [filename, expectedLastActivityAt] = process.argv.slice(2);
const site = JSON.parse(fs.readFileSync(filename, "utf8"));
const oneDayInMilliseconds = 86_400_000;
const lastActivityAt = Date.parse(site.lifecycle.lastActivityAt);
const expiresAt = Date.parse(site.lifecycle.expiresAt);
if (site.retention.mode !== "finite" || site.retention.days !== 1) process.exit(1);
if (site.lifecycle.lastActivityAt !== expectedLastActivityAt) process.exit(1);
if (!Number.isFinite(lastActivityAt) || !Number.isFinite(expiresAt)) process.exit(1);
if (expiresAt - lastActivityAt !== oneDayInMilliseconds) process.exit(1);
NODE
}

assert_three_day_recovery_window() {
  node - "$1" "$2" <<'NODE'
const fs = require("node:fs");
const [filename, expectedExpiredAt] = process.argv.slice(2);
const site = JSON.parse(fs.readFileSync(filename, "utf8"));
const threeDaysInMilliseconds = 259_200_000;
const expiredAt = Date.parse(site.lifecycle.expiredAt);
const purgeAfter = Date.parse(site.lifecycle.purgeAfter);
if (site.lifecycle.status !== "expired") process.exit(1);
if (site.lifecycle.expiredAt !== expectedExpiredAt) process.exit(1);
if (!Number.isFinite(expiredAt) || !Number.isFinite(purgeAfter)) process.exit(1);
if (purgeAfter - expiredAt !== threeDaysInMilliseconds) process.exit(1);
NODE
}

MANAGEMENT_ORIGIN="$(json_value "$READY_FILE" managementOrigin)"
ARTIFACT_ORIGIN="$(json_value "$READY_FILE" artifactOrigin)"
ARTIFACT_PUBLIC_BASE_URL="$(json_value "$READY_FILE" artifactPublicBaseUrl)"
CONTROL_ORIGIN="$(json_value "$READY_FILE" controlOrigin)"
CONTROL_TOKEN="$(json_value "$READY_FILE" controlToken)"
READY_CLOCK_INITIAL="$(json_value "$READY_FILE" clockNow)"
DATABASE_PATH="$(json_value "$READY_FILE" databasePath)"
ARTIFACTS_DIRECTORY="$(json_value "$READY_FILE" artifactsDirectory)"

test "$(printf '%s\n' "$MANAGEMENT_ORIGIN" "$ARTIFACT_ORIGIN" "$CONTROL_ORIGIN" | sort -u | wc -l | tr -d ' ')" = '3'
assert_canonical_utc "$READY_CLOCK_INITIAL"
curl -fsS "$MANAGEMENT_ORIGIN/health"
```

Ready file 包含本次執行的 bearer token。不要輸出 `CONTROL_TOKEN`、開啟 shell tracing、把 ready file 複製到共享位置，或把內容貼進 log、issue 與 QA 報告。Harness 每次啟動都會換 token。

三個 origin 的用途不同：

| Ready field        | 用途                                         |
| ------------------ | -------------------------------------------- |
| `managementOrigin` | 建立、查詢、更新 retention 與 restore        |
| `artifactOrigin`   | 實際讀取本次 harness 發布的 HTML 與 asset    |
| `controlOrigin`    | 讀取或調整 clock，並要求執行 retention sweep |

Management response 的 `artifactUrl` 使用不可解析的 `artifactPublicBaseUrl`。測試時保留該 URL 的 path，改用 `artifactOrigin` 發 request：

```bash
map_artifact_url() {
  node - "$1" "$ARTIFACT_ORIGIN" <<'NODE'
const [publicUrl, actualOrigin] = process.argv.slice(2);
const parsed = new URL(publicUrl);
process.stdout.write(new URL(`${parsed.pathname}${parsed.search}`, actualOrigin).toString());
NODE
}
```

## Control API 只接受本次 Bearer Token

以下 helper 從 stdin 傳入 Authorization header，不把 token 展開到 curl command line：

```bash
control_curl() {
  printf 'Authorization: Bearer %s\n' "$CONTROL_TOKEN" | curl -H @- "$@"
}
```

先讀取 clock：

```bash
control_curl -fsS "$CONTROL_ORIGIN/clock" | tee "$QA_CLIENT_DIR/clock-before.json"
CONTROL_CLOCK_BEFORE="$(json_value "$QA_CLIENT_DIR/clock-before.json" now)"
assert_canonical_utc "$CONTROL_CLOCK_BEFORE"
test "$CONTROL_CLOCK_BEFORE" = "$READY_CLOCK_INITIAL"
```

預期回傳 canonical UTC，例如 `{"now":"...000Z"}`。三個 control 操作是：

| Request       | Body                        | 成功結果                                         |
| ------------- | --------------------------- | ------------------------------------------------ |
| `GET /clock`  | 無                          | `200` 與目前的 canonical UTC                     |
| `PUT /clock`  | `{"now":"<canonical UTC>"}` | `200`；時間可保持不變或前進，不能倒退            |
| `POST /sweep` | `{}`                        | `200`；以目前 clock 執行一次真實 retention sweep |

`PUT` 與 `POST` 必須帶 `Content-Type: application/json`。先等待 clock request 完成，再發 sweep；不要並行執行兩個 control mutation。

確認沒有 token 或使用錯誤 token 都回 `401`，且兩個產品 origin 沒有 control route：

```bash
http_status="$(curl -sS -o "$QA_CLIENT_DIR/unauthorized.json" -w '%{http_code}' "$CONTROL_ORIGIN/clock")"
test "$http_status" = '401'
http_status="$(printf 'Authorization: Bearer not-the-current-token\n' | \
  curl -sS -o "$QA_CLIENT_DIR/wrong-token.json" -w '%{http_code}' -H @- "$CONTROL_ORIGIN/clock")"
test "$http_status" = '401'

for product_origin in "$MANAGEMENT_ORIGIN" "$ARTIFACT_ORIGIN"; do
  http_status="$(curl -sS -o "$QA_CLIENT_DIR/product-route.json" -w '%{http_code}' "$product_origin/clock")"
  test "$http_status" = '404'
done

control_curl -fsS "$CONTROL_ORIGIN/clock" > "$QA_CLIENT_DIR/clock-after.json"
cmp "$QA_CLIENT_DIR/clock-before.json" "$QA_CLIENT_DIR/clock-after.json"
```

最後兩行確認失敗的請求沒有改變 clock。不要將 response 寫入 QA 報告；只記錄 HTTP status 與通過結果。

## 建立兩份含相對路徑 Asset 的 ZIP

在第二個 terminal 準備測試檔案：

```bash
mkdir -p "$QA_CLIENT_DIR/v1/assets" "$QA_CLIENT_DIR/v2/assets"

printf '%s' '<!doctype html><p>retention-qa-v1</p><img src="assets/marker.txt">' \
  > "$QA_CLIENT_DIR/v1/index.html"
printf '%s' 'retention-qa-asset-v1' > "$QA_CLIENT_DIR/v1/assets/marker.txt"
printf '%s' '<!doctype html><p>retention-qa-v2</p><img src="assets/marker.txt">' \
  > "$QA_CLIENT_DIR/v2/index.html"
printf '%s' 'retention-qa-asset-v2' > "$QA_CLIENT_DIR/v2/assets/marker.txt"

(cd "$QA_CLIENT_DIR/v1" && zip -q -r "$QA_CLIENT_DIR/v1.zip" .)
(cd "$QA_CLIENT_DIR/v2" && zip -q -r "$QA_CLIENT_DIR/v2.zip" .)
```

## Journey A 在 `purgeAfter - 1 ms` 恢復原 Site

建立 Site 並發布第二版：

```bash
curl -fsS \
  -F 'name=Retention QA restored site' \
  -F 'slug=retention-qa-restored' \
  -F "artifact=@$QA_CLIENT_DIR/v1.zip;type=application/zip" \
  -o "$QA_CLIENT_DIR/site-a-create.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites" | grep -qx '201'

SITE_A_ID="$(json_value "$QA_CLIENT_DIR/site-a-create.json" id)"
SITE_A_ARTIFACT_PUBLIC_URL="$(json_value "$QA_CLIENT_DIR/site-a-create.json" artifactUrl)"
SITE_A_EXPECTED_ACTIVE_DEPLOYMENT_ID="$(json_value "$QA_CLIENT_DIR/site-a-create.json" activeDeploymentId)"

curl -fsS \
  -F "artifact=@$QA_CLIENT_DIR/v2.zip;type=application/zip" \
  -F "expectedActiveDeploymentId=$SITE_A_EXPECTED_ACTIVE_DEPLOYMENT_ID" \
  -o "$QA_CLIENT_DIR/site-a-publish.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites/$SITE_A_ID/deployments" | grep -qx '201'

SITE_A_EXPECTED_ACTIVE_DEPLOYMENT_ID="$(json_value "$QA_CLIENT_DIR/site-a-publish.json" activeDeploymentId)"
SITE_A_DEPLOYMENT_ID="$SITE_A_EXPECTED_ACTIVE_DEPLOYMENT_ID"
SITE_A_DEPLOYMENTS="$(json_value "$QA_CLIENT_DIR/site-a-publish.json" deployments)"
node - "$QA_CLIENT_DIR/site-a-publish.json" <<'NODE'
const site = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
if (site.deployments.length !== 2) process.exit(1);
if (site.deployments[0].versionNumber !== 2 || !site.deployments[0].isActive) process.exit(1);
if (site.deployments[0].id !== site.activeDeploymentId) process.exit(1);
if (site.deployments[1].versionNumber !== 1 || site.deployments[1].isActive) process.exit(1);
NODE
SITE_A_ARTIFACT_URL="$(map_artifact_url "$SITE_A_ARTIFACT_PUBLIC_URL")"
curl -fsS "$SITE_A_ARTIFACT_URL" > "$QA_CLIENT_DIR/site-a.html"
curl -fsS "${SITE_A_ARTIFACT_URL}assets/marker.txt" > "$QA_CLIENT_DIR/site-a-asset.txt"
cmp "$QA_CLIENT_DIR/site-a.html" "$QA_CLIENT_DIR/v2/index.html"
cmp "$QA_CLIENT_DIR/site-a-asset.txt" "$QA_CLIENT_DIR/v2/assets/marker.txt"
```

預期兩個 artifact request 都是 `200`，內容是 v2；publish response 的 `deployments` 有兩筆，active deployment 是 version 2。後續若再發布新版，使用刷新後的 `SITE_A_EXPECTED_ACTIVE_DEPLOYMENT_ID`，不要重用 create response 裡的舊值。

將 retention 設為 1 天，前進到 `expiresAt` 後執行 sweep：

```bash
curl -fsS -X PATCH \
  -H 'Content-Type: application/json' \
  --data-binary '{"mode":"finite","days":1}' \
  -o "$QA_CLIENT_DIR/site-a-retention.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites/$SITE_A_ID/retention" | grep -qx '200'

SITE_A_EXPIRES_AT="$(json_value "$QA_CLIENT_DIR/site-a-retention.json" lifecycle.expiresAt)"
assert_canonical_utc "$SITE_A_EXPIRES_AT"
assert_one_day_deadline "$QA_CLIENT_DIR/site-a-retention.json" "$READY_CLOCK_INITIAL"
control_curl -fsS -X PUT -H 'Content-Type: application/json' \
  --data-binary "{\"now\":\"$SITE_A_EXPIRES_AT\"}" \
  "$CONTROL_ORIGIN/clock"
control_curl -fsS -X POST -H 'Content-Type: application/json' \
  --data-binary '{}' "$CONTROL_ORIGIN/sweep"

curl -fsS -o "$QA_CLIENT_DIR/site-a-expired.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites/$SITE_A_ID" | grep -qx '200'
test "$(json_value "$QA_CLIENT_DIR/site-a-expired.json" lifecycle.status)" = 'expired'
SITE_A_PURGE_AFTER="$(json_value "$QA_CLIENT_DIR/site-a-expired.json" lifecycle.purgeAfter)"
assert_canonical_utc "$SITE_A_PURGE_AFTER"
assert_three_day_recovery_window "$QA_CLIENT_DIR/site-a-expired.json" "$SITE_A_EXPIRES_AT"
```

確認 Expired Site 的 metadata、deployment history 與 files 尚未刪除，但 artifact 已封鎖。以下兩個 request 都要是空 body `404`：

```bash
http_status="$(curl -sS -o "$QA_CLIENT_DIR/expired-html.body" -w '%{http_code}' "$SITE_A_ARTIFACT_URL")"
test "$http_status" = '404' && test ! -s "$QA_CLIENT_DIR/expired-html.body"
http_status="$(curl -sS -o "$QA_CLIENT_DIR/expired-asset.body" -w '%{http_code}' "${SITE_A_ARTIFACT_URL}assets/marker.txt")"
test "$http_status" = '404' && test ! -s "$QA_CLIENT_DIR/expired-asset.body"
test -d "$ARTIFACTS_DIRECTORY/$SITE_A_ID"
test -f "$ARTIFACTS_DIRECTORY/$SITE_A_ID/$SITE_A_DEPLOYMENT_ID/index.html"
```

用 read-only SQLite connection 確認三類資料仍存在：

```bash
(cd apps/server && node - "$DATABASE_PATH" "$SITE_A_ID" <<'NODE'
const Database = require("better-sqlite3");
const [databasePath, siteId] = process.argv.slice(2);
const database = new Database(databasePath, { readonly: true, fileMustExist: true });
try {
  const siteCount = database.prepare("SELECT COUNT(*) count FROM sites WHERE id = ?").get(siteId).count;
  const retentionCount = database.prepare("SELECT COUNT(*) count FROM site_retention WHERE site_id = ?").get(siteId).count;
  const deploymentCount = database.prepare("SELECT COUNT(*) count FROM deployments WHERE site_id = ?").get(siteId).count;
  if (siteCount !== 1 || retentionCount !== 1 || deploymentCount !== 2) process.exit(1);
} finally {
  database.close();
}
NODE
)
```

前進到 `purgeAfter` 前 1 ms，再透過 Management API restore：

```bash
BEFORE_PURGE="$(node - "$SITE_A_PURGE_AFTER" <<'NODE'
const timestamp = new Date(process.argv[2]);
timestamp.setTime(timestamp.getTime() - 1);
process.stdout.write(timestamp.toISOString());
NODE
)"

control_curl -fsS -X PUT -H 'Content-Type: application/json' \
  --data-binary "{\"now\":\"$BEFORE_PURGE\"}" \
  "$CONTROL_ORIGIN/clock"
curl -fsS -X POST -o "$QA_CLIENT_DIR/site-a-restored.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites/$SITE_A_ID/restore" | grep -qx '200'

test "$(json_value "$QA_CLIENT_DIR/site-a-restored.json" id)" = "$SITE_A_ID"
test "$(json_value "$QA_CLIENT_DIR/site-a-restored.json" lifecycle.status)" = 'active'
test "$(json_value "$QA_CLIENT_DIR/site-a-restored.json" activeDeploymentId)" = "$SITE_A_DEPLOYMENT_ID"
test "$(json_value "$QA_CLIENT_DIR/site-a-restored.json" deployments)" = "$SITE_A_DEPLOYMENTS"
curl -fsS "$SITE_A_ARTIFACT_URL" > "$QA_CLIENT_DIR/site-a-restored.html"
curl -fsS "${SITE_A_ARTIFACT_URL}assets/marker.txt" > "$QA_CLIENT_DIR/site-a-restored-asset.txt"
cmp "$QA_CLIENT_DIR/site-a-restored.html" "$QA_CLIENT_DIR/v2/index.html"
cmp "$QA_CLIENT_DIR/site-a-restored-asset.txt" "$QA_CLIENT_DIR/v2/assets/marker.txt"
```

這一步通過代表期限前 restore 保留原 Site ID、active deployment、完整 deployment history、HTML 與相對路徑 asset。

## Journey B 在 `purgeAfter` 等值拒絕 Restore 並永久刪除

建立另一個 Site，保留 slug 與原 ID 供刪除後比對：

```bash
control_curl -fsS "$CONTROL_ORIGIN/clock" > "$QA_CLIENT_DIR/site-b-anchor.json"
SITE_B_ACTIVITY_ANCHOR="$(json_value "$QA_CLIENT_DIR/site-b-anchor.json" now)"
assert_canonical_utc "$SITE_B_ACTIVITY_ANCHOR"

curl -fsS \
  -F 'name=Retention QA purged site' \
  -F 'slug=retention-qa-reused' \
  -F "artifact=@$QA_CLIENT_DIR/v1.zip;type=application/zip" \
  -o "$QA_CLIENT_DIR/site-b-create.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites" | grep -qx '201'

SITE_B_ID="$(json_value "$QA_CLIENT_DIR/site-b-create.json" id)"
SITE_B_DEPLOYMENT_ID="$(json_value "$QA_CLIENT_DIR/site-b-create.json" activeDeploymentId)"
SITE_B_ARTIFACT_URL="$(map_artifact_url "$(json_value "$QA_CLIENT_DIR/site-b-create.json" artifactUrl)")"

curl -fsS -X PATCH \
  -H 'Content-Type: application/json' \
  --data-binary '{"mode":"finite","days":1}' \
  -o "$QA_CLIENT_DIR/site-b-retention.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites/$SITE_B_ID/retention" | grep -qx '200'
SITE_B_EXPIRES_AT="$(json_value "$QA_CLIENT_DIR/site-b-retention.json" lifecycle.expiresAt)"
assert_canonical_utc "$SITE_B_EXPIRES_AT"
assert_one_day_deadline "$QA_CLIENT_DIR/site-b-retention.json" "$SITE_B_ACTIVITY_ANCHOR"

control_curl -fsS -X PUT -H 'Content-Type: application/json' \
  --data-binary "{\"now\":\"$SITE_B_EXPIRES_AT\"}" \
  "$CONTROL_ORIGIN/clock"
control_curl -fsS -X POST -H 'Content-Type: application/json' \
  --data-binary '{}' "$CONTROL_ORIGIN/sweep"
curl -fsS -o "$QA_CLIENT_DIR/site-b-expired.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites/$SITE_B_ID" | grep -qx '200'
SITE_B_PURGE_AFTER="$(json_value "$QA_CLIENT_DIR/site-b-expired.json" lifecycle.purgeAfter)"
assert_canonical_utc "$SITE_B_PURGE_AFTER"
assert_three_day_recovery_window "$QA_CLIENT_DIR/site-b-expired.json" "$SITE_B_EXPIRES_AT"
```

將 clock 設成 `purgeAfter` 的精確值。Restore 必須回 `404 SITE_NOT_FOUND`，但 sweep 前 artifact directory 仍在：

```bash
control_curl -fsS -X PUT -H 'Content-Type: application/json' \
  --data-binary "{\"now\":\"$SITE_B_PURGE_AFTER\"}" \
  "$CONTROL_ORIGIN/clock"

http_status="$(curl -sS -o "$QA_CLIENT_DIR/site-b-restore.json" -w '%{http_code}' \
  -X POST "$MANAGEMENT_ORIGIN/api/sites/$SITE_B_ID/restore")"
test "$http_status" = '404'
test "$(json_value "$QA_CLIENT_DIR/site-b-restore.json" error.code)" = 'SITE_NOT_FOUND'
test -d "$ARTIFACTS_DIRECTORY/$SITE_B_ID"
```

執行 sweep，確認產品 API、SQLite 與 filesystem 都已刪除：

```bash
control_curl -fsS -X POST -H 'Content-Type: application/json' \
  --data-binary '{}' "$CONTROL_ORIGIN/sweep"

http_status="$(curl -sS -o "$QA_CLIENT_DIR/site-b-detail.body" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites/$SITE_B_ID")"
test "$http_status" = '404'
http_status="$(curl -sS -o "$QA_CLIENT_DIR/site-b-artifact.body" -w '%{http_code}' \
  "$SITE_B_ARTIFACT_URL")"
test "$http_status" = '404' && test ! -s "$QA_CLIENT_DIR/site-b-artifact.body"
test ! -e "$ARTIFACTS_DIRECTORY/$SITE_B_ID"

(cd apps/server && node - "$DATABASE_PATH" "$SITE_B_ID" <<'NODE'
const Database = require("better-sqlite3");
const [databasePath, siteId] = process.argv.slice(2);
const database = new Database(databasePath, { readonly: true, fileMustExist: true });
try {
  for (const [table, column] of [["sites", "id"], ["site_retention", "site_id"], ["deployments", "site_id"]]) {
    const count = database.prepare(`SELECT COUNT(*) count FROM ${table} WHERE ${column} = ?`).get(siteId).count;
    if (count !== 0) process.exit(1);
  }
} finally {
  database.close();
}
NODE
)
```

最後以相同 slug 建立全新的 Site：

```bash
curl -fsS \
  -F 'name=Retention QA recreated site' \
  -F 'slug=retention-qa-reused' \
  -F "artifact=@$QA_CLIENT_DIR/v2.zip;type=application/zip" \
  -o "$QA_CLIENT_DIR/site-b-recreated.json" -w '%{http_code}' \
  "$MANAGEMENT_ORIGIN/api/sites" | grep -qx '201'

SITE_B_RECREATED_ID="$(json_value "$QA_CLIENT_DIR/site-b-recreated.json" id)"
SITE_B_RECREATED_DEPLOYMENT_ID="$(json_value "$QA_CLIENT_DIR/site-b-recreated.json" activeDeploymentId)"
test "$SITE_B_RECREATED_ID" != "$SITE_B_ID"
test "$SITE_B_RECREATED_DEPLOYMENT_ID" != "$SITE_B_DEPLOYMENT_ID"
test "$(json_value "$QA_CLIENT_DIR/site-b-recreated.json" lifecycle.status)" = 'active'
node - "$QA_CLIENT_DIR/site-b-recreated.json" <<'NODE'
const site = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
if (site.deployments.length !== 1 || site.deployments[0].versionNumber !== 1 || !site.deployments[0].isActive) process.exit(1);
NODE

SITE_B_RECREATED_URL="$(map_artifact_url "$(json_value "$QA_CLIENT_DIR/site-b-recreated.json" artifactUrl)")"
curl -fsS "$SITE_B_RECREATED_URL" > "$QA_CLIENT_DIR/site-b-recreated.html"
cmp "$QA_CLIENT_DIR/site-b-recreated.html" "$QA_CLIENT_DIR/v2/index.html"
```

建立 response 應是 `201`，新 Site 與 deployment ID 都不同，deployment history 從 version 1 開始，artifact 內容是 v2，不是已刪除的 v1。

## 停止 Harness 後確認 Listener 與暫存資料都已清除

回到第一個 terminal 按 `Ctrl-C`。等待 `pnpm qa:retention` 完整結束，不要直接關閉 terminal 或用 `kill -9`。

在第二個 terminal 確認 cleanup：

```bash
test ! -e "$(dirname "$READY_FILE")"

for origin in "$MANAGEMENT_ORIGIN" "$ARTIFACT_ORIGIN" "$CONTROL_ORIGIN"; do
  if curl -sS --connect-timeout 1 "$origin/" >/dev/null 2>&1; then
    printf 'listener 仍可連線：%s\n' "$origin" >&2
    exit 1
  fi
done

unset CONTROL_TOKEN
case "$(basename "$QA_CLIENT_DIR")" in
  retention-qa-client.*) rm -r -- "$QA_CLIENT_DIR" ;;
  *) printf '拒絕刪除未識別的 client directory：%s\n' "$QA_CLIENT_DIR" >&2; exit 1 ;;
esac
```

只有 harness 自己建立且 ownership marker、device、inode 與 real path 都吻合的 run directory 才會被刪除。若 shutdown 回報 cleanup failure，保留該目錄並記錄錯誤，不要手動對不明路徑執行 recursive delete。

## PASS 只涵蓋已走完的 Retention 時間行為

全部命令通過後，可將以下項目標成 PASS：

- Active Site 在 `expiresAt` 等值 sweep 後進入 Expired。
- Expired artifact 的 HTML 與相對路徑 asset 都回空 body `404`，資料仍保留到 purge。
- 在 `purgeAfter - 1 ms` restore 成功，原 Site、deployment history 與 artifact 不變。
- 在 `purgeAfter` 等值 restore 回 `404 SITE_NOT_FOUND`。
- 等值 sweep 後 metadata、retention row、deployment history 與 artifact files 都消失。
- 永久刪除後可重用 slug，並建立不同 Site ID、不同 deployment ID 與全新 version 1 內容。
- 停止 harness 後三個 listener 都無法連線，run directory 已刪除。

不要把 AuthN/AuthZ、Private Site、owner／非 owner 權限或 System Demo 改成 PASS；這些項目沒有經過本 Journey 驗證。
