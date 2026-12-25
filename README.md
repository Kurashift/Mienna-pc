# Mienna

[![Latest Release](https://img.shields.io/github/v/release/Kurashift/Mienna-pc?label=Release)](https://github.com/Kurashift/Mienna-pc/releases/latest)
[![GitHub Stars](https://img.shields.io/github/stars/Kurashift/Mienna-pc?style=flat)](https://github.com/Kurashift/Mienna-pc/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/Kurashift/Mienna-pc)](https://github.com/Kurashift/Mienna-pc/issues)

面向 Windows 电脑的本地漫画 / 本子阅读器，安卓手机端 [Mihon Vienna](https://github.com/Kurashift/mihon-vienna) 的桌面姊妹项目。不背负线上图源包袱，只专注纯粹的本地阅读体验、完整本地库管理，并预留局域网接口以便后续与手机端 Mihon 联动。

## 核心特点

- **智能两层书库模型**：兼容多层作者目录、零散压缩包（`CBZ / ZIP / CBR / RAR / 7Z / PDF / EPUB`）与松散图片文件夹，单篇直开、合集进详情，支持作品 / 单篇 / 作者 / 物理目录视图切换。
- **PC 横屏阅读器**：横竖图智能跨页（竖图自动双页并排、横图独占整屏、封面偏移与 `±1` 错位修正、RTL/LTR）、单页与条漫无缝滚屏、内存直读零落盘预加载、自动裁白边与画质微调、缩略图条与全键鼠快捷键。
- **随机「看缘分」**：1 小时持久化冷却池、严格限定当前筛选池与收藏池、两级等概率抽取、阅读器内一键换本与历史栈回退。
- **译名壳与元信息**：保留原始文件名权威，中文译名独立存储，JSON / CSV 格式与 [Mihon Vienna](https://github.com/Kurashift/mihon-vienna) 互通；自动解析文件名与 `ComicInfo.xml` / `info.json`，支持评分、命名空间标签、分类与合集。
- **事务化本地库管理**：支持拖放导入、图片文件夹无损打包 CBZ、跨作品移动篇目、重命名与重复项合并；所有文件变更走事务补偿日志并优先移入系统回收站。
- **多端同步**：内置局域网直连、云中继（`mienna-relay`）、WebDAV 与共享目录 4 种方式，与手机端 [Mihon Vienna](https://github.com/Kurashift/mihon-vienna) 双向同步进度、译名、封面、个人清单与阅读历史。

## 多端同步怎么选

只同步阅读数据（不含漫画原文件），按自己的网络条件选一种即可：

| 使用场景 | 推荐方式 | 入口与说明 |
|---|---|---|
| 同一 Wi-Fi 下在家用、不想折腾 | **局域网直连** | 设置 → 多端同步 → 局域网，手机扫码直连 |
| 想异地同步、但没有服务器 | **WebDAV / 共享目录** | 设置 → 多端同步 → 云同步 → 右上角高级，接入坚果云 / NAS / Syncthing 目录 |
| 有 VPS 和域名（或免费 Cloudflare Tunnel） | **云同步（HTTPS 443 域名）** | 自建 `mienna-relay` 并套标准 443 域名证书，国内直连与开代理都稳定 |
| 只有裸 IP（内网 / Tailscale / 直连稳定机器） | **云同步（`https://IP:端口#pin=`）** | 适合直连可控的环境；海外 VPS 裸 IP 非标准端口直连容易被运营商丢包，优先套域名走 443 |

## 技术栈

- **桌面壳与核心引擎**：Tauri v2 + Rust（SQLite WAL、Axum 本地/局域网 API、多线程扫描与 `notify` 监听）
- **前端界面**：React + TypeScript + Vite + Tailwind CSS（pnpm）

## 文档

- 架构与分阶段实施蓝图：[docs/architecture.md](docs/architecture.md)
- 局域网访问与 Mihon 双向同步协议：[docs/lan-sync-protocol.md](docs/lan-sync-protocol.md)
- 配套手机端 Mihon 局域网联动源：[integrations/mihon-lan-source/README.md](integrations/mihon-lan-source/README.md)
- 仓库协作与工程约定：[AGENTS.md](AGENTS.md)

## 反馈与支持

如果 Mienna 帮到了你，点个 **Star** 就是最大的更新动力。  
遇到问题或者有顺手的交互想法，欢迎直接来 [Issues](https://github.com/Kurashift/Mienna-pc/issues) 反馈。
