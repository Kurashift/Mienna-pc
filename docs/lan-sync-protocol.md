# Mienna 局域网访问与 Mihon 联动同步协议（P3）

> 本文档定义 Mienna 与手机端 Mihon / Mihon Vienna 或局域网浏览器之间的安全配对、移动端图流适配及增量双向同步接口。

## 1. 安全边界与鉴权

- **双监听隔离**：
  - 本机环回监听 `127.0.0.1:<ephemeral_port>` 仅供桌面端 WebView 使用，开放本地配置与磁盘事务管理接口。
  - 局域网监听 `0.0.0.0:<lan_port>`（默认 `14280`）**默认关闭**，仅用户在设置页开启后生效，且屏蔽本机根目录编辑、磁盘事务管理与局域网设置修改端点。
- **内网 IP 限制**：局域网监听强制校验来源 IP 属于 RFC1918 私网、环回、链路本地或 `100.64.0.0/10` 组网网段，非内网请求返回 `403 Forbidden`。
- **Bearer Token 鉴权**：
  - 除 `GET /api/v1/health`（脱敏输出，不返回本地数据库路径）外，全部接口均需提供配对密钥（常量时间比对）：
    - 请求头：`Authorization: Bearer <token>`
    - 图片流/浏览器直连亦支持查询参数：`?token=<token>`
  - 支持在设置页随时一键轮换密钥，旧设备即刻失效。

## 2. 扫码配对格式

二维码内容为标准 URI：

```text
mienna://pair?host=192.168.x.x&port=14280&token=<48-char-hex>&name=<url-encoded-name>
```

配对校验端点：

- `POST /api/v1/lan/pair/verify`（需带 Bearer Token）
  ```json
  { "client_id": "android-device-uuid", "device_name": "Pixel 9" }
  ```
  返回 `{ "paired": true, "service": "mienna", "version": "0.1.2", "device_name": "..." }` 并登记至 `sync_clients`。

## 3. 移动端直连浏览与自适应图流缩放

| 接口 | 说明 |
| --- | --- |
| `GET /api/v1/works?q=&status=&favorite_only=&sort=&limit=&offset=` | 作品列表（含中文译名壳 `display_title`） |
| `GET /api/v1/works/{id}` | 作品详情、命名空间标签与篇目列表 |
| `GET /api/v1/works/{id}/chapters` | 作品全部篇目（自然排序） |
| `GET /api/v1/covers/{work_id}` | 作品封面 WebP 缩略图 |
| `GET /api/v1/chapters/{id}/pages` | 页序与像素宽高（含 `is_landscape`） |
| `GET /api/v1/chapters/{id}/pages/{index}` | 原图流；移动端可附带 `?max_width=1280&format=webp`（或 `jpeg`）启用服务端 Lanczos3 缩放与磁盘缓存，不放大原图 |
| `GET /api/v1/chapters/{id}/download` | 原始篇目文件直传（CBZ/ZIP/RAR/7Z/PDF/EPUB 原样传输，松散图片目录按自然页序无压缩打包为 `.cbz`），响应头附带 `Content-Length`、`Content-Disposition`、`X-Mienna-Rel-Path` 与 `X-Mienna-Source-Type` |
| `POST /api/v1/chapters/{id}/progress` | 实时回写阅读进度 `{ "read_page": 12, "is_read": false }` |

## 4. 增量双向同步协议（手机 ↔ 电脑）

基于 `sync_uid`（UUID v7）、`content_hash` 与 `updated_at`（Unix 毫秒时间戳）：

- **拉取增量**：`GET /api/v1/sync/changes?since=<unix_ms>`
  - 返回 `server_time` 与自 `since` 后变更的全部 `works` / `chapters`（含软删 `deleted_at`）。
- **单往返双向合并**：`POST /api/v1/sync/merge`
  ```json
  {
    "client_id": "android-mihon-uuid",
    "device_name": "Pixel 9",
    "since": 1734160000000,
    "works": [
      {
        "sync_uid": "...",
        "rel_path": "Author/Book.cbz",
        "translated_title": "译名",
        "favorite": true,
        "rating": 4.5,
        "updated_at": 1734161000000
      }
    ],
    "chapters": [
      {
        "sync_uid": "...",
        "content_hash": "...",
        "rel_path": "Author/Book.cbz",
        "translated_title": null,
        "read_page": 18,
        "is_read": false,
        "last_read_at": 1734161000000,
        "updated_at": 1734161000000
      }
    ]
  }
  ```
- **冲突消解规则**：
  1. 身份认领优先级：`sync_uid` → `content_hash`（篇目）→ `rel_path`；
  2. 阅读进度：以 `last_read_at` 较新者为准；同时间戳取较大 `read_page`，`is_read = true` 优先防进度倒退；
  3. 中文译名壳：**非空优先 + LWW**，空值绝不覆盖已有译名；
  4. 收藏与评分：按 `updated_at` 较新者胜出（LWW）；
  5. 同次响应返回自 `since` 以来服务端最新 `server_works` / `server_chapters` 与新水位 `server_time`，手机端直接落库并更新本地同步水位。
