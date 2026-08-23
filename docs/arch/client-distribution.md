# Architecture: Openpage Client Distribution

## CI 先守住主幹，Release 再發布同一份已驗證資產

Client distribution 分成四個可獨立驗證的邊界：一般 CI、deterministic release packaging、POSIX installer，以及兩個 Agent Skills。一般 CI 對 pull request 與 `main` 使用唯讀 token。Tag workflow 先在唯讀 job 完成版本檢查、完整品質 gates、打包及 macOS／Linux smoke；只有最後的 publish job 取得 `contents: write`，而且不執行 repository 內的程式碼。

CLI bundle 由既有 workspace 透過以下命令產生，不將三個 private workspace package 發布至 npm：

```sh
pnpm --config.inject-workspace-packages=true \
  --filter @static-html-publishing/cli deploy --prod <staging-directory>
```

目前 deploy 產物已實測可搬移，`node_modules` 內的 symlink 都是相對連結且解析後仍位於 bundle。Client runtime 沒有 native addon；packaging gate 也會拒絕 `.node`、ELF 與 Mach-O，executable bit 只留給 manifest 明列的 JavaScript／shell entry points。因此同一份 bundle 支援 Node.js 24 上的 macOS／Linux x64 與 arm64。

Installer 不直接讀寫 env-paths 產生的 config 路徑。設定 API URL 時只呼叫已建置的 `page config set api-url`，避免建立第二份 config contract，也保留目前 `envPaths("openpage")` 的既有位置。

## 發布與安裝各自只有一條信任路徑

```mermaid
flowchart LR
    Tag["vX.Y.Z tag"] --> Verify["唯讀 verify-and-package job"]
    Verify --> Assets["固定五個 Release assets"]
    Assets --> OS["macOS / Linux black-box smoke"]
    OS --> Publish["contents: write publish job"]
    Publish --> Release["GitHub Release"]
    Release --> Installer["install-page.sh"]
    Installer --> Check["SHA-256 + archive policy"]
    Check --> CLI["atomic CLI switch"]
    Check --> Skills["selected personal Skills"]
    CLI --> Config["page config set api-url"]
```

GitHub Release 是下載來源；`checksums.txt` 是資產完整性來源；archive manifest 是解壓後內容與 link 結構的來源。三者用途不同，任何一層不符都停止安裝。Checksum 能偵測下載內容被替換，但不等同簽章；本功能不宣稱能抵抗 GitHub repository 或 release token 遭接管。

## Files to Create / Modify

### 新建

| File                                                   | Purpose                                                                                                                                                    |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ci.yml`                             | 對 pull request 與 `main` 執行 frozen install、build、typecheck、test、coverage、acceptance、release dry-run 與文件檢查；全 workflow 僅 `contents: read`。 |
| `.github/workflows/release.yml`                        | 對 `v*` tag 執行版本 gate、打包、跨 OS 安裝 smoke，最後由獨立 job 建立 GitHub Release。                                                                    |
| `LICENSE`                                              | Apache License 2.0官方全文；repository、archives、Release asset、CLI安裝目錄與Server image共用相同bytes。                                                  |
| `install-page.sh`                                      | 產生後提交的 POSIX installer；支援互動、非互動、安裝、升級與解除安裝。                                                                                     |
| `scripts/release/archive-policy.mjs`                   | 解析 tar header、PAX metadata、manifest 與解壓後 tree；驗證 path、entry type、mode、hash 與 symlink。                                                      |
| `scripts/release/archive-manifest.mjs`                 | 從 staging tree 產生排序固定、含每個 entry identity 的 manifest。                                                                                          |
| `scripts/release/distribution-contract.mjs`            | 集中Apache-2.0 SPDX identifier、LICENSE digest，以及既有owner、asset、version、schema與limit contract。                                                    |
| `scripts/release/build-assets.mjs`                     | 驗證版本、執行 workspace deploy、移除非 runtime metadata、建立 deterministic CLI／Skills archives 與 checksums。                                           |
| `scripts/release/render-installer.mjs`                 | 將 installer template 與 canonical archive validator 組合成 `install-page.sh`；`--check` 防止生成檔漂移。                                                  |
| `scripts/release/install-page.template.sh`             | Installer shell flow；archive validator 由 renderer 注入，不手動複製兩份政策。                                                                             |
| `scripts/release/verify-assets.mjs`                    | 驗證固定 asset allowlist、checksums、archive manifests、版本與 executable contract。                                                                       |
| `scripts/release/candidate-cli-smoke.mjs`              | 解出並搬移已驗證的candidate CLI asset，以bounded subprocess執行`page --version`與`page --help`。                                                           |
| `scripts/release/verify-versions.mjs`                  | 驗證 tag 與 canonical package versions。                                                                                                                   |
| `scripts/release/select-previous-release.mjs`          | 依canonical stable SemVer選出前一個Release並產生workflow output，不在YAML重寫版本規則。                                                                    |
| `scripts/release/validate-workflow-upgrade-inputs.mjs` | 使用canonical tag/asset grammar驗證bootstrap upgrade輸入，shell不另維護規則。                                                                              |
| `scripts/release/materialize-bootstrap.mjs`            | 依canonical ownership與archive schema建立首版upgrade所需的owned `0.0.0` state。                                                                            |
| `scripts/release/installer-acceptance.mjs`             | 以隔離 HOME、prefix、PATH 與本機 assets 驗證安裝、升級、失敗復原及解除安裝。                                                                               |
| `scripts/release/github-origin-harness.mjs`            | 從 runner 外部將 installer 寫死的 GitHub HTTPS hosts 導向 candidate asset server，不修改 installer bytes或公開 origin contract。                           |
| `scripts/release/fixtures/bootstrap-v0.0.0/`           | 由 source 建立未曾公開的 schema-v1舊版資產，讓第一個 Release 仍能驗證 upgrade transaction。                                                                |
| `scripts/release/workflow-policy.test.mjs`             | 驗證 workflow triggers、job permissions、publish job 不 checkout／不執行 repository code。                                                                 |
| `scripts/release/archive-policy.test.mjs`              | 驗證 traversal、absolute path、duplicate、hard link、escaping symlink、manifest mismatch 與 checksum failure。                                             |
| `scripts/release/archive-memory-probe.mjs`             | 在受限Node process中驗證指定archive並回報memory usage，供archive policy test判定streaming resource gate。                                                  |
| `scripts/release/installer-options.test.mjs`           | 驗證 TTY／pipe／flags 的決策表與參數衝突。                                                                                                                 |
| `scripts/release/workflow-bootstrap-upgrade-smoke.sh`  | 串接首版bootstrap到exact candidate的workflow journey；版本與asset輸入仍委派canonical JS validator。                                                        |
| `skills/openpage-publish/SKILL.md`                     | 供 Agent 發布、更新、查看頁面；只使用 `page --json`。                                                                                                      |
| `skills/openpage-admin/SKILL.md`                       | 供 Agent rollback、retention、restore、delete 與 Audit 查詢；只使用 `page --json`。                                                                        |
| `scripts/release/skills-policy.test.mjs`               | 驗證兩個 Skills 的 manifest、名稱、禁止能力與 CLI JSON contract。                                                                                          |
| `docs/operations/client-installation.md`               | 說明互動／非互動安裝、PATH、升級、解除安裝與 config 保留政策。                                                                                             |

### 修改

| File           | Change                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| `package.json` | 加入 `ci`、`docs:check`、`release:package`、`release:verify`、`release:test` 與 installer acceptance scripts。 |
| `.gitignore`   | 忽略本機 release staging／output，不忽略 tracked installer。                                                   |
| `README.md`    | 加入下載後檢閱再安裝、`curl \| sh`、non-interactive 與 Server 分離部署的入口。                                 |

## `vX.Y.Z`、Apache-2.0 與七份 package manifest 必須完全一致

Root `package.json` 是 canonical version。`scripts/release/verify-versions.mjs` 使用嚴格的 stable SemVer `X.Y.Z`，不接受 leading zero、pre-release、build metadata、range 或前後空白。以下七份 manifest 必須宣告相同版本與 `license: "Apache-2.0"`：

- `package.json`
- `apps/cli/package.json`
- `apps/server/package.json`
- `apps/web/package.json`
- `packages/api-client/package.json`
- `packages/artifact-policy/package.json`
- `packages/contracts/package.json`

Tag 必須逐字等於 `v${rootVersion}`。CLI 的 `page --version`、CLI archive manifest、Skills archive manifest 與 ownership marker 也必須回報同一個 `X.Y.Z`。一般 CI 在沒有 tag 時仍驗證七份 manifest 一致；Release workflow 再驗證 tag。

Installer 的 `--version` 接受 `latest`、`X.Y.Z` 或 `vX.Y.Z`，後兩者正規化成 `vX.Y.Z`。其他字元一律拒絕，不將輸入直接拼進 shell command。`latest` 透過 GitHub Releases API 取得最新非 draft、非 prerelease release 的 `tag_name`，再套用同一個 tag validator。

## 每個 Release 固定只有五個上傳資產

GitHub 自動產生的 source archives 不算 uploaded assets。Publish job 只接受以下五個名稱，不能多也不能少：

```text
openpage-page-cli.tar.gz
openpage-skills.tar.gz
install-page.sh
LICENSE
checksums.txt
```

`checksums.txt` 固定以檔名排序，使用兩個空白分隔 lowercase SHA-256 與檔名，且恰好包含其他四個資產。Installer 先下載整份 checksums，拒絕重複、未知、缺少或格式不符的 row，再以 Node.js `crypto` 驗證實際 bytes。執行中的 installer 無法自我驗證；README 的安全路徑是先下載 `install-page.sh` 與 `checksums.txt`、核對後再執行。Installer 只下載 CLI archive及使用者選擇的 Skills archive；兩份 archive 內都包含相同的 Apache-2.0 `LICENSE`。

所有 archive 在 Ubuntu release runner 以排序固定、`uid=0`、`gid=0`、空 owner、固定 mode 與 `mtime=SOURCE_DATE_EPOCH` 建立。同一 commit 連續打包兩次必須得到相同 SHA-256。CLI archive 的唯一 root 是：

```text
openpage-page-cli/
  LICENSE
  manifest.json
  package/
    package.json
    dist/**
    node_modules/**
```

Workspace deploy 產生的 `pnpm-lock.yaml`、`pnpm-workspace.yaml`、`.modules.yaml`、`.package-map.json` 與 workspace state 不屬於 runtime allowlist，驗證 CLI 可執行後才從 staging tree 移除。Runtime dependencies隨附的license與NOTICE檔不在移除清單。`manifest.json` 使用 schema version 1，記錄 product、version，以及每個其他 entry 的相對 path、type、mode；regular file 另記 size 與 SHA-256，symlink 另記原始 relative target。Entry 以 bytewise path 排序，不能重複。

Skills archive 的唯一 root 是：

```text
openpage-skills/
  LICENSE
  manifest.json
  openpage-publish/SKILL.md
  openpage-admin/SKILL.md
```

Skills archive 不接受 symlink、hard link、額外檔案或 executable bit。若 Skill 後續需要 supporting files，必須先修改 schema allowlist與測試，不能只把檔案塞進 archive。

## Archive 在解壓前後都要驗證

`archive-policy.mjs` 直接讀 gzip 解壓後的 tar blocks，不依賴 `tar -t` 的文字輸出。它只接受 regular file、directory、symlink、必要的 PAX metadata；拒絕 hard link、device、FIFO、GNU sparse、未知 type、無效 header checksum與 archive 尾端多餘資料。每個 entry 同時受下列限制：

- path 必須是 UTF-8 relative POSIX path，不能是空字串、absolute path、含 NUL、反斜線、`.`、`..`、空 segment、控制字元或重複 path。
- PAX 只能覆寫 `path`、`linkpath`、`size` 與 `mtime`；其餘 key 拒絕，避免不同 tar 實作產生不同語意。
- symlink target 必須是 relative path；從 link parent 正規化後仍位於 archive root，且最終只能解析到 manifest 中的 entry。
- entry 數、單檔大小與解壓總 bytes 都有高於正常 bundle、但固定寫死的上限，避免壓縮炸彈耗盡磁碟或記憶體。
- CLI 只允許 `dist/main.js` 與 manifest 明列的 dependency JavaScript／shell entry points保留 executable bit；不接受 `.node`、ELF、Mach-O 或 archive root 外內容。

通過 SHA-256 與 tar preflight 後，installer 才以系統 `tar` 解到 mode `0700` 的新暫存目錄。解壓時不還原 owner。解壓後再以 `lstat` walk，不跟隨 symlink，逐項比對 manifest 的 type、mode、size、hash與 link target；最後以 `realpath` 驗證全部 symlink 沒有離開暫存 root。任何 archive 內容都不能在這些檢查完成前執行。

## TTY 決定是否詢問，flags 決定答案

Installer 是 POSIX `sh`，需要 Node.js 24、`curl` 與 `tar`，不需要 git、npm、pnpm、sudo 或 shell rc 修改。它先驗證 `node -p process.versions.node` 的 major 是 24，再連線 GitHub。

公開 flags 固定為：

```text
--version <latest|X.Y.Z|vX.Y.Z>   default: latest
--prefix <absolute-path>           default: $HOME/.local
--api-url <url>                    default: unchanged
--skills <none|codex|claude|all>  non-interactive default: none
--interactive
--non-interactive
--yes
--uninstall
--purge-config
--help
```

`--interactive` 與 `--non-interactive` 互斥。沒有指定時，stdin 與 stdout 都是 TTY 才進互動模式；pipe、redirect 或缺少 TTY 時直接進 non-interactive mode，不讀 stdin。`--interactive` 必須能讀寫 `/dev/tty`，否則失敗。互動模式以 flags 預填答案，只詢問未指定的 prefix、API URL 與 Skills，最後顯示版本、所有 target 與 config 動作；沒有 `--yes` 時必須取得一次確認。Non-interactive mode 永不確認，未提供 API URL 就不碰 config，未提供 Skills 就只安裝 CLI。

Prefix 必須是正規化後的 absolute path；installer 不用 `eval` 展開 `~` 或環境字串。API URL 不由 shell 自訂第二套 parser，會在寫入前以 staged `page config set api-url` 搭配隔離 HOME 做預驗證。Shell arguments 全部以獨立 argv 傳遞，不把 prefix、URL、version 或 target 放進 `sh -c`。

解除安裝時 `--skills` 表示一併移除哪些平台的兩個 Skills，省略即不碰 Skills。`--purge-config` 必須明確指定，且透過尚可執行的 `page config unset api-url` 執行；預設保留 config。`--yes` 只省略互動模式的最後確認，不會放寬 ownership、checksum 或 archive policy。

## CLI 以 version directory 與固定 symlink 原子切換

預設 prefix 的 managed paths 是：

```text
~/.local/bin/page
~/.local/share/.openpage-installer/owner.json
~/.local/share/.openpage-installer/active-transaction.json
~/.local/share/.openpage-installer/transactions/<transaction-id>/**
~/.local/share/openpage/install-state.json
~/.local/share/openpage/current
~/.local/share/openpage/versions/X.Y.Z/**
```

`.openpage-installer` 是不隨 `openpage` payload rename 的 durable control root。第一次安裝先在 `share` 下建立含 `owner.json` 的 sibling temporary directory，`fsync` 後 rename 成 control root；因此 crash 只會留下可辨識的 temporary directory，不會留下沒有 marker卻無法判定 ownership 的正式 control root。既有 control root若缺少正確 owner identity與 canonical prefix就停止。Control root同一時間只允許一個 `active-transaction.json`；lock owner與 journal transaction ID必須相同。

`install-state.json` 是 payload 內的 regular file，schema version 1，包含 owner identity `github.com/Mapleeeeeeeeeee/Openpage`, canonical prefix、current version、CLI asset SHA-256與 installer version。每個 version directory 另有 installer 產生的 ownership marker。Marker 不在 release archive 內，不能由 archive 冒充。

第一次安裝若 `bin/page`、managed root 或目標 version 已存在，只有下列情況可沿用或更新：root marker identity 與 canonical prefix 相符、version marker相符，且 `bin/page` 是 installer 建立並仍指向 `../share/openpage/current/package/dist/main.js` 的 symlink。任何 regular file、其他 symlink target、缺少 marker或 identity 不符都視為 foreign path，停止且不覆寫。Installer 不提供繞過此檢查的 `--force`。

安裝／升級依序執行：

1. 在 durable control root 建立不可預測名稱、mode `0700` 的 transaction directory。先保存 operation、transaction ID、原 `current` link、`bin/page` identity、原 `install-state.json` 的 exact bytes與 SHA-256，以及每個 Skills／config target的原狀態，再原子建立 `active-transaction.json`。
2. 下載、驗證並解壓 CLI；執行 staged `page --version`、`page --help` 與 config 預驗證。
3. 將 staged version directory rename 到 `versions/X.Y.Z`。第一次安裝的 `openpage` root先帶有 journal transaction ID marker；既有且完整相同版本視為 idempotent，既有但不符 marker或 hash則拒絕。
4. 建立 `current.next` relative symlink，以同一 directory 內的 rename 取代 `current`。
5. 第一次安裝才建立 `bin/page.next`，確認 `bin/page` 未被占用後 rename；升級不重建固定 launcher symlink。
6. 將新的 `install-state.json` 寫到相鄰 temporary file並 rename。Journal phase在 rename 前後各自 `fsync`，不能只靠 state file推測是否已切換。
7. 執行選定的 Skills 與 config 動作；每個 replace前都先把原 target rename到該 filesystem的 transaction backup，再更新 durable journal phase。
8. 全部 user-visible targets驗證成功後將 journal phase原子改成 `committed`。之後只做 roll-forward cleanup：清除 backups與 journal，最多保留 current 與前一個 installer-owned version，再移除更舊且 marker相符的目錄。

`active-transaction.json` 只指向 control root內、名稱等於 transaction ID的 directory；recovery不接受 journal提供任意 path。Skills target與相鄰 backup path由 platform、validated absolute home與 transaction ID重新推導，再與 journal identity比對，不直接採用 journal中的 path字串。每一步開始前將原 target identity與預定動作寫入 journal並 `fsync` file／parent directory。Phase只有 `prepared`、`payload-installed`、`links-switched`、`state-written`、`side-effects-written`、`committed`。下次 invocation 在任何新操作前依 phase執行：

- Phase早於 `committed`：反向恢復 Skills與config、逐 byte恢復舊 `install-state.json`（原本不存在就移除新檔）、恢復舊 `current`與`bin/page`，再移除只帶本 transaction ID marker的新 version／首次安裝 root。
- Phase等於 `committed`：不恢復舊版，只完成 backup、quarantine、舊 version與 journal cleanup。

Rollback完成後逐項比對 journal保存的 type、link target與 SHA-256；不符時保留 journal並停止，不能猜測或刪除未知檔案。這使第一次安裝在 `install-state.json` 建立前 crash時仍能安全移除本次建立的 root，也使升級在 state rename後 crash時能明確還原 state bytes，而不只切回 `current`。跨 prefix 與 personal Skills directories 無法用一次 filesystem rename 達成全域 atomic；durable journal 與每個 target所在 filesystem的 staging／backup提供可恢復交易，不能把它描述成單一 filesystem atomic transaction。

Config 是另一個既有交易邊界。Installer 在切換前用隔離 HOME 預驗證 URL，完成 CLI／Skills 後才在取消 `PAGE_API_URL` 影響的 subshell 中執行：

```sh
page config set api-url "$api_url" --json
page config get api-url --json
```

Installer 在 mutation前以 `page config list --json` 將 `stored` value或 `null`記入 durable journal。它解析 set／get的單一 JSON document，要求 set 成功，且 get 的 `source` 是 `user`、`value` 等於 set 回傳的 normalized value。Rollback用可執行的 staged／quarantine CLI把原值 set回去，或在原值是 `null` 時 unset；若 recovery發現目前 stored value既不是 journal中的新值也不是舊值，視為同時有人改 config，保留 journal並停止而不覆寫。ConfigStore 自己負責 mode `0700` directory、mode `0600` file、lock 與 atomic replace。Installer 不推導也不搬移目前 macOS 的 `openpage-nodejs` config directory；若未來要改 env-paths suffix，另開 config migration 功能。

解除安裝也先在 durable control root寫完整 journal；`--purge-config` 在 payload仍可執行時進行並記錄前後值。驗證 markers後，將整個 `openpage` payload rename到 control root的 transaction quarantine，將 `bin/page` rename成 transaction backup，再處理所選 Skills。Phase進入 `committed` 前 crash會把 quarantined payload與 page link rename回原位，`install-state.json` 因 payload整體恢復而逐 byte回到原值；commit後 crash只會完成 quarantine與backup刪除。最後僅在 journal、quarantine與其他 managed install都不存在時移除空的 owned control root；若清理中斷，留下的 owner marker不影響已完成的 uninstall，下一次 invocation會安全收尾。Installer只刪除 manifest／marker列出的 paths，不遞迴刪除無法證明由 installer 建立的 prefix、`bin` 或 personal skills root。

## Skills 各自限制可做的工作與需要確認的動作

Installer 只在使用者選擇後下載 `openpage-skills.tar.gz`。正式 personal target 固定為：

- Codex：`${CODEX_HOME:-$HOME/.codex}/skills`
- Claude Code：`$HOME/.claude/skills`

`CODEX_HOME` 若存在必須是 absolute path。每個 `openpage-publish`／`openpage-admin` directory 都加入 installer 產生的 `.openpage-owner.json`，記錄 repository identity、skill name、version與 asset SHA-256。更新用相鄰 staging directory與 backup rename；同名 foreign directory、marker不符或同名 symlink一律停止。解除安裝也只移除 marker與 identity皆相符的兩個 directory，不移除平台 skills root。

兩個 Skill 的共同 contract：

- 先執行 `page --version`，再以 `page ... --json` 呼叫 CLI；不解析 human output。
- 使用既有 config或 command-level `--api-url`；不自行保存 URL以外的資料。
- 不啟動或部署 Server，不直接呼叫 Management HTTP、不存取 SQLite、不讀寫 token。
- CLI 回傳非 0 或 JSON `ok: false` 時保留 error code、details與 request ID供除錯，不猜測成功。
- 不自行加 `--force`，也不替使用者確認 delete、rollback或 retention 變更。

`openpage-publish` 僅涵蓋 deploy、更新、list、show、history與取得 Artifact URL。`openpage-admin` 涵蓋 rollback、retention、restore、delete與 Audit 查詢；可能移除內容或改變 active deployment 的 command 必須先取得使用者明確確認。Skills 不複製 CLI 的參數 parser或 API schema，讓 `page --json` 保持唯一 machine contract。

## 一般 CI 與 Tag Release 使用不同權限

### `.github/workflows/ci.yml`

Triggers 是 `pull_request` 與 `push` 到 `main`。Workflow-level permissions 只有 `contents: read`，並以 ref 為 concurrency key；新 commit 取消舊的同 ref run。所有 third-party／GitHub actions 使用完整 commit SHA pin，旁邊註明 upstream version。

CI使用三個可平行的jobs；branch protection要求三者全部成功：

1. `quality`：frozen install後執行build、typecheck、test、coverage、acceptance、docs與release tests。
2. `package`：獨立frozen install後依序build workspace、建立candidate assets、verify、搬移並執行candidate CLI，再建立第二份assets並依verifier metadata的完整allowlist逐一比較bytes。
3. `docker`：使用pinned Buildx/QEMU完成雙平台build，再執行native Compose/Caddy smoke與always-run owned cleanup。

不在 PR job 使用 secrets、不執行 `pull_request_target`、不授予 `contents: write`。效能 full soak 沿用既有 release／scheduled政策，不因 client distribution 重複接進每次 PR；installer acceptance 只做 bounded resource smoke。

### `.github/workflows/release.yml`

Trigger 只接受 `push.tags: ["v*"]`。Workflow-level仍是 `contents: read`：

1. `verify-and-package` 在 Ubuntu x64 重新跑一般 CI全部 gates，驗證 tag後打包兩次並比較 SHA-256，輸出固定五個 assets作為 workflow artifact。
2. `install-smoke` matrix 下載同一個 unpublished workflow artifact，在 `ubuntu-latest` 與 `macos-14` 使用 Node.js 24 執行 candidate `install-page.sh` 的 non-interactive install、upgrade、Skills與uninstall black-box journey。Gate 另掃描 bundle沒有 native binaries；這使同一份受測 JavaScript asset可用於 x64與arm64，不假裝 GitHub hosted runner 已覆蓋所有 CPU架構。
3. `upgrade-smoke` 依版本歷史選擇tracked bootstrap或前一個stable Release，驗證相同prefix從舊版升級到exact candidate。
4. `publish` 需要前三個 jobs成功，environment 可選擇綁定 maintainer approval；此 job才設定 `contents: write`。它不 checkout、不執行 asset中的 installer或 JavaScript，只下載已驗證 workflow artifact與metadata，以固定 shell／`gh` 命令核對 tag、asset allowlist與 checksums。

Publish job 若同 tag 已存在任何 release，直接失敗，不更新、不 clobber。它先建立新的 draft、逐一 upload 固定 assets、重新列出 asset names與 sizes；全部符合才 publish。Upload／驗證失敗時只刪除本次記錄 ID 的 draft，既有 release不受影響。Workflow取消與 timeout 的 cleanup step也執行相同 ID-scoped刪除。`LICENSE` 必須與repository root、兩份archives及七份package manifests的Apache-2.0宣告一致。

### Unpublished smoke 執行的 installer 與發布資產逐 byte 相同

Public `install-page.sh` 內的 API與download origins固定為 `https://api.github.com` 與 `https://github.com/Mapleeeeeeeeeee/Openpage`，不提供 environment variable、flag或 test branch改寫。`install-smoke` 不產生 test variant；它直接執行 workflow artifact中的 candidate script。

`github-origin-harness.mjs` 在 installer process外啟動本機 HTTPS server，使用測試 CA簽發含 `api.github.com`、`github.com` 的 certificate，並暫時將 runner hosts mapping指到 loopback。Server只實作 latest release metadata與 `/Mapleeeeeeeeeee/Openpage/releases/download/<tag>/<fixed-asset>`，response bytes直接來自同一份 unpublished workflow artifact。Child process只額外取得測試 CA trust設定；installer看到的 scheme、host、repository path與production完全相同。Harness結束時無論成功、signal或timeout都恢復 hosts mapping並停止 listener。

Workflow在 mapping前記錄 candidate installer SHA-256，執行 `sh <workflow-artifact>/install-page.sh ...`，結束後再算一次 SHA-256，兩者都必須等於 candidate `checksums.txt` 的 `install-page.sh` row。`render-installer.mjs --check` 同時證明 tracked script等於 template生成結果；workflow policy test拒絕 origin override、test-mode conditional與第二份 installer。這讓 pre-publish gate測到即將上傳的相同 bytes，測試能力留在 runner network harness，不進入公開 installer contract。

## Test Strategy

測試的 expected values 來自 design journeys、固定 asset contract與手算 filesystem state，不從一次實際輸出複製 snapshot。既有 CLI 應用 acceptance 與新的 distribution acceptance 分開，才能判斷失敗發生在 CLI 行為還是打包／安裝邊界。

### Unit tests 保護純政策與決策表

| Contract        | Cases that must fail if the contract regresses                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Version/license | 七份 manifest版本或Apache-2.0宣告不一致、tag缺 `v`、leading zero、pre-release、bundle manifest與`page --version`不同。                                                   |
| Checksums       | uppercase／長度錯誤hash、單空白、duplicate、missing、unknown filename、下載後byte改變。                                                                                  |
| Tar policy      | `../`、absolute path、PAX path覆寫、duplicate、hard link、device、escaping／cyclic symlink、manifest遺漏／多列、hash／mode／size不符、壓縮上限。                         |
| Installer mode  | stdin/stdout TTY四種組合、forced modes、`--yes`、API URL省略、Skills省略、互斥或重複 flags。                                                                             |
| Ownership       | foreign file／symlink／directory、marker identity錯誤、prefix改變、完整同版本 idempotency、first install／upgrade／uninstall各phase中斷、`install-state.json` rollback。 |
| Skills policy   | 恰好兩個 Skills、正確 frontmatter、只用 `page --json`、沒有 HTTP／SQLite／Server／token 指令、destructive操作要求確認。                                                  |
| Workflow policy | PR token唯讀、只有 publish job可寫、tag-only publish、actions SHA pin、publish job不 checkout／不執行 repo code、candidate installer hash不變、沒有origin override。     |

測試 archive parser 時使用手工建立且 expected entry明確的最小 tar fixtures，不讓產生器與驗證器共用同一個 path normalization函式，否則同一個 bug 會同時產生與接受錯誤 archive。

### Integration tests 驗證因果鏈與失敗復原

- Journey 1：pseudo-TTY 回答 prefix、API URL、Codex／Claude選項，確認摘要前無寫入、確認後四個 target與 config皆正確。
- Journey 2：以隔離 PATH 只提供 `sh`、Node.js 24、`curl`、`tar`及必要 OS utilities；不提供 git/npm/pnpm。Piped installer 不讀 stdin，預設只安裝 CLI。
- Journey 3：先安裝 N，再對 N+1 分別注入 download、checksum、tar、manifest、smoke、rename失敗；每次都執行舊 `page --version`並確認 config未變。
- Journey 4：在 Codex、Claude與 all 三種 target安裝兩個 Skills；foreign同名 directory時原內容逐 byte不變，已更新的平台依 journal復原。
- Journey 5：從 workspace deploy到五個 assets完整執行，確認Release與兩份archive的`LICENSE`，再將 CLI archive搬到另一個 absolute directory後執行 `page --version`／`--help`，證明沒有 workspace path runtime dependency。
- Uninstall：預設保留 config與未選 Skills；`--purge-config`才讓`page config get`回到非 user source；foreign path與額外 user file不刪除。
- Crash recovery：在 first install、upgrade、uninstall的每個 journal phase 強制終止 process；下次執行依 commit phase rollback或roll forward，並逐 byte驗證 `install-state.json`，不留下指向不存在 version的 `current`。

一般 CI 的 upgrade測試由 `fixtures/bootstrap-v0.0.0` source產生完整五資產組合。Fixture含最小但可執行的 `page` stub、schema-v1 bundle manifest、installer ownership markers與固定 expected checksums；stub只實作 distribution journey需要的 `--version`、`--help`與 config commands。Fixture builder與candidate builder共用公開 archive schema，但 fixture expected paths、version `0.0.0`與hash由測試逐項手算驗證，不提交不透明的舊 binary archive。Exact candidate installer先透過 HTTPS harness安裝 fixture `0.0.0`，再安裝 candidate，讓每次 PR都會測到舊 state、symlink與marker的upgrade因果鏈。

Tag workflow另依 GitHub Release API列出 stable releases，排除 draft、prerelease與candidate tag，再以 SemVer選出最高且低於candidate的版本。若找到前一版，workflow下載前一版固定五資產、用其 `checksums.txt` 驗證後，先執行前一版的真實 `install-page.sh` 建立舊狀態，再執行逐 byte相同的candidate installer升級；前一版缺資產、checksum或安裝失敗都讓 release gate失敗，不能退回synthetic fixture。

若 repository沒有任何更早的 stable Release，這就是第一個 Release。Tag workflow明確記錄 `upgradeSource: bootstrap-v0.0.0`，執行同一個tracked synthetic fixture journey，並跳過「真實前一版」案例；它不能把candidate自身安裝兩次當成upgrade。第二個及之後的 Release 必須使用真實前一版，synthetic fixture只保留給一般 CI regression與首版bootstrap。

### Release black-box acceptance 從使用者入口驗證

Release workflow matrix 與 QA 都只取得 design document、五個 candidate assets及一台乾淨環境，不讀 implementation。最低驗收為：

1. 在 macOS與Linux以 non-interactive mode 安裝到含空白的 absolute prefix。
2. 確認 `page --version` 等於 tag，並在 PATH沒有 git/npm/pnpm時執行 `page --help`。
3. 設定 API URL，確認 `page config get api-url --json` 回傳 normalized URL與 `source: user`。
4. 安裝 Codex／Claude Skills，確認恰好兩個、foreign collision不被覆寫。
5. 從上述明確選定的真實前一版或首版 `bootstrap-v0.0.0` 升級 candidate；破壞 candidate archive byte後重試，確認 checksum failure且舊版仍可執行。
6. Uninstall後 CLI與所選 owned Skills消失，config與foreign files保留。

ARM64 acceptance 不能只靠「JavaScript應可攜」推論。第一個公開 Release 前，QA 至少在一台 macOS arm64執行相同 candidate assets；Linux arm64在有 runner時加入相同 matrix。Packaging gate拒絕 native binary，讓未覆蓋的架構風險保持可見而不製造四份內容相同的資產。

## Build Sequence and Commit Boundaries

每一個 commit 都必須保持既有 `pnpm test` 可通過；後一個 commit不能依賴尚未提交的生成檔。

1. **一般 CI**：新增唯讀 `ci.yml` 與對應 root aggregate script，不含 release權限。Commit：`ci: verify pull requests and main`。
2. **Release policy與deterministic assets**：新增 version、archive、manifest、asset builder／verifier及其測試。Commit：`feat(release): build deterministic client assets`。
3. **Installer**：新增 template、renderer、tracked `install-page.sh`、ownership／journal實作與 black-box acceptance。Commit：`feat(installer): install the page client safely`。
4. **Agent Skills**：使用 prompt-writing流程建立兩個 Skills，加入 policy test與跨 Codex／Claude安裝 journey。Commit：`feat(skills): distribute Openpage agent workflows`。
5. **Tag release**：新增 read-only package、cross-OS smoke及最小 write publish jobs；在 repository rules要求 CI成功後才允許 tag。Commit：`ci: publish verified client releases`。
6. **使用者文件**：加入安裝、升級、解除安裝、checksum與Server分離部署說明。Commit：`docs: document client installation`。

第一個 tag 必須在上述 commits 全部合併、branch protection生效且 arm64 QA完成後才建立。這個功能不代替 Server containerization；Docker部署應另有 Server image、persistent volume、healthcheck與部署文件的架構與驗收。
