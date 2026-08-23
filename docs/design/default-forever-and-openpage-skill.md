# 新 Site 預設永久保留，Client 只安裝一份 Openpage Skill

## 結論

新 Site 未指定 retention 時永久保留。Server 環境變數 `DEFAULT_SITE_RETENTION_DAYS=-1` 代表永久，`1` 至 `365` 代表有限天數；其他值拒絕啟動。既有 Site 不變。

Client distribution 將 `openpage-publish` 與 `openpage-admin` 合併成一份繁體中文 `openpage` Skill。新 Release 與 installer 直接採用新名稱，不提供舊 Skill 自動遷移。

## 使用者需求

- 發布者未指定期限時，頁面與固定網址持續存在。
- 發布者可用 `--days 1..365` 建立有限期限 Site，也可用 `--forever` 明確要求永久。
- 維運者可用 `DEFAULT_SITE_RETENTION_DAYS` 統一設定新 Site 的預設政策。
- Agent 安裝一份 `openpage` Skill 後即可使用頁面發布與管理指令。

## 預設與生命週期

- `page deploy <path>` 未帶 retention 選項時，採用 Server 預設；Server 預設是永久。
- `DEFAULT_SITE_RETENTION_DAYS=-1` 表示永久；`1..365` 表示有限天數。
- Request 明確帶入 `--days` 或 `--forever` 時，該次選擇優先於 Server 預設。
- 有限期限 Site 的有效活動、expiry、3 天恢復期與 purge 規則不變。
- 變更只影響升級後建立的新 Site，不修改既有 retention row。

## 單一 Openpage Skill

- 新 archive 只包含 `openpage/SKILL.md`。
- Skill 使用繁體中文，列出 deploy、list、show、history、open、rollback、retention、restore、delete 與 config。
- 指令參數以 installed `page --help` 與 `page <command> --help` 為準。
- Skill 不包含 audit，也不指示 Agent 直接呼叫 Management HTTP 或 SQLite。
- rollback、retention、restore、delete 與 stale conflict 的 `--force` 保留目標確認規則。
- Installer 不遷移或刪除舊 `openpage-publish`／`openpage-admin`。這次直接更新 Release contract，因為尚無實際安裝者需要升級相容。

## Out of Scope

- 不修改 API wire format、SQLite schema、scheduler 或既有 Site。
- 不實作 hard-link 去重、CAS、版本 pruning、容量 guard、WAL checkpoint 或其他硬碟優化。
- 不發布新的 GitHub Release。

## Acceptance Criteria

- Given `DEFAULT_SITE_RETENTION_DAYS=-1` 或未設定, When 建立 Site 且 request 未指定 retention, Then Site 是 forever 且 `expiresAt=null`。
- Given `DEFAULT_SITE_RETENTION_DAYS=1` 或 `365`, When 建立 Site 且 request 未指定 retention, Then Site 使用相同天數的 finite policy。
- Given env 是 `0`、`-2`、`366`、小數、空字串或非數字, When Server 啟動, Then 啟動失敗且不建立資料。
- Given request 明確指定 `--days` 或 `--forever`, When 建立 Site, Then request policy 覆蓋 Server 預設。
- Given 升級前已有 finite 與 forever Site, When Server 升級重啟, Then 原 retention、lifecycle 與 deployment 不變。
- Given 使用者選擇安裝 Skills, When installer 完成, Then 選定的 Codex／Claude 目錄只新增一份 `openpage` Skill。
- Given Skills archive 建置完成, When verifier 檢查內容, Then archive 不含 `openpage-publish`、`openpage-admin` 或 audit 指令。
