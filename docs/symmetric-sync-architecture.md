# Mienna PC ↔ Mihon Vienna 对称双端与离线错峰同步架构设计

> 本文档为 Mienna PC 与 Mihon Vienna 双向对称联动与全量数据互通的正式设计基线，按 **阶段 A → 阶段 B → 阶段 C** 顺序推进落地。

---

## 1. 核心架构决策总览

| 决策维度 | 已确认方案 |
| --- | --- |
| **顶层拓扑** | **对称双端（Peer-to-Peer 双模）**：手机与电脑互为服务端与客户端。任意一端都可开启局域网共享给对面直接串流看，也可在两边都有本地库时执行双向状态合并，不写死主从角色。 |
| **离线错峰机制** | **同步包与传输层彻底解耦**：默认在两台设备再次连到同一 Wi-Fi（或 Tailscale 等 `100.64.0.0/10` 组网）时自动/一键补同步；同时支持将同一份轻量同步包写入 **WebDAV / 共享同步目录**，实现两台设备不必同时在线的真正异步错峰同步。 |
| **备份文件互通** | **原生兼容 Mihon `.tachibk`（gzip + Protobuf）**：Mienna PC 直接支持导入与导出 Mihon Vienna `.tachibk` 备份文件，实现冷备份、跨端搬家与本地特化数据复用。 |
| **文件本体边界** | **按需串流 + 手动精选推拉**：App 内提供双向局域网串流，以及对选中单本/合集的手动推送/拉取离线；几百 GB 整库持续镜像交给外部工具（如 Syncthing），文件层级与归属由外部保持一致。 |
| **身份匹配与纠错** | **确定性认领 + 清晰差异报告**：按 `sync_uid` → `content_hash` → 精确相对路径 `rel_path` 匹配，不做过度模糊猜测；匹配失败时直接输出清晰的「未匹配路径清单」（列出缺失/路径偏差的具体位置），方便用户核对目录层级。 |

---

## 2. 全量同步数据模型（Sync Protocol v2）

在现有 v1（页级进度、已读态、中文译名壳、作品收藏）基础上，升级为对称的 **Sync Envelope v2**，纳入全部个人状态数据：

1. **作品与篇目基础状态**：
   - `works`: `sync_uid`、`rel_path`、`translated_title`、`favorite`、`rating`、`notes`、`hidden_at`、`reading_mode`、`spread_offset`、`updated_at`、`deleted_at`
   - `chapters`: `sync_uid`、`work_sync_uid`、`rel_path`、`content_hash`、`translated_title`、`read_page`（统一 0-based）、`is_read`、`bookmark`、`last_read_at`、`marked_read_at`、`last_opened_at`、`updated_at`、`deleted_at`
2. **好本子与标记 / 个人清单（带墓碑 LWW）**：
   - 对应 Mihon `good_doujins` / `BackupMarks` / `PersonalListStore` 与 Mienna PC `good_doujins` / `chapter_flags`；
   - 每条记录携带 `(chapter_key, list_type / list_name, marked_at, deleted_at, updated_at)`，离线在一端取消标记后写入墓碑 `deleted_at`，同步后另一端准确移除，绝不“死灰复燃”。
3. **阅读历史与累计阅读时长（分设备累加 CRDT）**：
   - 对齐 Mihon `BackupReadingLedger`（`record_key`、`work_key`、`read_at`、`read_duration`、`completed`、`hidden`、`location_aliases`）；
   - 每个设备维护自己的 `device_duration_ms[client_id]`，合并时对每个 `client_id` 取 `max`，总阅读时长为所有设备桶之和——两端离线各自看 20 分钟，合并后准确累计为 40 分钟，永不覆盖丢失。
4. **书架分类与自定义合集**：
   - Mihon `categories` / `mangas_categories` ↔ Mienna PC `collections` / `collection_items`，按稳定 `sync_uid`（或同名分类自动认领）同步名称、排序与作品归属（支持移除墓碑）。
5. **自定义封面图片（内容寻址去重）**：
   - 作品与篇目自定义封面按 SHA-256 哈希标识（`cover_hash`），元数据增量只传哈希与更新时间，仅当对端缺少该哈希时才按需传输 WebP 二进制字节（支持在 `.tachibk` 的 `BackupChapter.customCover` 与局域网/WebDAV 同步包间无损转换）。

### 冲突消解与未匹配报告规则

- **身份认领顺序**：`sync_uid` → `content_hash`（篇目）→ 精确规范化 `rel_path`（统一 `/`、去首尾 `/`）。
- **字段语义合并**：
  - 页码与已读：默认已读优先防倒退；若一端有更新的显式“标记未读”时间戳，则按显式操作生效；
  - 译名：非空优先 + LWW，空值永不覆盖已有译名；
  - 标记 / 好本子 / 分类归属 / 书签 / 隐藏：按带 `deleted_at` 墓碑的 LWW 合并；
  - 阅读时长：按 `client_id` 维度取最大值求和。
- **未匹配差异报告**：每次同步或导入 `.tachibk` 后，产出结构化报告，列出每一条未能匹配本地文件的条目（含 `rel_path` / 原标题 / 数据类型），供用户在设置页查看或复制排查目录差异。

---

## 3. 传输层解耦架构（局域网直连 + 离线错峰中转）

```mermaid
flowchart LR
    subgraph PC["Mienna PC (Rust Core)"]
        PC_DB[("SQLite + 变更日志")]
        PC_ENG["Sync v2 合并引擎 + .tachibk 编解码"]
        PC_SRV["Axum 局域网服务 (可选)"]
        PC_CLI["局域网远程浏览/同步客户端"]
    end

    subgraph Relay["可选离线错峰中转 (设备不必同时在线)"]
        WD["WebDAV / 共享同步目录 (sync-envelope + device-deltas + covers/)"]
        TBK[".tachibk 通用备份文件"]
    end

    subgraph Phone["Mihon Vienna (Android)"]
        PH_DB[("SQLite + 变更日志")]
        PH_ENG["Sync v2 合并引擎 + .tachibk 编解码"]
        PH_SRV["内置轻量局域网服务 (可选)"]
        PH_CLI["MiennaLanSource + 同步客户端"]
    end

    PC_DB <--> PC_ENG
    PH_DB <--> PH_ENG
    PC_ENG <--> PC_SRV
    PH_ENG <--> PH_CLI
    PC_SRV <-->|"Wi-Fi / Tailscale 直连"| PH_CLI
    PH_ENG <--> PH_SRV
    PC_ENG <--> PC_CLI
    PH_SRV <-->|"Wi-Fi / Tailscale 直连"| PC_CLI
    PC_ENG <-->|"异步推送/拉取增量包"| WD
    PH_ENG <-->|"异步推送/拉取增量包"| WD
    PC_ENG <-->|"冷备份导入/导出"| TBK
    PH_ENG <-->|"冷备份导入/导出"| TBK
```

- **中转目录防冲突布局**（WebDAV 或共享文件夹）：
  - `devices/<client_id>/delta-<timestamp>.json.gz`（每个设备只写自己的目录，彻底避免双端并发写同一个文件导致冲突覆盖）
  - `covers/<sha256>.webp`（内容寻址，写一次永久复用）
  - 任意一端上线时，扫描 `devices/` 下其他设备的增量文件按时间合并进本地 SQLite，并写入自己的最新增量快照。

---

## 4. 分阶段实施路线（A → B → C）

### 阶段 A：全量状态同步 v2 + `.tachibk` 通用互通 + 离线错峰中转
1. **Mienna PC 支持 `.tachibk` 导入与导出**
   - 用 Rust（`prost` + `flate2`）解析与生成 Mihon Vienna `.tachibk`（对应 `Backup` / `BackupManga` / `BackupChapter` / `BackupCategory` / `BackupHistory` / `BackupMarks` / `BackupReadingLedger`）；
   - 导入本地作品数据时按精确路径对齐本地库，写入进度、已读、中文译名、好本子、标记、分类、书签、自定义封面、阅读历史与累计时长，并弹出清晰的路径未匹配清单；
   - 支持把 Mienna PC 本地库数据导出为标准 `.tachibk`，可直接喂给手机 Mihon Vienna 恢复。
2. **双端数据库补齐同步元数据与墓碑**
   - 补齐 `notes`、`bookmark`、`good_doujins` / `chapter_flags` 墓碑、分设备阅读时长表与 `cover_hash`；
   - 升级 `/api/v1/sync/merge` 到 **v2**，双端（Mienna PC + Mihon Vienna）支持全量个人数据增量合并与未匹配路径报告。
3. **离线错峰传输层（WebDAV + 共享同步目录）**
   - 复用同一套 v2 增量包结构，在 PC 与手机设置页新增「异步同步中转（WebDAV / 本地共享目录）」配置，实现设备完全不同时在线也能错峰合并。

### 阶段 B：手机端对称服务化（手机主库 → 电脑直接串流阅读）
1. **Mihon Vienna 内置轻量局域网 HTTP 服务**
   - 新增「局域网共享」开关（带 Android 前台保活通知、Bearer Token 鉴权、二维码 `mienna-phone://pair?...` 与自动内网 IP 探测）；
   - 暴露与 Mienna PC 对称的只读浏览 + 实时写回端点（`/api/v1/works`、`chapters`、`pages`、`covers`、`progress`、`good-doujin`、`flag`、`sync/merge`）。
2. **Mienna PC 增加「连接手机主库」模式**
   - 支持扫码/填地址配对手机，在书架顶栏切换「本机库 / 手机 Mihon 库」；
   - 电脑端直接享受横竖图智能跨页、键鼠快捷键、裁白边与画质缩放，阅读进度、好本子、标记、译名实时写回手机 SQLite。

### 阶段 C：双向精选文件推拉
1. **按需单本/合集传输**
   - 电脑端和手机端新增受控文件接收与校验接口（复用 `op_journal` 与原子落盘校验，默认按原 `rel_path` 写入对应目录）；
   - 浏览对端书库时可一键「推送到对端本地库」或「拉取到本机离线保存」，传完自动同步该本的全部进度、译名与标记。
