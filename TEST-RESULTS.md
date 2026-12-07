# 测试结果（2026-12-07，本地 VM，Node v24.22.1）

环境：`npm install` 成功（仅 `ws` 一个依赖）。测试用 UUID `11111111-2222-3333-4444-555555555555`，服务端口 18080，本地 TCP 回显靶子 18081。

## 正式测试（npm test，真服务 + 真客户端）

| 项 | 结果 | 实测数据 |
|---|---|---|
| A TCP 隧道回显 | ✅ PASS | 收到 18 字节（2 字节 VLESS 响应头 `[0,0]` + 16 字节回显原文），逐字节一致 |
| B 错误 UUID 拒绝 | ✅ PASS | 收到 0 字节，连接被断，无任何数据漏出 |
| C 订阅内容 | ✅ PASS | HTTP 200，base64 解码得 7 条 `vless://`（KR-Native + KR-CF-01…06），含测试 UUID |
| D Early Data | ✅ PASS | 首包只走 `sec-websocket-protocol` 头（不发任何 WS 消息），收到 17 字节（响应头 + 15 字节回显） |
| E UDP DNS（8.8.8.8:53 真查询） | ❌ FAIL | 收到 0 字节 —— **环境问题，非代码问题**，见下 |

## E 项失败定性：沙箱封 UDP，已三重验证

1. 与 server 无关的最小复现：裸 `dgram` 向 8.8.8.8:53 发 DNS 查询，5 秒无应答；向 127.0.0.1:5353（本地监听）发送，回调直接报 `send EPERM` —— 本沙箱对**任意目标**的 UDP 发送一律 EPERM（TCP 不受影响，所以 A–D 全过）。
2. 给 server 打点后的实测日志：VLESS 头解析正确（`parsed UDP 127.0.0.1 53`），分包提取正确，`sock.send` 被调用且参数无误，回调报 `send EPERM 127.0.0.1:53` —— 代码走到了发包那一步，是系统不让发。
3. 逻辑层全链路另验（拦截 `dgram` 换假套接字，跑的是 server.js 原代码）：出站包与原始 DNS 查询逐字节一致、目标 8.8.8.8:53 无误；回程帧格式正确（响应头 `[0,0]` + 2 字节帧长 45 + DNS 应答，ID=0x1234、ANCOUNT=1）—— **UDP-STUB PASS**。

结论：UDP 转发逻辑本身验完了，只差真网络一步；这一步在本 VM 的沙箱里做不了（UDP 全封），部署到 Enzonic 后需在真机上补测一次 E 项（小火箭开一个走 UDP DNS 的场景即可）。

## 其他核对

- `server.js` 299 行，单依赖 `ws`；未引入任何探针/监控组件，文件名不做伪装。
- 根路径占位页、订阅页、404 行为均随 C 项测试一并经过（订阅页路径 `/<uuid>` 与 `/<uuid>/sub` 分开响应）。

## v1.1.0（2026-12-08）优选改随机 + Enzonic 实测补记

改动：优选三层优先级 `yx` > `preferred-catalog.json`（出厂为空数组）> 启动随机生成（Cloudflare anycast 四大段现抽 6 条，进程内固定、重启换一批）；README 补 Enzonic 变量名大写坑（用 `UUID`）。

本地验收（npm test，7 项过 6）：
- A TCP 回显 PASS；B 错误 UUID 拒绝 PASS；C 订阅（随机优选 7 条、KR-RND-*）PASS；D Early Data PASS
- F yx 自定义优选 PASS（只出自填 3 条、端口正确）；G 重启换一批 PASS（与首次启动不同）
- E UDP DNS 本地仍 FAIL —— 同 v1.0.0 定性：本沙箱 UDP 发送全封（EPERM），非代码问题

**v1.0.0 欠的真网络 E 项已于 2026-12-08 在 Enzonic 线上补测通过**：经已部署节点（keystone-room.enzonic.dev）向 8.8.8.8:53 发真实 DNS 查询，收到应答（ANCOUNT=2，rcode=0）；同场 TCP 经隧道取到 1.1.1.1 的真实 HTTP 响应。至此全部验收项闭环。

## v1.1.1（2026-12-08）yx 大小写兼容

实测发现 Enzonic 会把环境变量名强制转大写（yx → YX），与 UUID 同坑。修复：`yx` / `YX` 都认；测试 F 改用大写 YX 注入验证，通过。其余同 v1.1.0（E 项本地仍为沙箱 UDP 限制，线上真网络已验）。
