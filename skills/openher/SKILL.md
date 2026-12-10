---
name: openher
description: Deploy, configure, and customize OpenHer — an open-source full-duplex AI digital human workbench & live-streaming studio powered by MOSS-Live 1.1 (real-time voice, semantic barge-in, 14-language support, screen/camera vision, proactive broadcast), SoulX-FlashHead (1V1 private GPU), and optional Vidu S2/S3 (Douyin-style live room with danmaku webhook & RTMP streaming). Use when the user wants to set up OpenHer locally, connect a cloud 4090/5090 GPU, wire live danmaku/gifts, configure RTMP streaming, or customize AI anchor personas & voices.
license: MIT
metadata:
  author: gnipbao
  project: openher
  version: "0.1.0"
---

# OpenHer Agent Skill

Help the user install, configure, run, and extend **OpenHer** cleanly without ever exposing secrets or incurring accidental cloud billing.

## Architecture at a Glance

- **Core Brain (`MOSS-Live 1.1`)**: Full-duplex audio + live vision WebSocket engine (`wss://api.mosi.cn/v1/realtime`). Handles real-time listening while speaking, semantic barge-in (`1.44%` pause-interruption rate in official FDB v1), breakpoint resume, 14 languages, screen/camera vision, proactive broadcast (`response.create`), and Standby low-power wake.
- **Mode 1 — Personal 1V1 Companion (`apps/web` + `apps/gateway` + `SoulX-FlashHead`)**: Full-screen phone-call style companion for language practice, late-night chat, and screen/camera co-pilot. Works out of the box with `apps/mock-avatar` (0 GPU) or connects via SSH tunnel (`ws://127.0.0.1:8790/ws`) to `server/flashhead-server` on an RTX 4090/5090.
- **Mode 2 — Douyin-Style Live Room (`apps/web` + `apps/gateway` + optional `Vidu` + `RTMP`)**: Vertical live stage with priority danmaku queue, gift combo coalescing, voice-triggered body actions, cold-room auto warm-up, external webhook ingestion (`POST /api/danmaku`), and optional RTMP live push.

## Quick Setup Workflow

1. **Clone & Install**
   ```bash
   git clone https://github.com/gnipbao/OpenHer.git
   cd OpenHer
   pnpm install
   cp .env.example .env
   ```
2. **Configure `.env` (never hardcode or print keys)**
   - Required: `MOSS_API_KEY` from `https://platform.moss.cn` (`MOSS_MODEL=moss-live-1.1`).
   - Optional: `VIDU_API_KEY` from `https://platform.vidu.cn` only if the user wants Vidu live-room motion rendering; leave empty for 0-credit voice rehearsal and 1V1 mode.
3. **Start Locally (Zero GPU)**
   ```bash
   pnpm dev
   ```
   Open `http://127.0.0.1:5173` and click `⚡ 测音画链路` first to verify audio/video sync at 0 API cost.
4. **Connect Private Cloud GPU (RTX 4090 / 5090 for 1V1 Real-Time Lip-Sync)**
   - Follow `docs/COMPSHARE_CODEX_GUIDE.md` and run `server/flashhead-server/deploy_compshare.sh`.
   - Tunnel port `8790` to local machine:
     ```bash
     ssh -p <SSH_PORT> -N -L 8790:127.0.0.1:8790 root@<GPU_HOST>
     pnpm dev:5090
     ```
5. **Feed Live Danmaku / Gifts from External Platforms (Douyin / Bilibili / Custom Bots)**
   Send HTTP JSON to the local gateway (`http://127.0.0.1:8787/api/danmaku`):
   ```bash
   curl -X POST http://127.0.0.1:8787/api/danmaku \
     -H "Content-Type: application/json" \
     -d '{"user":"观众小李","content":"主播用英语夸我一句！","danmakuType":"chat"}'
   ```
   Supported `danmakuType`: `"chat"`, `"gift"` (with `"gift"` and `"count"`), `"superchat"`, `"enter"`.
6. **Live Streaming via RTMP**
   - In Live Room (`微度 & 1.1` tab), paste your platform's RTMP push URL (`rtmp://push.example.com/live/<stream_key>`) into the RTMP field before clicking Go Live, or capture the clean full-screen stage (`⛶ 全屏沉浸`) via OBS Virtual Camera / Browser Source.

## Safety & Cost Guardrails

- Never print, commit, or log raw `MOSS_API_KEY`, `VIDU_API_KEY`, or RTMP stream keys.
- Never start a paid Vidu session automatically without explicit user confirmation.
- Keep **1V1 mode** strictly isolated from Vidu billing (`1V1` only uses `SoulX-FlashHead` or pure MOSS voice).
