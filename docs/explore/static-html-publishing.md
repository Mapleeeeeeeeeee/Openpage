# Static HTML 發布服務探索結果

查證日期：2026-08-14

## 採用結論

MVP 不直接 fork 現有專案。自行實作需求限定的薄服務，並參考 HostedAt 的不可變 deployment、active version 指標、安全解壓與錯誤清理方式。

截至查證日，HostedAt 的功能最接近，但改成無登入 MVP 需要拆除既有認證及大量不相關能力。其他方案不是缺少版本與 rollback，就是引入更重的部署基礎設施；導入成本沒有低於自行完成限定範圍。

## Workspace 現況

- 專案起始時是空目錄，沒有既有程式碼、框架慣例或部署設定。
- 已建立 Git repository 與 PM 設計文件。
- 架構可以依 MVP 邊界選擇最小技術棧，不需要維持既有相容性。

## HostedAt 最接近，但不適合直接 fork

[HostedAt](https://github.com/cryguy/hostedat) 使用 MIT license，原生具備 ZIP 上傳、固定 subdomain、deployment history、rollback 與 site delete。它的 storage 實作也已限制 Zip Slip、symlink、檔案數、單檔大小與總解壓大小。

不採用的原因：

- Web UI 不接受單一 HTML；CLI 只接受目錄。
- 管理 API 強制使用內建 email/password、JWT 與 role，沒有無登入模式。
- 沒有 Microsoft、Google 或 GitHub SSO provider。
- 沒有本需求指定的副檔名 allowlist。
- 專案還包含 Workers、KV、D1、Durable Objects、analytics 與多種 storage backend，超出 MVP。
- UI 宣稱接受 tar.gz/tgz，但後端只使用 ZIP 解壓，存在可重現的前後端契約落差。
- 截至查證日，專案只有一位 contributor、3 stars、1 fork；最新 release [v2.5.1](https://github.com/cryguy/hostedat/releases/tag/v2.5.1) 與最新 commit 都停在 2026-03-05。

參考位置：

- [管理路由與認證](https://github.com/cryguy/hostedat/blob/master/internal/api/routes.go)
- [部署與 rollback handlers](https://github.com/cryguy/hostedat/blob/master/internal/api/deploy_handlers.go)
- [Storage 與 ZIP 安全限制](https://github.com/cryguy/hostedat/blob/master/internal/storage/storage.go)
- [MIT license](https://github.com/cryguy/hostedat/blob/master/LICENSE)

## 替代方案都缺少核心能力或過重

### StaticDeploy

[StaticDeploy](https://github.com/staticdeploy/staticdeploy) 的 bundle、固定 entrypoint 與版本切換模型接近需求，也能關閉 auth 並預留 OIDC。不過主要發布方式是 CLI/CI，正式持久化需要 PostgreSQL 與 S3-compatible storage，而且已長期沒有維護。

### dufs

[dufs](https://github.com/sigoden/dufs) 持續維護，提供拖放上傳、靜態檔案服務、WebDAV 與基本權限。它沒有 site、deployment、版本歷史或 rollback 模型；補完後仍等同自行實作核心。

### OpenShip

[OpenShip](https://github.com/oblien/openship) 支援 prebuilt artifact、固定 domain 與 rollback，但定位是完整 PaaS。自架需要登入，標準 stack 包含 PostgreSQL、Redis、OpenResty 與容器管理，超出 MVP 的操作與安全邊界。

## 架構可沿用的結論

- Site 與 Deployment 分開；Deployment 一旦建立就不改寫。
- Site 只保存 active deployment 指標；更新與 rollback 原子切換該指標。
- 新版本先在隔離暫存目錄完成驗證，再移入正式 storage；任何錯誤都清除半成品。
- SQLite 保存 metadata，本機 filesystem 保存展開後的版本內容。
- 管理介面與 artifact 內容使用不同 origin。
- HTML 與 ZIP 共用 deployment pipeline；單一 HTML 在隔離目錄中成為 `index.html`。
- 保留壓縮檔大小、單檔大小、解壓總量與檔案數限制，另加副檔名 allowlist。
