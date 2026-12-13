<div align="center">

# OpenHer

**开源全双工 AI 数字人工作台与抖音直播平台**

[![Powered by MOSS-Live 1.1](https://img.shields.io/badge/Powered%20by-MOSS--Live%201.1-0ea5e9?style=for-the-badge)](https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github)
[![Sponsor MOSS](https://img.shields.io/badge/Sponsored%20by-%E6%A8%A1%E6%80%9D%E6%99%BA%E8%83%BD%20MOSS-111827?style=for-the-badge)](https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e?style=for-the-badge)](./LICENSE)
[![Agent Skill](https://img.shields.io/badge/Agent%20Skill-openher-8b5cf6?style=for-the-badge)](#开源-agent-skill)

<br />

<a href="https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github" target="_blank" rel="noopener noreferrer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/moss-logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/moss-logo-light.png" />
    <img src="./docs/assets/moss-logo-light.png" alt="模思智能 MOSS — Powered by MOSS-Live 1.1" height="54" />
  </picture>
</a>

<sub>技术合作与核心语音视觉模型支持：<a href="https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github"><b>模思智能 MOSS-Live 1.1</b></a>（全双工实时语音 · 主动视觉 · 14 语种 · 限时免费至 12 月 20 日）</sub>

<br />

[核心能力](#核心能力为什么以-moss-live-11-为灵魂) · [系统架构](#系统架构) · [模型与准备工作](#模型与准备工作) · [快速上手](#快速上手) · [4090/5090 私有算力接入](#私有-gpu-算力接入1v1-实时口型) · [真实抖音开播与弹幕](#弹幕-webhook-与-rtmp-直播推流) · [开源 Agent Skill](#开源-agent-skill) · [赞助与合作](#赞助与技术合作-sponsors--partners)

</div>

> 以 **[模思智能 MOSS-Live 1.1](https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github)** 为核心实时语音与视觉大脑，一套代码同时跑通 **「1V1 实时视频陪伴」** 与 **「真实抖音数字人直播间（`/stage` 纯净播控 + `/admin` 独立导播后台 + `BlackHole` 定向声卡 + `dycast` 原生弹幕 + RTMP 推流）」**。

---

## 为什么做 OpenHer？

最近抖音上不少 AI 数字人直播和赛博陪伴号火出圈，但真正上手拆解就会发现：**决定数字人「像不像活人」的核心不是画面多精致，而是实时语音交互和音画同步。**

传统的「ASR → LLM → TTS」半双工对讲机链路，只要观众插一句话、或者主播话说到一半被打断，整条管线立刻卡死、抢话或忘词。**OpenHer** 以 **MOSS-Live 1.1 全双工实时交互系统** 作为核心语音与实时视觉引擎，把底层的 WebSocket `tagged-v1` 音频/视频协议、双水位防卡顿流控、精准播放回执和渲染端解耦，让你 5 分钟就能在本地搭出自己的赛博伴侣或 24 小时数字人直播间：

- **模式 1 · 个人 1V1 实时视频陪伴（Phone Call 体验）**：
  - 支持 **14 种语言** 自由切换（中/英/日/韩等），适合练外语口语、情绪陪聊、深夜倾诉；
  - 支持 **实时屏幕共享 + 摄像头画面理解**，可用来陪写代码、讲题改数、边看网页边聊、识物答疑；
  - 渲染端支持本地零 GPU Mock 预演、纯语音直连，或接入私有 **RTX 4090 / 5090（SoulX-FlashHead Lite/Pro）** 实现原图无缝贴回实时口型。
- **模式 2 · 抖音风数字人直播间（弹幕 / 礼物 / 连麦 / RTMP）**：
  - 内置优先级弹幕调度、礼物连击合并、冷场自动暖场、声控肢体动作与观众语音连麦；
  - 提供标准 HTTP Webhook（`POST /api/danmaku`），可直接对接抖音/B站等外部弹幕抓取脚本；
  - 支持原生 **RTMP 直播推流地址** 配置与「全屏沉浸模式」OBS 推流，具备完整开播上线能力；
  - 画面层可选接入 **微度 Vidu 组件版（S2/S3）** 补充全身动态肢体表现，也可零积分纯语音彩排。

---

## 核心能力：为什么以 MOSS-Live 1.1 为灵魂？

[模思智能 MOSS](https://www.moss.cn) 推出的 **MOSS-Live 1.1** 是面向全双工实时交互的新一代多模态模型（API 平台：[platform.moss.cn](https://platform.moss.cn/app/playground)，文档：[moss-live-1.1](https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github)）：

- **真正全双工（边听边说）**：AI 正在说话时仍持续倾听，能区分「嗯、对」等附和与真正的语义打断；
- **断点续说 & 精准播放回执**：OpenHer 网关与前端 AudioWorklet 精确回报 `playback.chunk.completed` / `playback.stopped`，让模型知道自己实际播到第几毫秒，被打断后还能自然询问「刚才被你打断了，要不要接着说完？」；
- **主动视觉理解**：直接看懂你共享的屏幕和摄像头画面，结合画面主动接话，并支持按场景热切 `eager / normal / cautious` 接话策略；
- **14 语种 + 多女声音色库 + AI 音色定制**：内置 12 款精选女声（含甜美、微醺、慵懒御姐、近耳气声等）并支持通过 **MOSS-Voice-Design-2.0** 一句话定制专属声线；
- **Standby 智能待机**：常开直播/陪伴场景无人说话时自动低功耗待机，支持语音或视听双唤醒。

| 官方公开基准评测指标（[OpenMOSS Blog](https://openmoss.ai/blog/cn/moss-live/)） | MOSS-Live | GPT-Live-1 | 豆包 SeedDuplex |
| :--- | :---: | :---: | :---: |
| **FDB v1 停顿抢话率**（越低越好） | **1.44%** | 10.37% | 14.29% |
| **FDB v1.5 无关语音误接话率**（越低越好） | **2.00%** | 68.00% | 75.00% |
| **FDB v1 打断后回答质量**（越高越好） | **4.88 / 5** | 4.67 / 5 | 4.51 / 5 |
| **附和抗干扰率**（越高越好） | **98.17%** | — | — |

> **开发者福利**：MOSS-Live 1.1 于 2026 年 12 月 9 日上线 MOSS API 平台，12 月 14 日正式发布，**在 MOSS API 平台限时免费至 12 月 20 日**；平台同时开放「开发者共创计划」与高性价比开发者月度 Token Plan，可在 [MOSS API Playground](https://platform.moss.cn/app/playground) 直接体验。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Web["Browser Studio (apps/web · React 19 + Vite)"]
    MIC["16kHz AudioWorklet<br/>Mic Capture"]
    CAM["WebCodecs VP8<br/>Screen / Camera"]
    PLAY["Master-Clock Player<br/>Canvas Paste-Back + AliRTC"]
    UI["1V1 Phone UI &<br/>Douyin Live Stage"]
  end

  subgraph GW["Local Gateway (apps/gateway · Node/TS :8787)"]
    MOSS_C["MOSS-Live 1.1 Client<br/>tagged-v1 + Dual-Watermark Flow Control"]
    DM["Live Danmaku Queue<br/>Gift Coalescer + Cold Warmup"]
    AV_C["Avatar Bridge<br/>openher-avatar-v1"]
    VD_C["Optional Vidu Bridge<br/>160ms Jitter Pacer + 40ms PCM"]
  end

  subgraph Cloud["Models & Rendering"]
    MOSS["MOSS-Live 1.1<br/>Full-Duplex Audio + Vision"]
    GPU["1V1 Private GPU<br/>SoulX-FlashHead (4090/5090)"]
    VIDU["Optional Live Visual<br/>Vidu S2/S3 + AliRTC + RTMP"]
  end

  EXT["External Danmaku<br/>POST /api/danmaku"] --> DM
  MIC --> MOSS_C
  CAM --> MOSS_C
  DM --> MOSS_C
  MOSS_C <--> MOSS
  MOSS_C --> AV_C <--> GPU
  MOSS_C --> VD_C <--> VIDU
  AV_C --> PLAY
  VIDU -->|RTC Video/Audio| PLAY
  VIDU -.->|Optional Push| RTMP["RTMP Live Platform<br/>Douyin / Bilibili / YouTube"]
```

### 工程关键设计
- **1V1 双水位流控**：将浏览器目标缓冲（`2.8s`）与全链路在途上限（`6.4s`）分离并按 16kHz 采样精确追踪，避免跨公网 SSH 传输导致的 MOSS 信用窗口停发断档；
- **原图无缝贴回（`auto-paste`）**：4090/5090 仅推理 `448×448` 头颈区域并附带归一化 `pasteBox` 边缘校准，浏览器无痕贴回原始高清半身/全身人像，画质清晰且带宽降低约 75%；
- **微度直播防抖推流**：内置 `160ms` 起播抖动缓冲、前 3 帧快速预填与严格整 `40ms`（`1920B`）24kHz PCM 组帧，消除句内发卡；
- **严格计费边界隔离**：1V1 模式与微度计费链路硬隔离；所有 API Key 仅存于本地 `.env`，绝不硬编码或暴露到浏览器端。

---

## 模型与准备工作

### 1. 基础运行环境
- **Node.js ≥ 22** 与 **pnpm**（`npm i -g pnpm`）
- **Chrome / Edge 最新版**（需支持 `AudioWorklet` 与 `WebCodecs`）
- 建议测试时**佩戴耳机**，可彻底避免扬声器回声干扰全双工打断体感

### 2. 用到的模型与服务清单

| 模块 | 模型 / 服务 | 必需性 | 用途与获取方式 |
| :--- | :--- | :---: | :--- |
| **核心语音 + 视觉大脑** | **MOSS-Live 1.1**（`moss-live-1.1`） | **必选** | 全双工实时语音、语义打断、14 语种、看屏/摄像头、主动播报。在 [platform.moss.cn](https://platform.moss.cn) 申请 `MOSS_API_KEY` |
| **AI 音色定制** | **MOSS-Voice-Design-2.0** | 可选 | 一句话生成专属女声并实时热切（复用同一个 `MOSS_API_KEY`） |
| **1V1 实时口型驱动** | **SoulX-FlashHead 1.3B（Lite / Pro）** + `wav2vec2-base-960h` | 可选（可先用内置 Mock） | 私有单卡 RTX 4090（Lite 70–96 FPS，RTF ~0.35）或 RTX 5090（Pro/Lite）实时驱动静态人像；部署见 [docs/COMPSHARE_CODEX_GUIDE.md](./docs/COMPSHARE_CODEX_GUIDE.md) |
| **直播间动态主播** | **Vidu 组件版（`vidu-s2` / `vidu-s3`）** | 可选 | 直播间自然肢体动作（比心、挥手、飞吻等）与托管 RTC / RTMP 推流；在 [platform.vidu.cn](https://platform.vidu.cn) 申请 `VIDU_API_KEY`（留空则走 0 积分纯语音彩排） |

---

## 快速上手

### 1. 克隆项目并安装依赖

```bash
git clone https://github.com/gnipbao/OpenHer.git
cd OpenHer
pnpm install
cp .env.example .env
```

### 2. 填写 `.env` 配置

打开 `.env`，填入你的 `MOSS_API_KEY`（其余配置均有合理默认值，全部支持按需定制）：

```env
# 必填：MOSS-Live 1.1 密钥
MOSS_API_KEY=sk-your-moss-api-key
MOSS_MODEL=moss-live-1.1
MOSS_VOICE_NAME=6c3152b1-1d4f-4e49-ade3-09f447712fec

# 本地网关与 1V1 渲染端地址
GATEWAY_PORT=8787
AVATAR_WS_URL=ws://127.0.0.1:8790/ws
AVATAR_DEFAULT_IMAGE=avatar-streamer-host.png

# 可选：仅在使用微度直播间动态渲染时填写
VIDU_API_KEY=
VIDU_MODEL=vidu-s2
```

### 3. 本地零 GPU 极速启动（Mock 渲染 + 真实 MOSS-Live 1.1）

```bash
pnpm dev
```

浏览器打开 `http://127.0.0.1:5173`：
1. 先点 **「⚡ 测音画链路」**，零积分验证本地音频管线与同步时钟；
2. 戴上耳机点 **「📞 拨通视频电话」**，即可直接与 MOSS-Live 1.1 进行全双工实时通话、随时插话打断、切多语种，并点击 **「🖥 共享屏幕 / 📷 摄像头」** 体验实时视觉交互；
3. 顶部切换到 **「📡 抖音风直播间」**，可在零积分纯语音彩排或微度直播模式下体验弹幕互动、礼物连击与连麦。

---

## 私有 GPU 算力接入（1V1 实时口型）

如果你想在 1V1 模式下拥有高清实时口型与自然呼吸微动，可将 `server/flashhead-server/` 部署到任意单卡 **RTX 4090 (24GB)** 或 **RTX 5090 (32GB)** 实例（支持优云智算 CompShare 社区镜像一键部署）：

1. 按照 [docs/COMPSHARE_CODEX_GUIDE.md](./docs/COMPSHARE_CODEX_GUIDE.md) 在 GPU 实例运行 `bash deploy_compshare.sh` 并启动 `8790` 端口，通过 `verify_protocol.py --require-gpu` 5/5 协议自检；
2. 在本机建立 SSH 隧道映射 `8790` 端口：
   ```bash
   ssh -p <SSH_PORT> -N -L 8790:127.0.0.1:8790 root@<GPU_HOST>
   ```
3. 启动本地工作台（不拉起本地 Mock 服务，直连云端 GPU）：
   ```bash
   pnpm dev:5090
   ```
   打开 `http://127.0.0.1:5173`，右上角显示 `✓ GPU 就绪` 即可拨通真实数字人视频电话。

---

## 弹幕 Webhook 与 RTMP 直播推流

### 1. 接入外部平台弹幕（兼容抖音/B站抓取脚本）

网关内置 `POST http://127.0.0.1:8787/api/danmaku`，任意弹幕抓取工具（如参考开源项目 [`cyber-xiaoya-live`](https://github.com/cyber-xiaoya/cyber-xiaoya-live) 的弹幕采集脚本）均可直接推送：

```bash
# 普通观众弹幕（160ms 低延迟合并防抖）
curl -X POST http://127.0.0.1:8787/api/danmaku \
  -H "Content-Type: application/json" \
  -d '{"user":"清风徐来","content":"主播能用日语夸我一句吗？","danmakuType":"chat"}'

# 礼物连击（自动合并同观众同礼物连击数并触发高优先级动作）
curl -X POST http://127.0.0.1:8787/api/danmaku \
  -H "Content-Type: application/json" \
  -d '{"user":"榜一大哥","gift":"浪漫比心","count":3,"danmakuType":"gift"}'

# 醒目留言 SuperChat（立即优先回复）
curl -X POST http://127.0.0.1:8787/api/danmaku \
  -H "Content-Type: application/json" \
  -d '{"user":"品牌体验官","content":"介绍一下你的核心语音能力吧","danmakuType":"superchat"}'
```

### 2. 推流到真实抖音直播平台（直播伴侣 / `/stage` + `/admin` / `dycast` / RTMP）

OpenHer 直播间已完整打通真实抖音开播闭环，详见保姆级操作手册 [docs/DOUYIN_LIVE_CODEX_GUIDE.md](./docs/DOUYIN_LIVE_CODEX_GUIDE.md)：
- **双屏独立导播路由**：`http://127.0.0.1:5173/stage`（或一键「🪟 弹 9:16 伴侣窗」，严格 9:16 竖屏/铺满窗口零黑边、自带「AI 合成内容」合规角标与防白屏/6.5s 卡帧自动恢复）专供抖音直播伴侣/OBS 采集；`http://127.0.0.1:5173/admin` 独立导播台不断流发口播、下导演指令、控动作与看弹幕；
- **macOS 零杂音抓声**：网页内置 `setSinkId` 一键定向输出至 `BlackHole 2ch` 喂给抖音直播伴侣（不改系统声卡、防微信提示音串入，支持 0 积分测试音验音柱）；
- **真实观众弹幕回流**：网关原生提供 **`ws://127.0.0.1:8787/ws/dycast`** 直连开源 `dycast`（内置防重过滤与杂音屏蔽），并附带 `scripts/douyin-danmaku-bridge.mjs` 控制台转发器 v2；
- **原生 RTMP / RTMPS 直推**：有抖音推流码时支持双栏粘贴服务器 + 串流密钥、0 积分连通探测，并可切换「微度云端直推」或「本机 FFmpeg 硬编直推」。

---

## 开源 Agent Skill

仓库内置标准化的 [OpenHer Agent Skill](./skills/openher/SKILL.md)，支持在 **Antigravity / Claude Code / Codex / Cursor** 等 AI 编程工具中一键安装，让 Agent 帮你完成环境配置、云端 4090 部署、弹幕 Webhook 对接与人设/音色定制：

```bash
npx skills add gnipbao/OpenHer --skill openher
```

---

## 仓库结构

```text
OpenHer/
├── apps/
│   ├── web/                     # React 19 + Vite 工作台（1V1 视频通话 UI + 抖音风直播间 UI）
│   ├── gateway/                 # Node/TS 网关（MOSS-Live 1.1 协议桥接、双水位流控、弹幕调度、微度适配）
│   └── mock-avatar/             # 零 GPU 本地占位渲染服务（实现完整 openher-avatar-v1 协议）
├── packages/
│   └── protocol/                # 共享 TypeScript 协议与二进制分片编解码
├── server/
│   └── flashhead-server/        # SoulX-FlashHead FastAPI 推理服务、协议自检与 CompShare 部署脚本
├── skills/
│   └── openher/SKILL.md         # 开源 Agent Skill
├── assets/                      # 内置人像与待机参考素材
├── docs/
│   ├── assets/moss-logo-*.png   # 亮/暗双模式适配品牌商标
│   ├── DOUYIN_LIVE_CODEX_GUIDE.md # 真实抖音直播伴侣 + dycast + RTMP 联调指南
│   └── COMPSHARE_CODEX_GUIDE.md # RTX 4090/5090 云端算力部署指南
├── scripts/
│   └── douyin-danmaku-bridge.mjs # 抖音弹幕桥接与 v2 控制台转发脚本
├── .github/
│   └── FUNDING.yml              # GitHub 仓库赞助与合作入口
├── .env.example                 # 完整可配置环境变量模板
└── LICENSE                      # MIT License
```

---

## 赞助与技术合作 (Sponsors & Partners)

<div align="center">
  <table>
    <tr>
      <td align="center" width="420" style="padding: 20px;">
        <a href="https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github" target="_blank" rel="noopener noreferrer">
          <picture>
            <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/moss-logo-dark.png" />
            <source media="(prefers-color-scheme: light)" srcset="./docs/assets/moss-logo-light.png" />
            <img src="./docs/assets/moss-logo-light.png" alt="模思智能 MOSS" height="60" />
          </picture>
        </a>
        <br /><br />
        <b>模思智能 MOSS · 核心全双工语音与实时视觉合作方</b>
        <br />
        <sub>
          <a href="https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github">MOSS-Live 1.1 API 文档</a> ·
          <a href="https://platform.moss.cn/app/playground">在线 Playground</a> ·
          <a href="https://openmoss.ai/blog/cn/moss-live/">官方 12 项基准评测</a>
        </sub>
      </td>
    </tr>
  </table>
</div>

## 致谢与许可

- 核心实时语音与视觉能力由 **[模思智能 MOSS-Live 1.1](https://platform.moss.cn/docs/models/moss-live-1.1?utm_source=X&utm_medium=Influencer&utm_campaign=MOSS-Live-1.1&utm_term=GeekCatX&utm_content=MOSS-Live-1.1-Github)** 驱动；
- 1V1 实时人像渲染基于开源模型 [SoulX-FlashHead](https://github.com/Soul-AILab/SoulX-FlashHead)；
- 直播间弹幕与互动架构灵感参考开源社区项目 [cyber-xiaoya-live](https://github.com/cyber-xiaoya/cyber-xiaoya-live)。

本项目基于 [MIT License](./LICENSE) 开源。请合理合规使用数字人直播能力，遵守各平台直播规范与 AI 内容标识要求。
