# 預設永久與單一 Openpage Skill 架構

## 修改範圍

### Retention

- `apps/server/src/config.ts`：接受 `DEFAULT_SITE_RETENTION_DAYS=-1|1..365`，預設 `-1`；輸出完整 `RetentionPolicy`。
- `apps/server/src/services/publishing-service.ts`：接收完整 default policy；request policy 優先，System Site 固定 forever。
- `apps/server/src/app.ts`：將 config policy 原樣注入 service。
- `packages/contracts/src/site-contracts.ts`：把值為 14 的 Web finite 輸入建議常數重新命名，不再稱為產品預設。
- `.env.example`、Server／CLI 操作文件與現行 retention design／arch：同步 `-1` 與永久預設。

CLI、generated API client、Controller、Repository、SQLite migration 與 scheduler 不需修改。CLI 已保留「未指定 retention」，Repository 已用 `NULL` 表示 forever。

### Skill 與 Release

- 刪除 `skills/openpage-publish/SKILL.md` 與 `skills/openpage-admin/SKILL.md`。
- 新增繁體中文 `skills/openpage/SKILL.md`，內容以已確認草稿為準並移除 audit。
- `scripts/release/distribution-contract.mjs` 的 `SKILL_NAMES` 只保留 `openpage`。
- Archive builder／validator、installer、workflow 與文件沿用 `SKILL_NAMES`，更新單一 Skill 的測試預期。
- `scripts/release/install-page.template.sh` 不增加舊 Skill migration；重新 render `install-page.sh`。

## Interface

```ts
type AppConfig = {
  defaultSiteRetentionPolicy: RetentionPolicy;
};

type PublishingServiceOptions = {
  defaultRetentionPolicy: RetentionPolicy;
};
```

Env mapping：

```text
unset or -1 -> { mode: "forever" }
1..365      -> { mode: "finite", days }
other       -> startup config error
```

Policy priority：

1. System Site 固定 forever。
2. Request 明確提供 retention 時使用 request policy。
3. 其他新 Site 使用 Server default policy。

## Data Flow

```text
page deploy（未帶 retention）
  -> multipart 省略 retention fields
  -> Controller 保留 undefined
  -> PublishingService 使用 injected default policy
  -> Repository 在既有 transaction 寫 forever NULL 欄位
  -> response retention.mode=forever、expiresAt=null
```

新 Release 的 Skills archive：

```text
openpage-skills.tar.gz
  LICENSE
  manifest.json
  openpage/
    SKILL.md
```

## 實作順序

1. 修改 config、PublishingService interface、composition、contracts constant 與 fixtures。
2. 更新 Server／CLI integration、acceptance 與 lifecycle 文件。
3. 合併 Skill，將 distribution contract 改成單一名稱。
4. 更新 installer、archive、workflow、操作文件與 generated installer。
5. 執行完整 CI、deterministic release package／verify 與 installer acceptance。

## Test Strategy

### Unit

- Config 精確驗證 unset、`-1`、`1`、`365` 與所有 invalid classes；把 `0` 或 `-2` 誤當 forever 時必須失敗。
- PublishingService 驗證 omission、explicit finite、explicit forever 與 System Site 的優先順序；assert repository record 與 response。
- Skill policy 驗證單一 `openpage`、支援指令、預設永久、目標確認與不含 audit／direct HTTP／SQLite。
- Distribution policy 驗證 archive allowlist 精確為 `openpage`；加入任一舊名稱時失敗。

### Integration

- Real SQLite／filesystem／HTTP／CLI：未設定 env 的 `page deploy` 得到 forever，明確 `--days` 仍得到 finite。
- Restart 同一 DB：既有 finite／forever Site 的 retention、lifecycle 與 deployment 不變。
- Real installer temporary HOME：Codex、Claude、all、none 的安裝與解除安裝只處理 `openpage`。
- Real release archive：連續建置兩次 bytes 相同，tree 只含 `openpage`，candidate `page --version`／`--help` 正常。

Fake clock／ID 只用於可重現日期與 identifier；SQLite、filesystem、CLI process、archive 與 installer 使用真實邊界。

## 硬碟研究不進入本次實作

目前最大持久占用來自每個 deployment 保存完整內容；最大暫存占用來自 Controller 與 Storage 重複保存 upload。現況測試 volume 約 810 KiB，尚無需要引入去重、pruning 或容量管理的證據。本輪不預留 storage abstraction。
