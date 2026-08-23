# 用 Docker Compose 部署 Openpage Server

Openpage Server 可以用 repository 內的 `Dockerfile` 與 `compose.yaml` 部署。這個部署方式支援單一 Linux 主機、單一 Server replica；主機不需要安裝 Node.js 或 pnpm。
Runtime image的`/opt/openpage/LICENSE`包含Apache License 2.0完整條款。

## 部署前先準備兩個 DNS 名稱

準備兩個指向部署主機的名稱：

- Management，例如 `publisher.example.com`。只允許受信任的使用者連線。
- Artifact，例如 `pages.example.com`。用來公開已發布的頁面。

兩者不能使用相同 hostname。Openpage 目前沒有內建的 Management 登入機制，不要把 Management port 直接公開到 Internet。

主機需要 Docker Engine、Docker Compose plugin，以及可用的 TLS reverse proxy。Openpage 支援 Linux `amd64` 與 `arm64` build；repository 目前不提供預建 image。

## 第一次啟動會建立持久化 volume

1. Clone repository，切換到要部署的 release tag。
2. 建立 Docker 設定檔：

   ```sh
   cp .env.docker.example .env.docker
   ```

3. 編輯 `.env.docker`，填入兩個公開 HTTPS origins。保留三個 `*_BIND=127.0.0.1`，讓 ports 只接受本機連線。
4. 檢查 Compose 展開後的設定：

   ```sh
   docker compose --env-file .env.docker config
   ```

5. Build 並啟動 Server：

   ```sh
   docker compose --env-file .env.docker up --build --detach --wait
   ```

6. 確認 Management health 與 Metrics：

   ```sh
   curl --fail --show-error http://127.0.0.1:3000/health
   curl --fail --show-error http://127.0.0.1:9464/metrics
   ```

`openpage-data` volume 掛載在 container 的 `/data`。SQLite、WAL、artifacts、發布暫存檔、trash 與 mutation lock 都保存在這個 volume。刪除或重建 container 不會刪除 volume；執行 `docker compose down --volumes` 會刪除資料。

## Reverse proxy 必須分開 Management 與 Artifact

`deploy/Caddyfile.example` 提供內部 HTTP routing 範例。它只監聽 port 8080，適合放在既有 TLS gateway 後方，或改成你的 Caddy TLS site blocks。若 Caddy 在同一個 Compose network，`server:3000` 與 `server:3001` 會解析到 Openpage service；若 Caddy 直接跑在 host，將 upstream 改成 `127.0.0.1:3000` 與 `127.0.0.1:3001`。

啟動 Caddy 前設定：

```sh
export OPENPAGE_MANAGEMENT_HOSTNAME=publisher.example.com
export OPENPAGE_ARTIFACT_HOSTNAME=pages.example.com
export OPENPAGE_MANAGEMENT_USER=openpage-admin
caddy hash-password
export OPENPAGE_MANAGEMENT_PASSWORD_HASH='貼上上一個指令產生的 bcrypt hash'
caddy validate --config deploy/Caddyfile.example
```

Management route 需要 Basic Auth，Artifact route 不需要認證。其他 hostname 一律回 404；Caddyfile 沒有 Metrics route。

目前 `page` CLI 不會送出 reverse-proxy Basic Auth credentials。CLI 使用者應透過 VPN、private network 或 IP allowlist 存取 Management；若使用 Basic Auth，需由支援該認證方式的 gateway 或 client 呼叫 API。

TLS certificate、DNS 與對外 firewall 由部署管理者設定。TLS proxy 應把原始 `Host` header 送給 Openpage，且只把 Artifact hostname 公開給一般訪客。Metrics port 維持 host loopback，或只開放給受控的監控網路。

## 日常檢查使用 Health、Logs 與 Metrics

查看 container 與 health 狀態：

```sh
docker compose --env-file .env.docker ps
curl --fail --show-error http://127.0.0.1:3000/health
```

追蹤 structured logs：

```sh
docker compose --env-file .env.docker logs --follow --tail 200 server
```

抓取 Prometheus Metrics：

```sh
curl --fail --show-error http://127.0.0.1:9464/metrics
```

`/metrics` 只存在於 port 9464 的獨立 listener。Management 與 Artifact 的 `/metrics` 應回 404。不要透過公開 reverse proxy 暴露 port 9464。

## 備份前要正常停止 Server

Openpage 使用 SQLite WAL，metadata 與 artifacts 也必須保持一致。受支援的備份方式是正常停止 Server，再備份整個 `/data` volume；只複製 `app.sqlite` 不構成完整備份。

```sh
docker compose --env-file .env.docker stop server
mkdir -p backups
SERVER_ID="$(docker compose --env-file .env.docker ps --all --quiet server)"
DATA_VOLUME="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$SERVER_ID")"
BACKUP_FILE="openpage-data-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
test -n "$DATA_VOLUME"
docker run --rm \
  --mount "type=volume,src=$DATA_VOLUME,dst=/data,readonly" \
  --mount "type=bind,src=$PWD/backups,dst=/backup" \
  alpine:3.22 \
  tar -czf "/backup/$BACKUP_FILE" -C /data .
docker compose --env-file .env.docker start server
```

將 `backups/$BACKUP_FILE` 移到受控且加密的備份位置。備份可能包含未公開的頁面內容、部署歷史與 Audit events。

## 還原會覆蓋整個 `/data` volume

先停止 Server，確認 `DATA_VOLUME` 是目前 Openpage container 掛載在 `/data` 的 volume，再清空並還原。以下操作會刪除該 volume 的現有內容：

```sh
docker compose --env-file .env.docker stop server
SERVER_ID="$(docker compose --env-file .env.docker ps --all --quiet server)"
DATA_VOLUME="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$SERVER_ID")"
BACKUP_FILE=openpage-data-20260821T120000Z.tar.gz
test -n "$DATA_VOLUME"
docker run --rm \
  --mount "type=volume,src=$DATA_VOLUME,dst=/data" \
  --mount "type=bind,src=$PWD/backups,dst=/backup,readonly" \
  alpine:3.22 \
  sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + && tar -xzf "/backup/$1" -C /data' sh "$BACKUP_FILE"
docker compose --env-file .env.docker start server
docker compose --env-file .env.docker ps
```

還原後重新走一次 health、Management API 與 Artifact 讀取檢查。

## 升級採停止、備份、重建、啟動

同一時間只能有一個 Server container 寫入 `/data`。不要用 rolling update，也不要同時啟動新舊版本。

1. 記錄目前部署的 tag 或 commit。
2. 依上一節停止 Server並備份完整 volume。
3. 切換到新的 release tag。
4. Build 並啟動：

   ```sh
   docker compose --env-file .env.docker build --pull server
   docker compose --env-file .env.docker up --detach --wait server
   ```

5. 驗證 health、發布一個測試頁面、讀取 Artifact，並檢查 logs 與 Metrics。

若升級失敗，停止新版本，切回舊 tag，還原升級前的完整 volume，再重新 build 與啟動舊版本。Migration 不保證可由舊版程式直接降級，因此 rollback 不能沿用已被新版寫入的 volume。

## 關閉與刪除的影響不同

正常停止會讓 Node 收到 SIGTERM，Openpage 最多有 30 秒完成 listener drain、background work 與 SQLite 關閉：

```sh
docker compose --env-file .env.docker stop
```

刪除 container 與 network但保留資料：

```sh
docker compose --env-file .env.docker down
```

只有確定不再需要任何 Openpage 資料時，才刪除 volume：

```sh
docker compose --env-file .env.docker down --volumes
```

## 這個部署方式只支援單一 replica

不要將同一個 `/data` volume 同時掛載給多個 Openpage Server。SQLite、filesystem artifacts 與 mutation lock 是單機一致性設計，不支援 Kubernetes、Swarm、多主機 shared filesystem、外部 PostgreSQL、object storage 或 zero-downtime rolling update。

若使用 bind mount 取代 named volume，host 目錄必須讓 image 內的 non-root `node` user 可寫。Container root filesystem 是 read-only；只有 `/data` 與 `/tmp` 可寫。
