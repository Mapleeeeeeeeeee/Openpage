# Openpage Server Docker Deployment

## 背景與問題

Openpage Server 已有 production entrypoint、health check、graceful shutdown與持久化資料目錄，但repository沒有Dockerfile、Compose或container smoke。使用者可以自行從source部署，卻無法用一份受支援的容器設定重現相同runtime。現有Metrics listener固定綁在container內的loopback，外部Prometheus也無法抓取。

本功能提供單機、單replica的官方Docker部署。它保留Management與Artifact兩個origin的隔離，將全部持久資料放在同一個volume，並在CI驗證image build、health、發布流程、關閉與重啟後的資料持續存在。

## 使用者角色

- Server管理者：在一台主機上用Docker Compose部署Openpage，負責DNS、TLS、存取控制與備份。
- 維運者：透過health、structured logs與Prometheus metrics判斷服務狀態。
- 開發者：需要可重現且不依賴本機node_modules的container build與smoke test。

## 需求情境

- Server管理者：When我不想在host安裝Node/pnpm與build toolchain，I want to build並啟動官方image，so I can用固定runtime部署Openpage。
- 維運者：When服務在container內執行，I want to從受限的host或監控網路抓metrics，so I can沿用既有可觀測性。
- 開發者：WhenDocker相關檔案改變，I want CI啟動真container走一條發布與重啟journey，so I can避免只通過Dockerfile語法但runtime缺檔。

## 設計意圖

- 使用Node.js 24.x或26.x Debian slim的multi-stage build；builder與runtime採相同Node major、OS、libc與arch，避免`better-sqlite3` native binary漂移。
- Runtime image只含server production dependencies、built server、built web與migrations，不含source、dev dependencies、pnpm store或build cache。
- Runtime image在`/opt/openpage/LICENSE`包含Apache License 2.0完整條款。
- Container以non-root user執行，`/data`是唯一持久化邊界；資料庫、WAL、artifacts、tmp、trash與mutation lock都位於同一filesystem。
- Management、Artifact與Metrics在container內分別監聽固定port；Management與Artifact public URLs必須使用不同hostname。
- 新增`METRICS_HOST`，預設`127.0.0.1`維持非container部署的安全行為。Compose明確設`0.0.0.0`，但預設只publish到host loopback。
- Compose預設只將三個port綁到host `127.0.0.1`。Production public traffic由reverse proxy提供TLS與Management存取控制。
- Deployment只支援單replica。一般共享volume、多個container同時寫SQLite與artifacts不在支援範圍。
- Docker healthcheck使用Node 24／26內建`fetch`呼叫Management `/health`，不為此額外安裝curl。
- Container收到SIGTERM後使用既有graceful shutdown，Compose提供足夠的stop grace period。

## User Journey

### Journey 1：管理者首次啟動

前置條件：已安裝Docker Engine與Compose，已複製Docker環境設定範例。

1. 管理者設定兩個不同的public hostnames與持久化volume。
2. 管理者執行`docker compose up --build -d`。
3. Image以locked dependencies完成build，container以non-root user啟動。
4. Healthcheck等待Management `/health`回200。
5. Management、Artifact與Metrics只從設定的host bind addresses可達。

### Journey 2：發布與讀取頁面

前置條件：container healthy，client已指向Management URL。

1. 使用者透過`page deploy`發布HTML。
2. Management回傳Artifact URL。
3. 使用者從Artifact hostname讀到內容。
4. 維運者抓取Metrics，看到對應HTTP與publishing series。

### Journey 3：正常關閉與重啟

前置條件：已有一個發布完成的Site。

1. 管理者執行Compose stop/restart。
2. Docker送出SIGTERM，Openpage完成graceful shutdown而不是被立即SIGKILL。
3. Container重啟後health恢復。
4. 原有Site metadata、history與Artifact content仍可讀。

### Journey 4：Production reverse proxy

前置條件：管理者有兩個DNS名稱與TLS proxy。

1. `publisher.example.com`代理到Management port，並套用SSO、Basic Auth、IP allowlist或private network保護。
2. `pages.example.com`代理到Artifact port，不與Management共用hostname或path prefix。
3. Metrics port只提供給host或監控網路，不公開到Internet。

### Journey 5：CI container smoke

前置條件：pull request或main push包含目前repository內容。

1. CI建置image，確認runtime不是root且沒有dev-only入口。
2. CI以臨時volume與動態host ports啟動container。
3. CI等待health、發布HTML、讀取Artifact、抓Metrics。
4. CI送SIGTERM並驗證正常退出。
5. CI使用同一volume啟動新container，驗證原資料仍存在。
6. CI移除container、network與volume，確認沒有owned residue。

## 替代流程

- 不使用Docker的使用者仍可沿用source deployment；`METRICS_HOST`省略時行為不變。
- Production可不用Compose，由其他orchestrator提供相同env、ports、volume與SIGTERM contract。
- Metrics不需要從container外抓取時，可維持`METRICS_HOST=127.0.0.1`且不publish metrics port。

## 錯誤情境

### 系統錯誤

- Image缺少migrations、web assets或production dependency：container smoke失敗，CI不得通過。
- `/data`不可寫、migration失敗或SQLite health失敗：container unhealthy或啟動失敗，不能假裝ready。
- Host port衝突：Compose啟動失敗，不更改volume內既有資料。

### 使用者誤操作

- Management與Artifact public URLs使用相同hostname：config validation拒絕啟動。
- `METRICS_HOST`不是有效IP/hostname或port無效：config validation拒絕啟動。
- 未掛載`/data`：允許短暫demo，但文件明確警告container刪除後資料不保留。

### 惡意行為

- Container以non-root執行；runtime filesystem除`/data`與必要OS temp外不提供寫入權限。
- Management預設只publish到host loopback；文件不提供將無auth Management直接暴露Internet的範例。
- Metrics預設只publish到host loopback，不使用Artifact或Management public origin。

## Out of Scope

- Kubernetes、Swarm或多replica部署。
- 外部PostgreSQL、object storage或跨主機shared filesystem。
- 自動取得DNS、TLS certificate、SSO或cloud load balancer。
- 自動backup service；本功能只文件化SQLite-consistent backup要求。
- 發布預建multi-architecture image到GHCR；本輪提供可重現build與CI smoke。

## 整合點

- `createApplication`、server config與Metrics listener。
- Existing `/health`、Management/Artifact ports、structured logs與graceful shutdown。
- pnpm workspace build、`better-sqlite3` native dependency、web dist與migrations。
- GitHub Actions CI。

## Acceptance Criteria

- Given一台只有Docker的x64或arm64 Linux主機
  When管理者build image
  Then image使用Node24相容runtime完成build，且不需要host Node或pnpm。

- Given有效的兩個public hostnames與writable `/data`
  When Compose啟動Server
  Then container以non-root執行並通過Management `/health`。

- Given預設Compose port設定
  When從非host loopback介面連線
  Then Management、Artifact與Metrics不會被預設公開。

- Given `METRICS_HOST=0.0.0.0`且metrics port只綁host loopback
  When維運者從host抓取metrics
  Then取得既有Prometheus內容，且Management/Artifact沒有新增`/metrics`路由。

- Given healthy container與持久化volume
  When client發布HTML
  ThenManagement回傳不同hostname的Artifact URL，且Artifact origin能讀到相同內容。

- Given已發布Site
  When container收到SIGTERM並以同一volume重啟
  Then舊資料與Artifact仍可讀，舊process與listeners已關閉。

- GivenManagement與Artifact public URLs hostname相同或`METRICS_HOST`無效
  When container啟動
  Then啟動以非0結束並提供不含secret/path的structured fatal error。

- Given pull request或main push
  When Docker CI smoke執行
  Then真container完成health、publish、artifact read、metrics、SIGTERM與volume restart journey後job才通過。

## 開放問題

- 第一版不發布GHCR image；若未來需要，需另定image signing、SBOM、provenance與retention政策。
