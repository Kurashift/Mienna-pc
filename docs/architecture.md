# Mienna — 架构与设计蓝图

> 本文档为 Mienna（PC 端本地本子阅读器，Mihon Vienna 桌面姊妹项目）的完整架构与实施基线。

## 1. 产品定位与核心原则

- **独立新项目**：与 Android 端 Mihon Vienna（`d:\DATA\mihon`）彻底解耦，不背负 Android SDK / SAF / 线上图源插件 / 音声频道包袱；通过**统一数据格式与本地 HTTP 协议**和手机端保持互通。
- **纯粹本地阅读体验**：专为 Windows PC 独享环境设计，不引入老板键、密码锁、模糊伪装层等干扰功能；启动即读，封面做主角，日常交互安静克制，沿用 Mihon Vienna「先用布局和状态说话、少弹窗、少文字噪音」的气质。
- **数据安全铁律**：原始文件名与目录结构始终是权威数据；中文译名只是显示壳。所有涉及移动、打包、合并、重命名的本地库操作必须保持**稳定数据库 ID + 事务化/可补偿迁移**，绝不丢阅读进度、已读、书签、译名、标签或自定义封面。

---

## 1.5 视觉与主题系统（沿用 Mihon Material 3 体系）

主题颜色、表面层级与组件语言直接复用 Mihon 的 Material 3 语义色板（源自 `TachiyomiColorScheme`），前端统一通过语义 CSS 变量驱动，便于后续零成本扩展 Mihon 的其他内置主题（Midnight Dusk / Nord / Catppuccin / Tokyo Night / Monochrome 等）与浅色模式。

### 默认深色语义色板（Mihon Default Dark）

| 语义 Token（CSS 变量） | 色值 | 用途 |
| --- | --- | --- |
| `--md-background` / `--md-surface` | `#1B1B1F` | 窗口与书架主背景 |
| `--md-surface-container-lowest` | `#1A181D` | 最底层面板 / 凹槽 |
| `--md-surface-container-low` | `#1E1C22` | 侧边面板 / 次级卡片 |
| `--md-surface-container` | `#211F26` | 左侧导航栏 / 工具栏背景 |
| `--md-surface-container-high` | `#292730` | 悬浮卡片 / 弹出菜单 / 搜索框 |
| `--md-surface-container-highest` | `#302E38` | 选中态底色 / 输入高亮 |
| `--md-on-surface` | `#E3E2E6` | 主文字与标题 |
| `--md-on-surface-variant` | `#C5C6D0` | 次级文字、作者名、计数 |
| `--md-primary` | `#B0C6FF` | 主强调色、活跃按钮与链接 |
| `--md-on-primary` | `#002D6E` | 主按钮文字 |
| `--md-primary-container` | `#00429B` | 主强调容器 / 选中态高亮 |
| `--md-on-primary-container` | `#D9E2FF` | 主强调容器内文字 |
| `--md-secondary` / `--md-on-secondary` | `#B0C6FF` / `#002D6E` | 未读数角标与文字 |
| `--md-secondary-container` / `--md-on-secondary-container` | `#00429B` / `#D9E2FF` | 导航栏选中胶囊与图标 |
| `--md-tertiary` / `--md-on-tertiary` | `#7ADC77` / `#003909` | 本地/已归档/状态徽标 |
| `--md-error` / `--md-error-container` | `#FFB4AB` / `#93000A` | 危险与错误提示 |
| `--md-outline` / `--md-outline-variant` | `#8F9099` / `#44464F` | 描边与细分割线 |

### 桌面端视觉适配规则
- **导航布局**：将手机端底部导航栏映射为桌面左侧窄导航栏（Navigation Rail），选中态沿用 Mihon 胶囊样式（`secondary-container`）。
- **封面卡片**：沿用 Mihon 2:3 封面比例、克制圆角、左上未读/状态角标；补足桌面端鼠标悬停微亮与快捷入口（如一键续读 / 收藏）。
- **阅读器画布**：独立于书架主题色，支持纯黑（`#000000`）、深灰（`#1B1B1F`）或页面边缘自适应取色。
- **可选浅色与多套预设**：保留对应浅色表（背景 `#FEFBFF`、主色 `#0058CA`、导航底 `#F3EDF7`）与主题切换槽位，颜色全部走 CSS 变量不硬编码。

---

## 2. 总体技术架构

选型：**Tauri v2（Rust 核心引擎 + 内嵌 Axum 本地/局域网 HTTP 服务 + SQLite）+ React / TypeScript 前端（Vite + Tailwind CSS + pnpm）**。

> 本机工具链状态：`git`、`node`、`pnpm`、`rustc`、`cargo` 均已就绪，P0–P3 核心功能均已落地。

```mermaid
flowchart TD
    subgraph UI["前端界面层 (React + TypeScript + Vite)"]
        A["桌面端 WebView (Tauri Window)"]
        B["局域网浏览器 / 未来 Web 访问"]
    end

    subgraph Mobile["手机端联动 (P3)"]
        C["Mihon Vienna 内置源 (MiennaSource) + 同步服务"]
    end

    subgraph Core["Rust 核心引擎 (Tauri Backend)"]
        D["Tauri IPC Commands (桌面原生操作/文件选择器/拖放)"]
        E["Axum Local / LAN HTTP Server (图片流 / 书库 REST API / 同步接口)"]
        F["Scanner & Watcher (多线程扫描 + notify 监听)"]
        G["Archive & Page Engine (ZIP/RAR/7Z/PDF/EPUB 内存直读 + 预解码缓存)"]
        H["Library Manager (事务化导入/打包 CBZ/移动/合并/重命名)"]
        I["Random & Metadata Engine (冷却池随机 + 文件名/ComicInfo 解析 + 译名导出导入)"]
        J[("SQLite + WAL (稳定 ID / 索引 / 进度 / 译名 / 标签 / 同步字段)")]
        K[("本地缓存 (WebP 缩略图 / 页尺寸缓存)")]
    end

    A --> D
    A --> E
    B --> E
    C --> E
    D --> F
    D --> H
    E --> G
    E --> I
    F --> J
    G --> K
    H --> J
    I --> J
```

### 架构关键优势
1. **图片流与 API 统一**：桌面端阅读器本身也直接从本地 `Axum` 环回端口拉取原图/解码流与缩略图，前后端走同一套 REST 接口，后续开启「局域网可访问」即可零成本支持平板浏览器与手机 Mihon 插件。
2. **原生性能无瓶颈**：Rust 侧做多线程目录扫描、文件头宽高探测、压缩包内存直读、PDF 渲染、WebP 缩略图与 SQLite WAL 读写；几百到几千本规模做到毫秒级筛选、冷启动秒出书架。
3. **跨页与缩放丝滑**：图片原始字节或解码结果在 Rust 缓存层预取，前端专注渲染、虚拟滚动书架与无延迟键鼠响应。

---

## 3. 智能两层书库模型（兼容 Mihon）

面向混合形态（多层作者目录 + 零散压缩包 + 松散图片文件夹，几百到几千本）：

### 3.1 目录树 → 书库映射规则
系统支持注册多个**根目录（Library Root）**，扫描器按以下确定性规则构建 `Work（作品/合集）→ Chapter（篇目）→ Page（页面）`：

| 磁盘形态 | 映射为 Work | 映射为 Chapter | 默认点击行为 |
| --- | --- | --- | --- |
| 单个压缩包 / PDF / EPUB（位于根目录或作者目录） | 孤立存在时自身为单篇 Work；同级若同属某作者/合集目录，则该目录为 Work | 该文件为一个 Chapter | 单篇 Work 可一键直入阅读器；多篇 Work 进详情页选篇目 |
| 末级纯图片文件夹（只含图片，无子作品） | 孤立存在时自身为单篇 Work；位于合集目录下则归属父目录 Work | 该文件夹为一个 Chapter | 同上 |
| 包含多个子压缩包或子图片文件夹的目录（如 `根目录 / 作者A / 作品1..N`） | 该目录为多篇 Work（自动提取目录名作为作者/合集名） | 每个子压缩包或子图片文件夹为一个 Chapter | 进入 Work 详情页，查看所有篇目、译名与进度 |
| 更深层级目录（超过两层） | 按「最近一个包含多个篇目的父目录」归组，同时完整记录相对路径 | 末级图夹或归档文件 | 另提供**目录树视图**，按物理路径无损浏览 |

- **视图切换**：书架顶栏支持在「作品卡片视图 / 单篇平铺视图 / 作者分组视图 / 物理目录视图」间随时切换，底层共用同一份 SQLite 索引。
- **即时呈现原则**：启动与切换筛选始终直接读 SQLite 缓存和本地缩略图，不阻塞扫描；文件系统监听（`notify`）和主动刷新在后台增量同步。

### 3.2 身份稳定性（防丢进度与译名）
- 每个 `Work` 和 `Chapter` 拥有不可变的自增 `id` 和全局唯一 `sync_uid`（UUID v7）。
- 同时计算轻量**内容指纹 `content_hash`**（归档取「文件大小 + 前后各 64KB + 内部条目列表哈希」；图夹取「前 5 张图文件名与大小哈希」）。
- 当用户在软件外（资源管理器）改名或移动文件，增量扫描发现「旧路径消失 + 新路径出现且 `content_hash` 一致」时，自动原位更新路径而不新建记录，完整保住进度、译名、标签和封面。

---

## 4. 完整本地库文件管理（事务化）

对标 Mihon Vienna 的本地库管理，针对 Windows 桌面优化：

1. **导入（拖放 / 选择文件或文件夹）**
   - 支持文件夹、`ZIP / CBZ / RAR / CBR / 7Z / CB7 / TAR / CBT / EPUB / PDF`。
   - 图片文件夹提供「保留为文件夹」与「无损打包为 CBZ（Store 模式不重编码图片）」两种策略。
   - **默认复制不删源**；仅当用户主动勾选且目标校验 + 数据库提交全部成功后，才将源文件移入系统回收站（不直接永久删除）。
2. **库内整理**
   - **移动篇目**：在两个 Work 之间移动一个或多个 Chapter，或把单篇合并进某作者合集。
   - **打包为 CBZ**：把已有图片文件夹原位无损打包为 `.cbz`，同一事务迁移数据库指向，原文件夹确认后进回收站。
   - **重命名**：修改磁盘文件/目录名（可选），同步更新 `original_title` 和路径；若只改显示名则走**中文译名壳**，不动磁盘。
   - **合并重复条目**：按 `content_hash` 或标题相似度发现重复项，人工确认保留哪份文件，合并阅读进度（取较新/已读优先）、标签、收藏与译名，被淘汰文件移入回收站。
3. **原子性与恢复**
   - 所有跨「文件系统 + SQLite」操作采用**两阶段可补偿日志（`op_journal`）**：先写目标 → 校验完整性 → 单事务更新 DB → 清理旧文件（移入回收站）；中途异常重启时可回滚或续做。

---

## 5. PC 端阅读器核心设计

### 5.1 三大阅读模式 + 智能横竖图跨页（Smart Spread）

1. **双页智能跨页模式（默认 PC 日漫模式）**
   - **轻量尺寸探测**：打开篇目时，优先读取每页图片文件头（JPEG/PNG/WebP/AVIF/GIF 只需读前几十字节，`imagesize` 毫秒级完成），拿到全篇 `[(page_index, width, height), ...]`，无需全量解码图片。
   - **自动跨页分组算法**：
     - 判定单页是否为**横图 / 跨页大图**：`width > height * 1.05`（阈值可微调）。
     - **横图**：强制独占一整屏（`Single(p)`），绝不与相邻竖图硬拼。
     - **竖图**：连续两张竖图配对为同一屏并排显示（`Pair(p1, p2)`），自动紧贴中缝居中对齐。
     - **封面偏移**：默认第 1 页（封面）单独显示，从第 2 页开始两两配对；支持单键切换偏移（如 `O` 键切换首图是否单独成页，修正扫图缺页导致的跨页错位）。
     - **翻页方向**：支持 RTL（日漫从右到左）与 LTR（从左到右）一键切换，按作品/全局记忆。
2. **单页适应模式**：适应高度 / 适应宽度 / 原尺寸，支持滚轮或快捷键平滑缩放拖拽。
3. **条漫长图模式**：无缝纵向拼接滚屏，虚拟化渲染，自动保持阅读位置，支持滚轮平滑速度和最大宽度限制（防 2K/4K 宽屏撑满太宽）。

### 5.2 压缩包直读与预加载管线
- **全格式零落盘直读**：
  - `ZIP / CBZ`：`zip` crate 按中央目录随机定位单页流，零解压等待。
  - `RAR / CBR`：集成 `unrar` 原生库直读内存（兼容 RAR5）。
  - `7Z / CB7`：针对固实（Solid）压缩包做后台顺序解压进内存 LRU 缓存（按上限控制，如 512MB–1GB），非固实按条目直读。
  - `PDF`：集成 `pdfium-render` 按需按屏幕 DPI 渲染页面为图像流，进入同一套双页/单页/缩放/裁白边管线。
  - `EPUB`：解析 Spine/OPF 提取插图页顺序。
- **双向预加载**：始终维持「当前页前后各 3–5 屏」的后台预解码队列；触发随机换本时预热目标篇目首页。

### 5.3 画质增强与键鼠交互
- **画质与视觉**：
  - 自动裁白边（支持检测纯白/纯黑边，可按作品或全局开关）。
  - 高质量缩放滤波（高分屏 Lanczos / 高质量采样，避免网点摩尔纹）。
  - 纯黑 / 深灰 / 自动取图边缘主色作为背景；可选亮度与暖色护眼色温滤镜。
- **缩略图导航条与单页工具**：
  - 鼠标移至底边或按快捷键唤出悬浮缩略图条，支持快跳并展示跨页配对。
  - 单页右键/快捷键：**设为作品封面**、**设为篇目封面**、**导出原图**、**复制图片到剪贴板**。
- **纯粹 PC 键鼠映射（全部可自定义）**：
  - `← / →`、`A / D`、`Space / Shift+Space`、鼠标滚轮：翻页（自动适配 RTL/LTR）。
  - `Ctrl + 滚轮` 或 `+ / - / 0`：缩放与重置。
  - `F` / 双击：全屏；`H`：隐藏/显示浮层；`O`：修正双页错位；`M`：切换双页/单页/条漫。
  - `R`：**随机换下一本**（遵循当前池与冷却）；`Shift + R` / `Backspace`：退回随机历史里的上一本。

---

## 6. 检索、元数据、译名壳与随机机制

### 6.1 自动元信息解析与用户组织
- **自动解析来源**（按优先级合并，人工编辑权重最高）：
  1. 人工编辑 / 标签覆盖
  2. 目录或压缩包内 `ComicInfo.xml` / `info.json`
  3. 标准本子文件名正则解析：`[汉化组] [社团 (画师)] 标题 (展会) [翻译状态]` → 自动提取 `circle`、`artist`、`translator`、`parody`、`language`。
- **用户组织能力**：
  - 5 星/半星评分、自由标签（支持标签分组与自动补全）、多分类书架（Category）、自定义虚拟合集（Collection，不移动磁盘文件）。
  - 阅读状态筛选（「全部 / 未读 / 在读 / 已读」）计数与实际可见列表严格同源计算。

### 6.2 译名显示壳（与 Mihon Vienna 100% 互通）
- 原始名 `original_title` 永不丢失，中文译名存于 `translated_title`，无译名自动回退原名。
- 完整复用 Mihon Vienna 的 **JSON 与 UTF-8 CSV 导出/导入协议**：
  - 支持单作品 / 全库导出，支持「仅导出含空译名的作品（附带该作者已有译名并标 `referenceOnly` 供 AI 统一风格）」。
  - 导入优先按**完整相对路径**匹配，其次在 `original_title` 一致时按稳定 ID / `content_hash` 匹配；空值绝不覆盖已有译名。

### 6.3 随机「看缘分」全链路
- **持久化冷却池**：最近 **1 小时**抽过的作品/篇目进入冷却（最多保留 10 条，可配置），冷却池满或候选耗尽时自动释放整池重投。
- **范围严格限定**：
  - 书架/搜索/标签/分类筛选页触发 → 严格在当前可见筛选池内随机。
  - 详情页触发 → 优先当前列表，空则回退全库，永不抽到当前本。
  - 独立「收藏清单」随机池 → 一键从收藏里抽。
- **两级等概率抽取**：先对候选 Work 等概率抽取，再在 Work 内对候选 Chapter 等概率抽取，避免大合集霸屏。
- **随机历史栈**：阅读器内连续按 `R` 换本自动入栈，随时可回溯到上一本和对应页码。

---

## 7. 数据库核心 Schema 草案（SQLite + WAL）

从第一天预埋同步字段（`sync_uid`、`content_hash`、`updated_at`、`deleted_at`），避免后期联手机端返工：

| 表名 | 关键字段 | 职责 |
| --- | --- | --- |
| `library_roots` | `id`, `path`, `name`, `watch_enabled`, `last_scan_at` | 多个本地根目录配置 |
| `works` | `id`, `sync_uid`, `root_id`, `rel_path`, `is_single_chapter`, `original_title`, `translated_title`, `artist`, `circle`, `rating`, `favorite`, `custom_cover_path`, `reading_mode`, `spread_offset`, `updated_at`, `deleted_at` | 作品 / 合集主表 |
| `chapters` | `id`, `sync_uid`, `work_id`, `rel_path`, `source_type` (`dir`/`zip`/`rar`/`7z`/`pdf`/`epub`), `content_hash`, `original_title`, `translated_title`, `page_count`, `read_page`, `is_read`, `last_read_at`, `file_size`, `file_mtime`, `updated_at`, `deleted_at` | 篇目与阅读进度主表 |
| `page_meta_cache` | `chapter_id`, `page_index`, `entry_name`, `width`, `height` | 页宽高缓存（支撑瞬间计算智能跨页） |
| `tags` / `work_tags` | `tag_id`, `namespace` (`artist`/`circle`/`parody`/`genre`/`custom`), `name`, `source` (`auto`/`manual`) | 命名空间标签体系 |
| `collections` / `collection_items` | `id`, `name`, `sort_order` | 多分类书架与自定义合集 |
| `bookmarks` | `id`, `chapter_id`, `page_index`, `note`, `created_at` | 页级书签 |
| `random_cooldown` | `work_id`, `chapter_id`, `picked_at` | 持久化随机冷却池 |
| `op_journal` | `id`, `op_type`, `payload_json`, `status`, `created_at` | 磁盘与数据库事务补偿日志 |

---

## 8. 局域网 API 与手机 Mihon Vienna 联动演进

- **P1/P2 阶段（本地接口打底）**：Axum 默认只监听 `127.0.0.1:<port>`，提供干净的版本化 REST API：
  - `GET /api/v1/works`（筛选、搜索、分页、排序）
  - `GET /api/v1/works/{id}/chapters`
  - `GET /api/v1/chapters/{id}/pages`（返回页序与宽高）
  - `GET /api/v1/chapters/{id}/pages/{index}`（原图/可选缩放 WebP 流）
  - `GET /api/v1/covers/{work_id}`
  - `POST /api/v1/chapters/{id}/progress`
  - `POST /api/v1/lan/pair/verify`（设备配对校验与登记）
  - `GET /api/v1/sync/changes` / `POST /api/v1/sync/merge`（基于 `sync_uid` / `content_hash` / `updated_at` 的增量拉取与双向合并接口，详见 `docs/lan-sync-protocol.md`）
- **P3 阶段（局域网 & Mihon Vienna 原生内置联动，已定型为方案 C）**：
  - **为什么不采用独立 Extension APK**：Mihon 的标准 `HttpSource` 外部插件只支持拉取作品/章节/图片，无法回写阅读进度，也无法同步中文译名壳（`translated_title`）等专属元数据；原生 Tracker 又必须编译进 App 本体。鉴于手机端本身是自维护的 **Mihon Vienna（`d:\DATA\mihon`）**，直接在其本体内置联动模块体验最完整。
  - **PC 端能力**：设置页提供「允许局域网访问」开关与 **Bearer Token / 二维码一键配对**（仅内网启用），并提供移动端适配的图片缩放流与增量同步接口。
  - **手机端（Mihon Vienna 内置）**：
    1. **内置 `MiennaSource`**（参考 `AndroidSourceManager` 注册内置 `LocalSource` 的方式）：免装外部插件 APK，扫码配对后即可在 Wi-Fi 下直接浏览电脑完整本子库、在线串流看图，或复用 Mihon 原生下载器缓存到手机离线阅读。
    2. **内置 Mienna 双向同步服务**：基于 `sync_uid` + `content_hash` + `updated_at`（软删除走 `deleted_at`），实现手机 ↔ 电脑间的**页级阅读进度、已读状态、收藏、中文译名壳（`translated_title`）与自定义元数据**的增量双向合并。
  - **对称演进规划**：已敲定「对称双端（PC/手机互为客户端与服务端）+ 全量状态同步 v2 + `.tachibk` 通用备份 + WebDAV/共享目录离线错峰中转 + 精选文件推拉」分阶段路线（A → B → C），详见 [symmetric-sync-architecture.md](symmetric-sync-architecture.md)。

---

## 9. 分阶段实施路线

### P0：建仓与基础骨架
- 初始化 Tauri v2 + Rust workspace + React/TS/Vite/Tailwind（pnpm）。
- 跑通 SQLite WAL 迁移框架、Axum 本地服务启动、深色主题基础窗口与日志体系。

### P1：核心阅读与发现 MVP
- 多根目录扫描、智能两层映射、后台 `notify` 监听、`content_hash` 身份追踪。
- `ZIP / CBZ / RAR / 7Z / PDF / EPUB / 文件夹` 内存直读 + 文件头宽高探测 + 缩略图异步缓存。
- PC 阅读器三大模式（重点打磨**横竖图智能跨页 + 偏移修正 + RTL/LTR + 预加载零白屏 + 缩略图条 + 裁白边/画质微调 + 全键鼠快捷键**）。
- 随机「看缘分」全链路（1 小时冷却池、筛选池限定、收藏池、快捷键 `R` 换本与历史栈回退）。

### P2：完整本地库管理 + 译名 + 组织能力
- 译名显示壳 + JSON/CSV 导出导入（严格对齐 Mihon Vienna 格式）。
- 文件名 / `ComicInfo.xml` / `info.json` 自动元数据解析。
- 评分、命名空间标签、多分类书架与自定义合集。
- 事务化本地库管理：拖放导入、图片文件夹打包 CBZ、跨作品移动篇目、重命名、重复项合并（带操作日志与回收站安全兜底）。

### P3：局域网访问与手机 Mihon Vienna 原生联动
- PC 端（已完成）：局域网安全配对（Bearer Token / 二维码扫码）、REST API、移动端适配 WebP 缩放图流、`/api/v1/sync/changes` 与 `/api/v1/sync/merge` 双向同步接口，以及 `integrations/mihon-lan-source/` 下的参考源码。
- 手机端（已在 `d:\DATA\mihon` 分支 `feat/mienna-pc-lan-sync` 完成内置接入）：内置 `MiennaLanSource`（免外部插件 APK）、`MiennaSyncClient` 与 `MiennaSyncService`、`mienna://pair` 扫码深链接配对、`SettingsMiennaScreen` 设置与同步页，以及阅读器实时进度回写与页级进度/收藏/中文译名壳双向增量合并。

---

## 10. 应用更新机制（端内检查与安装）

- **单源发布**：对接 GitHub Releases（自动跟随系统代理），使用语义化版本号（SemVer）比对当前构建版本与最新发布版本。
- **端内流式下载**：直接在 Rust 核心层将安装包流式写入 `<data_dir>/updates/`（临时 `.part` 落盘，支持实时进度查询、取消下载与可选 `.sha256` 完整性校验，校验通过后原子重命名），就绪后由桌面壳拉起安装程序并安全退出当前进程。
- **克制打扰策略**：支持启动静默检查、单次跳过（本次会话不再提醒）与永久忽略指定版本（持久化在 `app_settings`，后续更高版本发布时自动恢复提醒），阅读器全屏/阅读态下永不弹窗打扰。
