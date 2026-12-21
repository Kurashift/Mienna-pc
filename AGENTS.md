# Mienna 仓库工作约定

Mienna —— 基于 Tauri v2（Rust + Axum + SQLite）+ React/TypeScript 的 Windows 本地漫画/本子阅读器，与安卓手机端 [Mihon Vienna](https://github.com/Kurashift/mihon-vienna)（Kotlin + Compose，本机位于 `D:\DATA\mihon`）互为姊妹项目。

## 设计基线与开发路线

- 动手前先读 `docs/architecture.md`，所有核心决策（智能两层书库模型、横竖图智能跨页算法、事务化文件管理、随机冷却池、译名互通、同步预埋字段与 P0 → P3 阶段划分）以此为准。
- 面向纯个人独享 PC 环境：**不添加**老板键、密码锁、封面模糊伪装层或多余的隐私开关；聚焦「打开即爽看」。

## 工程与数据安全铁律

- **原始文件名与目录结构始终是权威数据**；中文译名只是数据库中的显示壳，无译名时回退原名。
- **本地库即时呈现**：启动与切换筛选必须直接读取 SQLite 索引与本地缩略图缓存，绝不阻塞等待全盘扫描或解压。
- **身份稳定性**：每个作品与篇目维护不可变 `id`、`sync_uid`（UUID v7）与 `content_hash`，外部改名/移动尽量原位认领，绝不轻易清空进度、译名、标签或自定义封面。
- **文件操作事务化**：导入、打包 CBZ、移动篇目、重命名、合并重复项必须经过操作日志（`op_journal`）与目标完整性校验，单事务提交数据库后再清理旧文件；删除/清理默认移入系统回收站，导入默认复制不删源文件。
- **筛选计数同源**：「全部 / 未读 / 在读 / 已读」、标签、收藏、搜索的计数与可见列表必须共用完全一致的查询条件。
- **同步字段预埋**：数据库表从 P0 起保留 `sync_uid`、`content_hash`、`updated_at`、`deleted_at`，避免 P3 对接手机 Mihon 插件时大改表结构。
- **API 单一事实来源**：前端书架与阅读器（含图片流与缩略图）统一走本地 Axum HTTP API + 少量 Tauri 原生桌面命令，确保 P3 开启局域网访问时无需重写接口。

## 交互与视觉偏好

- **直接沿用 Mihon 视觉体系**：配色与表面层级严格使用 `docs/architecture.md` 中的 Mihon Material 3 语义 CSS 变量（禁止在组件里硬编码色值，方便后续扩展 Mihon 同源预设主题）。
- **深色画廊 + 安静克制**：封面为主角，减少多余说明文字、副标题、成功提示和确认弹窗；用选中态、数值变化、进度或撤销反馈表达结果。
- **PC 横屏优先**：所有阅读交互按桌面宽屏与键鼠/滚轮设计，双页智能跨页必须尊重「竖图并排、横图独占」原则。
- **先追踪完整链路再改**：不叠加防御性补丁，不留半成品读写链。

## 工作区与工具卫生

- 任何临时产物（日志、一次性脚本、中间数据、提交信息文件）一律放在仓库根目录下 `_` 开头的文件夹（如 `_tmp/`，已被 `.gitignore` 忽略），任务结束时清理干净，不留在根目录。
- Windows PowerShell 下写中文提交信息优先用 UTF-8 文件配合 `git commit -F`，避免命令行中文编码损坏；提交完立即删除临时提交信息文件。
- 密钥、Token、本机环境配置与数据库备份绝不入库。

## 多端同步与大库性能铁律

- **跨端协议对齐**：改动同步协议、字段语义、局域网接口、译名导入导出格式或自定义封面同步时，先对照 `docs/lan-sync-protocol.md` 及手机端姊妹项目（`D:\DATA\mihon` / `Kurashift/mihon-vienna`）的 `app/src/main/java/eu/kanade/tachiyomi/data/mienna/` 与 `source/mienna/MiennaLanSource.kt`，避免单边改协议造成不兼容。
- **绝不伪造未读时间戳**：导入 `.tachibk` 或同步远端状态时，严禁把 `last_modified_at` 等文件元数据时间混入 `last_read_at` / `last_opened_at`，避免未读篇目被误判为「已读到第 1 页」。
- **跨设备累计时长去重**：所有 `mihon-*` 桶都是全量累计快照，统计、历史页与导出时同一篇目的 `mihon-*` 桶一律取 `MAX`（非 `mihon-*` 的 PC 独立会话桶求和，再与 `reading_ledger(source_id=0)` 取 `MAX`），严禁把多端导出/导入的 `mihon-*` 桶直接相加导致 2×/6× 膨胀。
- **显式未读权威投影**：`reading_ledger` 中 `state_version > 0 && completed = 0` 代表显式撤回已读，导入与同步合流时必须按 `state_version` 决胜并反向投影到 `chapters`（清空 `is_read` / `read_page` / `marked_read_at`），禁止旧的 `is_read = 1` 将其复活。
- **按真实大库规模守住查询性能**：按约 `500+` 作品、`6,000` 篇目、`7,000+` 永久账本记录的真实库规模评估，禁止在未建索引的表（如 `reading_ledger(source_id, chapter_url)`）上写 `O(N×M)` 相关子查询；涉及历史页、阅读总览、筛选计数或同步的 SQL 改动，必须用真实库只读副本实测响应耗时（目标百毫秒级），确认无超时白屏后再交付。

## 验证、本机部署与自动提交规范

- **交付前必跑验证**：
  - Rust 侧改代码必须跑 `cargo test -p mienna-core`（必要时补 `cargo clippy`），针对修过的 Bug 补齐回归单测。
  - 前端侧改代码必须跑 `pnpm typecheck` 与 `pnpm build`。
- **本机 Release 安装验收**：用户要求部署/修复桌面端实际体验时，执行 `pnpm tauri build --no-bundle` 构建 `target/release/mienna.exe`，停掉旧进程后备份并覆盖 `C:\Users\Cecilia\AppData\Local\Mienna\mienna.exe`，独立拉起新进程并实测受影响的本地 HTTP API（如 `/api/v1/history/unified`）返回状态码、耗时与关键字段，不得「只编译不安装」或仅凭单测宣称已修好。
- **自动提交与推送（默认开启）**：
  - 完成一个编译与测试全部通过、自洽且验收完毕的改动单元后，**自动执行本地 `git commit` 并 `git push` 到远端**，无需反问「要不要提交/推送」；半成品、未验证的中间态、临时插桩严禁提交或推送。
  - **多窗口并行防撞红线**：提交前必须先看 `git status`，**严禁使用 `git add -A` 或 `git add .`**；必须按本轮实际改动的文件路径精确 `git add <file...>`，绝不把其他并行会话未完结的改动扫进自己的提交。若发现同一文件存在交叉冲突或对方未完结改动导致构建失败，暂停推送并向用户说明。
  - **推送前先同步远端**：`git push` 前先执行 `git fetch origin`；若远端有新提交，优先在干净提交上 `git pull --rebase`（存在未暂存并行改动时勿强行 rebase，先汇报），禁止任何 `git push --force` 改写远端历史。
  - 提交信息遵循约定前缀：`feat(...)` / `fix(...)` / `perf(...)` / `refactor(...)` / `docs(...)`。
