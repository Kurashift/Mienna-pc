# Mienna 局域网访问与 Mihon Vienna 多端同步协议

> 本文档定义桌面端 **Mienna** 与安卓姊妹端 **Mihon Vienna** 之间的安全配对、移动端图流适配、单点进度回写护栏及双端同步（局域网 / 云中转 / WebDAV / 共享目录）的权威冲突消解规则。

## 1. 安全边界与鉴权

- **双监听隔离**：
  - 本机环回监听 `127.0.0.1:<ephemeral_port>` 仅供桌面端 WebView 使用，开放本地配置与磁盘事务管理接口。
  - 局域网监听 `0.0.0.0:<lan_port>`（默认 `14280`）**默认关闭**，仅用户在设置页开启后生效，且屏蔽本机根目录编辑、磁盘事务管理与局域网设置修改端点。
- **内网 IP 限制**：局域网监听强制校验来源 IP 属于 RFC1918 私网、环回、链路本地或 `100.64.0.0/10` 组网网段，非内网请求返回 `403 Forbidden`。
- **Bearer Token 鉴权**：
  - 除 `GET /api/v1/health`（脱敏输出，不返回本地数据库路径）外，全部接口均需提供配对密钥（常量时间比对）：
    - 请求头：`Authorization: Bearer <token>`（移动端图流与 `ChapterCache` 缓存键应走请求头，禁止把易变 Token 拼进缓存 URL）
    - 浏览器直连/封面兼容支持查询参数：`?token=<token>`
  - 支持在设置页随时一键轮换密钥，旧设备即刻失效。

## 2. 扫码配对格式

```text
mienna://pair?host=192.168.x.x&port=14280&token=<48-char-hex>&name=<url-encoded-name>
```

配对校验端点：`POST /api/v1/lan/pair/verify`（带 Bearer Token），请求 `{ "client_id": "...", "device_name": "..." }`，登记至 `sync_clients`。

## 3. 移动端直连浏览、自适应图流与单点进度护栏

| 接口 | 说明 |
| --- | --- |
| `GET /api/v1/works?q=&status=&mark_mode=&personal_list_id=&sort=&sort_dir=&limit=&offset=` | 作品列表（自然排序、`counts` 与列表同源） |
| `GET /api/v1/works/{id}` | 作品详情、命名空间标签、三层子目录及有序篇目列表（`first_chapter_id`/`resume_chapter_id` 与有序篇目首篇一致） |
| `GET /api/v1/works/{id}/chapters` | 作品全部篇目（尊重作品排序模式与译名规则） |
| `GET /api/v1/personal-lists` | 个人清单摘要（同时提供 `item_count` 原始条目数与 `work_count` 去重作品数） |
| `GET /api/v1/chapters/{id}` | 单篇最新进度快照（供跨端同步后阅读器轻量校验与 Whispersync 提示） |
| `GET /api/v1/chapters/{id}/pages` | 页序与像素宽高（含 `is_landscape` 与 `chapter.file_mtime` 缓存版本） |
| `GET /api/v1/chapters/{id}/pages/{index}` | 原图流；移动端应带 `?max_width=1280&format=webp&v=<file_mtime>` 避免删页后命中陈旧磁盘缓存 |
| `GET /api/v1/chapters/{id}/download` | 原始篇目文件直传（松散图片目录按自然页序无压缩打包为 `.cbz`） |
| `POST /api/v1/chapters/{id}/progress` | 实时回写阅读进度，支持乐观 CAS 与纯时长落盘（见下节） |

### 3.1 `POST /api/v1/chapters/{id}/progress` 契约（双端对称）

- **页码口径**：API 传输使用 **0-based** `read_page`；手机端数据库 `chapters.last_page_read` 为 **1-based**（`0` 表示未读，翻至第 1 页后与 `0-based` 互为 `+1 / -1` 逆映射；双端在读筛选阈值等价：PC `read_page >= 2` ↔ 手机 `last_page_read > 2`，均为第 3 页起）。
- **乐观 CAS 防误覆盖护栏**：
  - 阅读器普通翻页/自然完结写入可携带 `expected_read_page` 与 `expected_is_read`（显式手动标已读/未读 `is_read != null` 不拦截）。
  - 若数据库当前进度/已读态与期望基线不一致，服务端返回最新篇目并置 `stale_rejected: true`，**拒绝覆写页码**，仅安全保留本次 `session_duration_ms` 阅读时长。
  - 前端弹出「另一端读到 X/N · 前往」轻提示时**绝不提前改写本地基线**；仅当用户显式点击「前往」或「关闭/保持当前页」时才对齐基线，防止未确认前继续翻页静默覆盖对端进度。
- **`duration_only: true`（0 翻页停留退出）**：
  - 仅累加 `session_duration_ms` 到本机时长桶与账本 `read_duration`，**绝不修改 `read_page` / `is_read` / `read_at`，绝不复活已隐藏历史**。
- **手动标已读/未读防伪造**：
  - `is_read: true` 且 `completed != true` 代表纯手动标已读，**绝不写入或刷新 `last_read_at` / `last_opened_at`**，首次完结锁定 `marked_read_at` 不覆盖。
  - `is_read: false` 显式撤回未读时递增永久账本 `state_version`，清空 `marked_read_at`。

## 4. 多端增量双向同步协议（手机 ↔ 电脑 / 云 / WebDAV / 共享目录）

### 4.1 同步覆盖实体
`POST /api/v1/sync/merge` 单往返双向合并（云中转 / WebDAV / 共享目录复用同构快照包）：
- `works`（含字段级时间戳 `title_updated_at` / `favorite_updated_at` / `notes_updated_at` / `reader_prefs_updated_at` / `chapter_prefs_updated_at` / `custom_cover_updated_at`）
- `folders`（三层子目录译名、自定义封面与 `custom_order`）
- `chapters`（阅读进度、已读态、书签、译名、自定义封面、`custom_order`、历史隐藏墓碑 `history_hidden_at` & `history_visibility_updated_at`）
- `reading_ledger`（永久阅读账本，承载跨端权威已读/显式未读状态与线上源历史）
- `durations`（`reading_duration_buckets`，按 `client_id` 隔离的阅读时长桶）
- `personal_lists` & `personal_list_items`（个人清单、条目与删除墓碑）
- `marks`（珍藏/好本子）、`collections`、`random_cooldowns`

### 4.2 权威冲突消解规则
1. **身份认领优先级**：`sync_uid` → `content_hash`（篇目）→ 规范化 `rel_path`（Windows 路径兼容大小写无关核对）。
2. **永久阅读账本 `reading_ledger` 仲裁（H1/H2 铁律）**：
   - 合并优先按 `record_key`，缺失时按 `(source_id, LOWER(chapter_url), LOWER(manga_url))` 复用已有 `record_key`，本地投影必须核对所属作品 `rel_path` 一致，防止跨作品串台。
   - 双端严格统一使用 **`(state_version, state_actor)` 字典序** 裁决 `completed` 归属（`incoming.state_version > local.state_version || (incoming.state_version == local.state_version && incoming.state_actor > local.state_actor)`），禁止任何一端在平局时偏向已读。
   - **显式未读权威投影**：当胜出结果为 `state_version > 0 && completed == 0` 时，必须阻止旧 `is_read = true` 将章节复活；仅在本地仍为已读或刚收到更高版本显式未读（且同批无未读在读进度）时清零 `read_page`，绝不抹掉未读态下新翻的在读页码。
   - 手机端合并多条同章节不同前缀的 `record_key`（`matches.size > 1`）仅做别名收敛，不视为状态翻转，不误清在读页码。
3. **阅读进度与仅打开区分**：
   - 未读且未翻页（PC `read_page == 0` / 手机 `lastPageRead <= 1`）只上报 `last_opened_at`，不冒充 `last_read_at`；真实翻页进度按 `last_read_at` 较新者胜出，非显式未读下禁止 0 页覆写中途进度。
   - 严禁把文件 `last_modified_at` 或 `chapters.updated_at` 混入 `last_read_at` / `.tachibk` 历史时间。
4. **历史隐藏墓碑（H4 铁律）**：
   - 以 `history_visibility_updated_at` 与真实阅读活动时间裁决隐藏/显示；本地已隐藏历史绝不被普通的 `last_opened_at` / `duration_only` / `marked_read_at` 复活。
5. **跨设备阅读时长去重（H3 铁律）**：
   - 所有 `mihon-*` 桶视为手机端累计快照取 `MAX`；非 `mihon-*`（PC 独立会话桶）求和；再与 `reading_ledger(source_id=0)` 取 `MAX`。
   - 账本合并绝不冒用 `req.client_id` 反写 `reading_duration_buckets`；总览与统一历史自动排除已软删本地章节残留的 `source_id = 0` 账本。
6. **中文译名壳与封面**：译名非空优先 + LWW；自定义封面与显式还原默认封面通过 `custom_cover_updated_at` 与 `cover_source_page_index` 按 LWW 双向同步。
