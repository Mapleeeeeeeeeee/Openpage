# OpenAPI 與 Agent CLI 探索結果

## 現有邊界

- Management routes集中在`apps/server/src/controllers/site-controller.ts`。目前handler內手動以Zod解析，Fastify route沒有schema metadata，不能直接產出完整OpenAPI。
- Multipart使用streaming parser與disk staging，`attachFieldsToBody`為false。此安全邊界不能為了Swagger改成整包buffer。
- Shared Zod contracts位於`packages/contracts`；create目前要求name與slug，deployment尚無label，error details可省略。
- PublishingService在全域mutation coordinator中執行prepare、promote與SQLite metadata切換；Repository使用IMMEDIATE transaction。
- Web以`apps/web/src/api/site-api.ts`的`SiteApi`作port，ViewModel與View不直接接觸fetch。該adapter目前手寫path、method與FormData，並以shared Zod做runtime response validation。
- SQLite使用WAL、FULL synchronous與5秒busy timeout。不同Site mutation會安全排隊；本功能不更換persistence。
- Root scripts、server與Web都有build、typecheck、test及coverage gate；`tsconfig.scripts.json`另檢查root scripts。

## Backend 必要演進

### Fire-and-forget create

- Create multipart只讓artifact保持required；name、slug、label與initial retention改為optional。
- Server在artifact通過prepare後產生Site UUID；缺name或slug時使用同一UUID。
- Web表單仍可透過自己的`SiteApi`port要求name與slug，不因較寬的HTTP contract改變UX。

### Deployment label

- 新migration在deployments新增nullable label；NULL代表依version衍生預設label。
- Version 1預設`Initial deployment`；後續預設`Deployment <version>`。
- API response中的label保持required，DB NULL不洩漏到consumer。

### Optimistic conflict

- Update需提交expected active deployment；force只能略過此比較。
- Compare-and-set放在Repository同一個IMMEDIATE transaction內，不能只在Service預查。
- Stale result回穩定409 error，且promoted filesystem內容要補償移除，原active與history保持。
- Web ViewModel從目前Site填expected deployment；第一版Web不提供force UI。

### URL target resolution

- CLI可直接使用UUID呼叫既有detail route。
- Artifact URL path包含slug，不保證等於Site ID；既有Web Site已使用人類slug。
- 增加管理用resolve-by-slug endpoint，需能讀Active與Expired Site；不能重用只回Active artifact candidate的query。
- 未來Auth接入後，同一endpoint套owner scope，非owner維持404。

## OpenAPI 單一真相

- 現有stack是Fastify 5.12、Zod 4.4、TypeScript 7.0。
- `@fastify/swagger` 9與`fastify-type-provider-zod` 7的官方相容範圍涵蓋現有Fastify與Zod版本。
- JSON routes可直接使用Zod route schema；multipart仍保留streaming parser，並由共享route contract metadata產生requestBody，避免另一份path、method、status與field-name定義。
- 每個operation提供stable operationId，列出params、request、每個success status與documented error。
- OpenAPI使用3.1與deterministic committed spec；generation check產到temp後逐檔比較，不能依dirty worktree判斷。
- Zod cross-field refinement無法完整轉成JSON Schema；Web與CLI adapter仍須保留canonical Zod runtime validation。

## Generated client 候選

- Orval 8.24支援Node 22.18以上、Fetch client、multipart、runtime fetch injection與HTTP response return type；Node24符合。
- openapi-typescript 7.13目前peer dependency仍是TypeScript 5，專案使用TypeScript 7。
- openapi-fetch已進入維護期的風險需由architect依最新官方資訊確認。
- Architecture必須用真實spec做generation＋TS7＋Vite＋Node compile spike，再定案generator；不能只靠package metadata。
- 建議獨立`packages/api-client`保存generated低階client。Web與CLI各自有adapter，不能讓ViewModel、View或CLI presentation直接依賴generated code。

## Web 演進

- 保留`SiteApi`interface與現有MVVM tests；只替換adapter下方transport。
- Adapter繼續驗exact status、success Zod schema、error Zod schema與malformed response。
- Deployment label加入VersionList；主標題使用label，source filename保留為次要資訊。
- Publish adapter加入expected active deployment與label；ViewModel外部仍可維持`publish(file)`。
- Error details需與CLI固定JSON error contract一起收斂為required object。

## CLI package

新增private workspace package`apps/cli`，binary為`page`。`main.ts`只負責composition與exit code；command回typed result，由單一renderer處理stdout與stderr。

候選依賴均已核對Node24相容性：

- Commander 15：command parsing、async action、help與global options；raw argv guard另行拒絕duplicate option。
- env-paths 4：取得macOS、Windows與XDG user config directory。
- open 11：跨平台要求OS開啟browser。
- yazl 3.3：streaming deterministic directory ZIP，避免現有demo builder將完整100 MiB內容多份留在memory。

`write-file-atomic`最新版要求較新的Node24 patch；單欄位config可沿用Node fs自行做temp、fsync、rename，不需要新增依賴。

## Artifact input

- HTML：readable regular `.html` file，上傳時保留HTML filename。
- ZIP：metadata preflight檢查root index、path、entry type、symlink、encryption、collision與extension；Server仍驗實際uncompressed bytes。
- Directory：root有regular`index.html`，拒絕dotfile、symlink與non-regular entry；排序normalized POSIX paths後stream到0600 temp ZIP，固定mtime、mode與compression level。
- Scan後與打包後比較size／mtime，來源改動就停止。
- CLI不能複製Server的path/extension safety invariant。Node-only validation應抽成shared package；Browser contracts不承載Node path或ZIP metadata。
- Server limits可由env調整，CLI沒有capability endpoint。第一版只preflight不隨環境改變的結構規則；數值limit由Server回精確error。
- Node Blob直接append到FormData會以`blob`作filename；CLI adapter需建立帶`.html`或`.zip`名稱的File或自訂serializer，並用真multipart test驗證Server收到的filename。

## CLI runtime 邊界

- `runCli(argv, dependencies)`注入API adapter、artifact preparer、config store、browser launcher、credential provider、stdout、stderr、cwd與environment。
- Commander parse前辨識output mode與duplicate option，確保parse error在JSON模式仍只輸出JSON。
- Config只含apiUrl，使用strict schema、0700 directory、0600 file與atomic write；空環境變數視為invalid，不回退default。
- Target URL只接受HTTP／HTTPS、無credentials/query/fragment、path精確為`/s/{slug}/`；Server負責slug resolution。
- `page open`先由Management API取得canonical artifactUrl，再交給browser launcher，不能直接open使用者輸入。
- CredentialProvider第一版回null，不加Authorization；token不進config、log或error。未來Bearer provider不改command。
- Directory temp ZIP在success、validation failure、network error與signal abort後都清除。Signal exit沿用標準128＋signal語意。

## 測試與交付風險

- Generation spike需驗Orval或替代方案可由真spec在TS7、Node24與Vite編譯。
- OpenAPI contract tests驗operationId、multipart required/optional、status與errors；不要逐行測generated files。
- Web adapter tests驗path、method、multipart filename、expected deployment、exact status及runtime malformed response。
- CLI unit tests驗grammar、output、exit codes、config precedence、target normalization、browser、artifact preflight與temp cleanup。
- CLI black-box使用dynamic Management／Artifact listeners與temp DB/filesystem，走new UUID deploy、directory update、history、rollback、retention、show/list與delete。
- Same-Site CAS需有Repository transaction test、Service compensation test與真HTTP two-client Journey。
- Root build、typecheck、test、coverage、acceptance與generation drift gate都要包含新packages。

## 建議 Build Sequence

1. Contracts、migration、Repository label/default與CAS。
2. PublishingService的UUID defaults、initial retention、label、stale error與internal callers。
3. HTTP contracts、slug lookup、streaming route schema與OpenAPI spec。
4. 真spec generation spike後建立generated client package與drift gate。
5. Web adapter遷移並維持runtime Zod validation。
6. CLI parser、config、target、output與credential seams。
7. Shared artifact validation、directory streaming ZIP與CLI commands。
8. CLI real-listener Journey、操作手冊、完整gates與QA交付。
