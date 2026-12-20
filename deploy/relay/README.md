# Mienna Relay（免注册、免域名轻量云同步中继）

用于 **Mienna PC** 与 **Mihon Vienna** 跨公网/错峰同步阅读进度、译名、收藏、好本子、标记、分类、书签、笔记、阅读时长与自定义封面。

- **零域名、零 Cloudflare、零 Nginx**：首次启动自动生成自签 TLS 证书并输出一行带 `#pin=<证书指纹>` 的地址；双端直接做证书指纹固定校验，全程加密防中间人。
- **零账号、零数据库**：无需注册，客户端在本地对自定同步口令做 SHA-256 派生房间与令牌，服务器永不接触明文口令。
- **极轻资源占用**：单个静态编译 Rust 二进制（约 3~5 MB），常驻内存约 5 MB，自带房间与总容量防爆限额。

> 如果只在家庭 Wi-Fi 局域网内同步，**完全不需要部署此服务**，直接扫码配对即可。

---

## 最简方式：裸 IP 一键脚本（30 秒搞定）

在任意 Linux VPS 上执行这一行（如需改端口，把 `8787` 换成你想用的端口即可）：

```bash
curl -fsSL https://raw.githubusercontent.com/Kurashift/Mienna-pc/main/deploy/relay/install-relay.sh | sudo PORT=8787 bash
```

跑完后终端会直接吐出一行带证书指纹的地址：

```text
https://<你的服务器IP>:8787#pin=<64位SHA-256指纹>
```

1. 确保 VPS 防火墙 / 安全组放行该 TCP 端口（如 `ufw allow 8787/tcp`）。
2. 把这整行地址粘进 Mienna PC「手机联动 → 云同步」，自定一个同步口令，点「立即同步」。
3. 电脑端点「扫码传给手机」，手机端 Mihon Vienna 扫一下或粘贴同步码即可。

以后随时想重新查看指纹：

```bash
cat /opt/mienna-relay/data/tls/pin.txt
```

---

## 方式二：Docker Compose

```bash
git clone https://github.com/Kurashift/Mienna-pc.git
cd Mienna-pc/deploy/relay
docker compose up -d
docker compose logs --tail=20
```

日志里会直接打印 `https://<你的服务器IP>:8787#pin=<指纹>`。

---

## 可选：已有域名反代（Cloudflare Tunnel / Caddy / Nginx）

如果你已经有域名和反代，关掉内置 TLS、仅监听本机回环即可：

```bash
curl -fsSL https://raw.githubusercontent.com/Kurashift/Mienna-pc/main/deploy/relay/install-relay.sh | sudo PORT=5015 TLS=off BIND_HOST=127.0.0.1 bash
```

然后把你的 HTTPS 域名反代到 `http://127.0.0.1:5015`，客户端直接填 `https://你的域名`（不带 `#pin=`）。

---

## 环境变量说明

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MIENNA_RELAY_BIND` | `0.0.0.0:8787` | 监听地址与端口 |
| `MIENNA_RELAY_DATA_DIR` | `./data` | 同步房间、封面与自签证书目录 |
| `MIENNA_RELAY_TLS` | `on` | `on` 启用裸 IP 自签 HTTPS；`off` 为纯 HTTP（反代用） |
| `MIENNA_RELAY_PUBLIC_HOST` | 空 | 可选，写入证书 SAN 与启动日志展示的公网 IP/域名 |
| `MIENNA_RELAY_MAX_ROOM_MB` | `200` | 单个口令房间最大占用（MB） |
| `MIENNA_RELAY_MAX_TOTAL_MB` | `2048` | 服务器总占用上限（MB） |
| `MIENNA_RELAY_MAX_ROOMS` | `500` | 最大房间数 |
| `MIENNA_RELAY_MAX_BODY_MB` | `24` | 单次请求体上限（MB） |
