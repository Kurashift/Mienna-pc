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
- **局域网联动演进**：内置 Axum 本地 HTTP 服务，数据库从第一天预埋同步字段，后续可平滑接入手机 Mihon 局域网插件与双向进度/译名同步。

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
遇到问题或者有顺手的交互想法，欢迎直接来 [Issues](https://github.com/Kurashift/Mienna-pc/issues) 说话——不用拘泥格式，能看懂就行。
