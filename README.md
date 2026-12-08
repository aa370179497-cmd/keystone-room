# keystone-room

为 PaaS 容器平台（Enzonic Deploy 这类「房间」）优化的极简 VLESS 节点：单文件 `server.js`、单依赖 `ws`、单进程。协议逻辑移植自自家 cf-keystone 的 Worker 版（VLESS 头解析与 UUID 校验同一套路），针对房间环境做了直通优化：两端 `TCP_NODELAY`、原始管道转发、不加缓冲 —— 延迟优先，没花样。

## 它能干什么

- VLESS + WebSocket（含 `ed=2048` early data：首包走 `sec-websocket-protocol` 头）
- TCP 直通；UDP 只转发 53 端口（DNS），其余 UDP 直接丢弃
- 自带订阅下发：`/<uuid>` 是订阅说明页，`/<uuid>/sub` 是 base64 订阅
- 订阅节点 = 原生域名节点 + 优选条目；节点名统一前缀 `KR-`。优选三层优先级：环境变量 `yx` > `preferred-catalog.json` > **启动随机生成**（出厂默认，每次启动现抽，人人不同）
- 根路径 `/` 是一个普通的小网页占位，看不出任何代理痕迹

## 部署到 Enzonic Deploy

1. 把本项目打成 zip（`server.js`、`package.json`、`preferred-catalog.json` 三件套，`test/` 和本文件可带可不带）。
2. Enzonic 控制台 New project → Upload，上传 zip；平台会识别为 Node.js Server，启动命令 `node server.js`。
3. 环境变量加一个 UUID（自己生成，别用示例值）。注意：Enzonic 的变量名只能大写，请用 `UUID` 这个名字（本程序 `u` / `UUID` 都认；填小写 `u` 会被平台自动改成 `U`，程序不认、启动即退出——这是实测踩过的坑）。
4. 起项目名，部署。部署后若新版本没生效：Deployments 里对目标版本点 **Promote to production**。
5. 订阅地址：`https://<项目域名>/<UUID>/sub`（导入小火箭时选 443/TLS 的那批节点即可）。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `u`（或 `UUID`） | 是 | 节点 UUID |
| `PORT` | 否 | 平台注入，本地默认 3000 |
| `WS_PATH` | 否 | WebSocket 路径，默认 `/` |
| `SUB_HOST` | 否 | 订阅里写的域名，默认取请求 Host |
| `yx` | 否 | 手填优选，逗号分隔 `地址[:端口][#名字]`；设了就替代随机/目录。变量名 `yx` / `YX` 都认（Enzonic 这类平台会把名字强制转大写）。设成 `off`（或 `none`）= 关掉优选，订阅只出 Native 一条 |

## 优选目录

出厂不带写死的优选。没设 `yx`、`preferred-catalog.json` 为空时，程序每次启动从 Cloudflare 的 anycast 大段（104.16.0.0/13、172.64.0.0/13、162.159.0.0/16、188.114.96.0/20）随机抽 6 条，节点名 `KR-RND-*`，重启换一批——避免所有部署共用一份门牌（一样的指纹、一样的拥堵）。

想要稳定、贴合自己线路的优选（正道）：把你实测最快的地址填进环境变量 `yx`（逗号分隔 `地址[:端口][#名字]`），或写进 `preferred-catalog.json`，格式如：`[{"address":"1.2.3.4","name":"Mine-01","port":443}]`。

## 已知限制

- 平台只有 HTTPS 一扇门：只能跑 WS 家族协议，Hy2 / Reality 这类裸 UDP/TCP 协议进不来——不是代码问题，是房间没那扇门。
- Enzonic 免费档闲置约 15 分钟会休眠，下一个请求才唤醒，冷启动第一下慢是平台特性。
- UDP 只通 DNS（53 端口），游戏/语音类 UDP 不转发。
- 免费档每月 150GB 流量（平台口径），定位备用/练习，不当地基。

## 本地测试

```bash
npm install
npm test   # 起真服务逐项验：TCP 隧道 / 错误 UUID / 订阅 / early data / UDP DNS
```
