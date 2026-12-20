# Mienna Relay（免注册轻量云同步中继）

用于 **Mienna PC** 与 **Mihon Vienna** 跨公网/错峰同步阅读进度、译名、收藏、好本子、标记、分类、书签、笔记、阅读时长与自定义封面。

- **零账号、零数据库**：无需注册，客户端在本地把用户自定的「同步口令」通过 SHA-256 派生为房间号与认证令牌，服务器永不接触明文口令。
- **极轻资源占用**：单个静态 Rust 可执行文件（约 3~5 MB），常驻内存约 5 MB，仅存储各设备的压缩状态包与去重封面。
- **自带容量防爆**：默认单房间上限 200 MB、总容量上限 2 GB、最大房间数 500，均可由环境变量调整。

> 如果只在家庭 Wi-Fi 局域网内同步，**完全不需要部署此服务**，直接扫码配对即可。

---

## 方式一：Docker Compose（推荐）

```bash
git clone https://github.com/Kurashift/Mienna-pc.git
cd Mienna-pc/deploy/relay
docker compose up -d
```

服务默认监听 `127.0.0.1:8787`，数据保存在 `deploy/relay/data`。

---

## 方式二：Linux 一键安装脚本（systemd）

从 GitHub Releases 自动拉取二进制并注册为系统服务：

```bash
curl -fsSL https://raw.githubusercontent.com/Kurashift/Mienna-pc/main/deploy/relay/install-relay.sh | sudo bash
```

如需自定义端口（如 `5015`）或使用本地已上传的二进制：

```bash
sudo PORT=5015 BINARY_PATH=./mienna-relay bash install-relay.sh
```

---

## 方式三：配置 HTTPS 域名（Cloudflare Tunnel / Caddy / Nginx）

把你的 HTTPS 域名（例如 `https://mienna.example.com`）转发到 `http://127.0.0.1:8787` 即可：

- **Cloudflare Tunnel**：在 `config.yml` 的 `ingress` 下增加：
  ```yaml
  - hostname: mienna.example.com
    service: http://127.0.0.1:8787
  ```
- **Caddy**：
  ```caddy
  mienna.example.com {
      reverse_proxy 127.0.0.1:8787
  }
  ```

完成后，在 Mienna PC「手机联动 → 云同步」和 Mihon Vienna「电脑联动 → 云同步」中填入同一服务器地址和自定口令即可双向自动同步。

---

## 环境变量说明

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MIENNA_RELAY_BIND` | `0.0.0.0:8787` | 监听地址与端口 |
| `MIENNA_RELAY_DATA_DIR` | `./data` | 同步房间与封面持久化目录 |
| `MIENNA_RELAY_MAX_ROOM_MB` | `200` | 单个口令房间最大占用（MB） |
| `MIENNA_RELAY_MAX_TOTAL_MB` | `2048` | 服务器总占用上限（MB） |
| `MIENNA_RELAY_MAX_ROOMS` | `500` | 最大房间数 |
| `MIENNA_RELAY_MAX_BODY_MB` | `24` | 单次请求体上限（MB） |
