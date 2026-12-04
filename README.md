# 阅读台 · Reading Desk

一个自托管的个人阅读器：把 EPUB / PDF / MOBI / AZW3 / FB2 扔进来，用浏览器（手机、平板、墨水屏、电脑）读，划线、批注、做笔记，数据全在自己手里。

不是云书架，是一套能跑在自己电脑或小服务器上的完整阅读工作台 —— 前后端同源、单进程、直接读本地磁盘上的书源。

## 能做什么

- **多格式阅读**：EPUB（原版排版，保留书内样式与图片）、PDF（渐进加载，只取需要的片段）、MOBI / AZW3 / FB2 / TXT
- **三种阅读模式**，按设备能力自动降级：
  - 原版排版（foliate 引擎）—— 有 CFI 级定位，支持划线与批注
  - 分章模式（服务端拆章）—— 首屏只取当前一章，几十 KB 就能开始读
  - 纯文字模式 —— 任何内核都能显示的最后兜底
  - 后两种都支持「分页 / 纵向滚动」两种翻页方式
- **划线批注**：九要素分类、书签、标注列表、跳回原文
- **手写批注**（笔 / 触屏），墨水屏上自动去动画、加大热区
- **全文检索**：入库时抽取正文，支持跨章节搜索并定位
- **多用户**：一个书库，各自一套阅读进度与标注；管理员可在页面里建号、重置口令
- **设备自适应**：手机 / 平板 / 墨水屏三档界面，平板宽屏自动跨页双栏
- **位置记忆**：按锚点精确恢复，换设备接着读

## 技术栈

| 层 | 选型 |
|---|---|
| 前端 | React 18 + TypeScript + Vite（无 UI 框架，手写样式） |
| 后端 | Fastify 5 + Node 22（原生 `node:sqlite`，零原生依赖） |
| 阅读引擎 | [foliate-js](https://github.com/johnfactotum/foliate-js)（EPUB）、pdf.js（PDF） |
| 部署 | 单进程 node + systemd，前面挂任意反代（示例给 caddy） |

数据库是单个 SQLite 文件，书源就是磁盘上的文件夹 —— 备份 = 拷两样东西。

## 快速开始

```bash
cd app
npm install
npm run build          # 构建前端到 dist/
npm start              # 启动，默认 http://127.0.0.1:6161
```

首次打开会要求创建管理员账号。然后把书丢进 `书/` 文件夹，在书架页点「扫描入库」。

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `6161` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；只想本机可用设 `127.0.0.1` |
| `READING_ROOT` | `app/..` | 书源根目录（下面放 `书/`、`笔记/`） |
| `READING_DATA_DIR` | `app/data` | 数据库与封面缓存 |
| `READING_NOTES` | `<root>/笔记` | 每本书的笔记文件夹 |
| `HTTPS_HOSTS` | 空 | 走反代的域名，逗号分隔；命中的域名会发 Secure Cookie + HSTS |
| `COOKIE_SECURE` | `auto` | `1` 强制 / `0` 关闭 / `auto` 按 HTTPS 判断 |
| `TRUST_PROXY` | 空 | 反代后面设 `1`（可信环境下才开） |
| `EPUB_CACHE` | `3` | 解包后的 EPUB 常驻内存份数，小内存机器调成 `1`~`2` |
| `READING_NO_PYTHON` | 空 | 设 `1` 强制用内置 EPUB 提取，不依赖 python |

## 部署到服务器

```bash
# 服务器上（CentOS / RHEL / Debian 均可，脚本自动判断包管理器）
bash deploy/bootstrap.sh      # 装 Node、建 reading 用户、装 systemd 单元、放行端口、启动
```

`deploy/` 里还有：

- `reading-desk.service` —— systemd 单元（`Restart=always`，开机自启）
- `push.sh` —— 从本地把代码、书、笔记、数据库快照推到服务器并重启

反向代理示例（caddy，自动 HTTPS）：

```
read.example.com {
    encode gzip
    reverse_proxy 127.0.0.1:6161
    header {
        Strict-Transport-Security "max-age=31536000"
        -Server
    }
}
```

管理员在「我的账号」页有「重启服务」按钮：后端直接退出进程，由 systemd 拉起（没有守护进程时该接口会拒绝，避免进程退出后起不来）。

## 目录结构

```
reading/
├── app/
│   ├── server/          # Fastify 服务：鉴权、书库、标注、全文检索、EPUB 拆章
│   ├── src/             # React 前端
│   │   ├── engines/     # foliate / pdf 两个排版引擎的封装
│   │   ├── components/  # 分章阅读器、纯文字阅读器、手写层…
│   │   └── pages/       # 书架、阅读、账号、管理
│   └── dist/            # 构建产物（不入库）
├── deploy/              # 服务器初始化脚本与 systemd 单元
├── 书/                  # 书源（不入库）
└── 笔记/                # 每本书的笔记（不入库）
```

## 已知取舍

- 分章模式与纯文字模式没有 CFI 锚点，因此**不提供划线与批注** —— 想做批注请用原版排版模式
- 全文检索依赖入库时的正文提取：有 `python3` + book-to-skill 时优先用它，否则用内置的 EPUB 提取（PDF 需要 `pdftotext`）
- 没有做多端实时同步，读写的是同一个 SQLite；同时开着两个标签改同一本书的标注以最后写入为准

## License

MIT
