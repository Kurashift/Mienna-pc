# Mienna PC 手机端 Mihon / Mihon Vienna 局域网联动扩展

本目录提供与 Mienna PC 仓库解耦、可直接复制到 Android 端 Mihon / Mihon Vienna 扩展工程中编译的 Kotlin 源码：

- `MiennaLanSource.kt`：实现 Mihon `HttpSource` + `ConfigurableSource`，支持：
  - 直接粘贴 `mienna://pair?...` 配对链接或手动填写电脑地址与 Bearer Token；
  - 在手机 Wi-Fi 下直接浏览电脑完整本地本子库（带中文译名壳、收藏、搜索、标签与自然排序篇目）；
  - 按手机屏幕分辨率请求服务端自适应缩放 WebP 图流（`?max_width=1280&format=webp`）省流量秒开；
  - 手机翻页/读完时调用 `pushChapterProgress()` 实时回写电脑端 SQLite 阅读进度。
- `MiennaSyncClient.kt`：基于 `sync_uid` + `content_hash` + `updated_at` 的增量双向同步客户端（进度、已读、收藏、评分与中文译名壳合并）。

## 接入方式

1. 在 Mienna PC「设置 → 局域网访问与手机 Mihon 联动」中开启局域网开关，扫码或复制 `mienna://pair?...` 链接；
2. 将本目录 `src/` 下的两个 `.kt` 文件放入你的 Mihon Extension 模块或 Mihon Vienna 内置局域网源模块（需要 `tachiyomi:extensions-lib`、`okhttp3`、`kotlinx-serialization-json` 依赖）；
3. 在手机端 Mihon 扩展设置中粘贴配对链接（或填写地址与 Bearer Token），刷新即可直连电脑书库。

完整协议细节请参阅 [docs/lan-sync-protocol.md](../../docs/lan-sync-protocol.md)。
