import { execFileSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { HttpsProxyAgent } from "https-proxy-agent";
import { WebSocketServer, WebSocket } from "ws";
import {
  BIN_TAG,
  encodeDirectAudioPacket,
  type AvatarVideoChunkMeta,
  type ClientControlMessage,
  type DanmakuEvent,
  type DanmakuType,
  type LiveRoomStats,
  type RenderMode,
  type ServerControlMessage,
  type StageControlState,
  type ViduActionQueueState,
  type ViduModel,
  type ViduSessionStatus,
} from "@openher/protocol";
import { MossLiveClient, type MossAudioChunkEvent, type MossProtocolTrace } from "./mossClient.js";
import { AvatarServerClient } from "./avatarClient.js";
import { ViduApiClient, ViduRealtimeSession } from "./viduClient.js";
import { generateTestTonePcm16, pcm16DurationMs, resamplePcm16Mono } from "./audioResampler.js";
import { createDycastDeliveryFilter } from "./dycastDelivery.js";
import {
  LocalRtmpRelay,
  composeRtmpUrl,
  detectFfmpegCapabilities,
  isValidRtmpUrl,
  maskRtmpUrl,
  probeRtmpEndpoint,
} from "./rtmpRelay.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");

dotenv.config({ path: path.join(REPO_ROOT, ".env") });

const PORT = Number(process.env.GATEWAY_PORT || 8787);
const MOSS_API_KEY = process.env.MOSS_API_KEY || "";
const MOSS_WS_URL = process.env.MOSS_WS_URL || "wss://api.mosi.cn/v1/realtime";
const DEFAULT_MODEL = process.env.MOSS_MODEL || "moss-live-1.1";
const DEFAULT_VOICE = process.env.MOSS_VOICE_NAME || "6c3152b1-1d4f-4e49-ade3-09f447712fec";
const DEFAULT_AVATAR = process.env.AVATAR_DEFAULT_IMAGE || "avatar-streamer-host.png";
const AVATAR_WS_URL = process.env.AVATAR_WS_URL || "ws://127.0.0.1:8790/ws";
const VIDU_API_KEY = process.env.VIDU_API_KEY || "";
const VIDU_API_HOST = process.env.VIDU_API_HOST || "api.vidu.cn";
const MOSS_API_BASE = process.env.MOSS_API_BASE || "https://api.mosi.cn";
const DEFAULT_VIDU_MODEL: ViduModel = process.env.VIDU_MODEL === "vidu-s3" ? "vidu-s3" : "vidu-s2";
const GPU_UPLOAD_COMPRESS_THRESHOLD = 280 * 1024; // Compress >280KB PNG to JPEG q92 for fast SSH upload
const LIVE_WEBHOOK_URL = `http://127.0.0.1:${PORT}/api/danmaku`;
const ENV_LIVE_RTMP_URL = composeRtmpUrl(
  process.env.LIVE_RTMP_URL || process.env.LIVE_RTMP_SERVER || "",
  process.env.LIVE_RTMP_URL ? "" : process.env.LIVE_RTMP_KEY || ""
);
const localRtmpRelay = new LocalRtmpRelay();
let lastDouyinLikeReplyTs = 0;

const stageControlState: StageControlState = {
  fit: "9x16",
  showAiLabel: true,
  showHud: false,
  commandSeq: 0,
};

function updateStageControl(patch: Partial<StageControlState>): StageControlState {
  if (patch.fit === "9x16" || patch.fit === "fill") stageControlState.fit = patch.fit;
  if (typeof patch.showAiLabel === "boolean") stageControlState.showAiLabel = patch.showAiLabel;
  if (typeof patch.showHud === "boolean") stageControlState.showHud = patch.showHud;
  if (typeof patch.presenting === "boolean") stageControlState.presenting = patch.presenting;
  if (patch.lastCommand) stageControlState.lastCommand = patch.lastCommand;
  stageControlState.commandSeq += 1;
  broadcastJson({ type: "stage.control", state: { ...stageControlState } });
  return { ...stageControlState };
}

function resolveRequestedRtmpUrl(input?: {
  url?: string;
  server?: string;
  key?: string;
  useEnv?: boolean;
}): string {
  if (input?.useEnv) return ENV_LIVE_RTMP_URL;
  const direct = composeRtmpUrl(input?.url || input?.server, input?.key);
  if (direct) return direct;
  return "";
}

function normalizeExternalDanmakuItem(raw: Record<string, any>): {
  skip?: boolean;
  user: string;
  content: string;
  danmakuType: DanmakuType;
  gift?: string;
  count?: number;
  source: string;
  interrupt: boolean;
  autoReply?: boolean;
} {
  // Unwrap nested `data` object used by popular Douyin WS tools like dycast / DouyinLiveWebFetcher
  const src: Record<string, any> =
    raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
      ? { ...raw, ...raw.data }
      : raw;

  const userObj = typeof src.user === "object" && src.user !== null ? src.user : null;
  const user = String(
    userObj?.nickname ||
      userObj?.name ||
      src.nickname ||
      src.username ||
      src.sender ||
      (typeof src.user === "string" ? src.user : "") ||
      "直播间观众"
  );

  const methodOrType = String(
    raw.method || raw.event || src.danmakuType || raw.type || src.type || ""
  ).toLowerCase();

  // Skip dycast room-info handshake objects and non-chat room stats/rank/control events
  if (
    (!methodOrType && !src.content && !src.text && !src.message && !src.gift && !src.giftName) ||
    methodOrType.includes("roomuserseq") ||
    methodOrType.includes("roomstats") ||
    methodOrType.includes("roomrank") ||
    methodOrType.includes("roomdatasync") ||
    methodOrType.includes("controlmessage") ||
    methodOrType.includes("fansclub")
  ) {
    return {
      skip: true,
      user,
      content: "",
      danmakuType: "chat",
      source: String(src.source || "dycast"),
      interrupt: false,
    };
  }

  let danmakuType: DanmakuType = "chat";
  if (methodOrType.includes("superchat") || methodOrType === "sc") {
    danmakuType = "superchat";
  } else if (methodOrType.includes("gift")) {
    danmakuType = "gift";
  } else if (methodOrType.includes("member") || methodOrType.includes("enter") || methodOrType.includes("join")) {
    danmakuType = "enter";
  } else if (methodOrType.includes("social")) {
    return {
      user,
      content: String(src.content || "刚刚关注了主播"),
      danmakuType: "chat",
      source: String(src.source || "dycast"),
      interrupt: false,
      autoReply: typeof src.autoReply === "boolean" ? src.autoReply : undefined,
    };
  } else if (methodOrType.includes("like") || methodOrType.includes("digg")) {
    // Gently throttle Douyin like floods (at most 1 thank-you every 15s) unless forced
    const now = Date.now();
    if (!src.force && now - lastDouyinLikeReplyTs < 15_000) {
      return {
        skip: true,
        user,
        content: "",
        danmakuType: "chat",
        source: String(src.source || "douyin"),
        interrupt: false,
      };
    }
    lastDouyinLikeReplyTs = now;
    const likeCount = Number(src.count || src.likeCount || src.total || 1);
    return {
      user,
      content: `给主播狂点了 ${Math.max(1, Math.round(likeCount))} 个赞`,
      danmakuType: "chat",
      source: String(src.source || "douyin"),
      interrupt: false,
      autoReply: typeof src.autoReply === "boolean" ? src.autoReply : undefined,
    };
  }

  const giftObj = typeof src.gift === "object" && src.gift !== null ? src.gift : null;
  const giftRaw = src.giftName || src.gift_name || giftObj?.name || (typeof src.gift === "string" ? src.gift : "");
  const gift = giftRaw ? String(giftRaw) : undefined;
  const countNum = Number(
    src.count ?? giftObj?.count ?? src.giftCount ?? src.gift_count ?? src.repeat_count ?? src.combo_count
  );
  const count = Number.isFinite(countNum) && countNum > 0 ? Math.round(countNum) : undefined;
  const content = String(
    src.content || src.text || src.message || (danmakuType === "gift" ? gift || "送出礼物" : "")
  );

  return {
    user,
    content,
    danmakuType,
    gift,
    count,
    source: String(src.source || (raw.method || raw.data ? "douyin" : "webhook")),
    interrupt: Boolean(src.interrupt),
    autoReply: typeof src.autoReply === "boolean" ? src.autoReply : undefined,
  };
}

export interface CuratedMossVoice {
  id: string;
  name: string;
  label: string;
  gender: "female" | "male";
  category: string;
  style: string;
  previewUrl?: string;
  custom?: boolean;
}

const CURATED_MOSS_VOICES: CuratedMossVoice[] = [
  {
    id: "6c3152b1-1d4f-4e49-ade3-09f447712fec",
    name: "暖暖",
    label: "暖暖 · 温柔甜美女声（默认）",
    gender: "female",
    category: "甜美陪伴",
    style: "官方默认甜美女声，亲切自然",
  },
  {
    id: "719d32a6-4003-5f4a-9971-b15a0b38c614",
    name: "微醺女声",
    label: "微醺女声 · 性感慵懒 / 深夜情感",
    gender: "female",
    category: "性感情感",
    style: "微醺磁感、低柔撩人，适合深夜情感女主播",
  },
  {
    id: "e75e576b-82b6-57f0-b7bc-63e712d7b22c",
    name: "慵懒沙哑女声",
    label: "慵懒沙哑 · 成熟御姐 / 情感夜话",
    gender: "female",
    category: "性感情感",
    style: "慵懒略带沙哑的磁性御姐音，情绪张力强",
  },
  {
    id: "4a11305c-8671-51d8-8732-3d012954cd75",
    name: "微喘气声女声",
    label: "微喘气声 · 魅惑近耳 / 亲密陪伴",
    gender: "female",
    category: "性感情感",
    style: "细腻气声、贴耳亲密感，适合情感连麦与深夜陪伴",
  },
  {
    id: "d5221170-3fb2-59f8-9c62-7ed0a8d09704",
    name: "清澈甜美",
    label: "清澈甜美 · 元气甜妹 / 直播互动",
    gender: "female",
    category: "元气直播",
    style: "清亮甜美有感染力，适合热闹互动直播间",
  },
  {
    id: "8575ff0d-772b-50f9-aa68-9a53b83dbc05",
    name: "台湾女声",
    label: "台湾女声 · 软糯嗲甜 / 温柔女友",
    gender: "female",
    category: "甜美陪伴",
    style: "软萌温柔台湾腔，1V1 女友陪伴感拉满",
  },
  {
    id: "dd6adbf2-bf8e-5f5f-b0d9-de4c2d61f57c",
    name: "港剧女主阿珠",
    label: "港风御姐 · 爽朗飒气 / 都市主播",
    gender: "female",
    category: "知性御姐",
    style: "港风干练大女主气质，带一点飒爽幽默",
  },
  {
    id: "ca35a4b6-c27b-5a78-93ad-8e257a32d80e",
    name: "新闻女声",
    label: "知性播音 · 品牌发布 / 专业坐播",
    gender: "female",
    category: "知性御姐",
    style: "清晰端庄专业播音质感，适合品牌专场演示",
  },
  {
    id: "4425082d-d1f4-58f6-881b-47dd3a1c3018",
    name: "子琪",
    label: "子琪 · 知性温和 / 舒缓电台",
    gender: "female",
    category: "知性御姐",
    style: "温和知性、节奏松弛，适合坐播聊天与讲题",
  },
  {
    id: "cdc599d0-8e9b-5e10-9dfd-678203484bb9",
    name: "小满",
    label: "小满 · 活泼亲切 / 青春主播",
    gender: "female",
    category: "元气直播",
    style: "轻快活泼、自然亲切，适合游戏/互动直播",
  },
  {
    id: "94aa4989-c7e9-5007-ae42-ab401823e6c9",
    name: "周周",
    label: "周周 · 自然日常 / 邻家女孩",
    gender: "female",
    category: "甜美陪伴",
    style: "自然松弛的日常聊天女声，耐听不累耳",
  },
  {
    id: "109059a8-ab9b-561b-a297-0c7327b8059b",
    name: "古风女生余姚",
    label: "余姚 · 温婉柔美 / 古风才女",
    gender: "female",
    category: "特色女声",
    style: "温婉细腻带书卷气，适合国风与故事电台",
  },
  {
    id: "6cc93520-3207-4f7a-bca9-2d560b9c306b",
    name: "沐沐",
    label: "沐沐 · 阳光男声（官方）",
    gender: "male",
    category: "男声",
    style: "官方标准男声，清晰阳光",
  },
];
const customDesignedVoices: CuratedMossVoice[] = [];

function mossApiRequestJson<T>(
  method: "GET" | "POST",
  apiPath: string,
  body?: Record<string, any>,
  timeoutMs = 35000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const fullUrl = new URL(apiPath, MOSS_API_BASE);
    const isHttps = fullUrl.protocol === "https:";
    const isLoopback = fullUrl.hostname === "127.0.0.1" || fullUrl.hostname === "localhost";
    const proxyUrl = !isLoopback ? process.env.HTTPS_PROXY || process.env.https_proxy : undefined;
    const agent = isHttps && proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
    const payload = body !== undefined ? JSON.stringify(body) : undefined;

    const req = (isHttps ? https : http).request(
      fullUrl,
      {
        method,
        agent,
        timeout: timeoutMs,
        headers: {
          Authorization: `Bearer ${MOSS_API_KEY}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const code = res.statusCode || 0;
          if (code < 200 || code >= 300) {
            reject(new Error(`MOSS API ${method} ${apiPath} HTTP ${code}: ${text.slice(0, 260)}`));
            return;
          }
          try {
            resolve((text ? JSON.parse(text) : {}) as T);
          } catch (err) {
            reject(new Error(`MOSS API JSON parse failed: ${String(err)}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`MOSS API timeout (${timeoutMs}ms)`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const viduApi = new ViduApiClient({
  apiKey: VIDU_API_KEY,
  host: VIDU_API_HOST,
  httpBaseUrl: process.env.VIDU_HTTP_BASE || undefined,
  wsBaseUrl: process.env.VIDU_WS_BASE || undefined,
});

interface AvatarProfileMeta {
  label: string;
  subtitle: string;
  personaKey?: string;
  order: number;
}

const AVATAR_PROFILES: Record<string, AvatarProfileMeta> = {
  "avatar-streamer-host.png": {
    label: "坐播主播",
    subtitle: "烟灰缎面坐播 · 苏晚",
    personaKey: "streamer",
    order: 1,
  },
  "avatar-simli-portrait.png": {
    label: "一字肩",
    subtitle: "温柔陪伴女友 · 小安",
    personaKey: "girlfriend",
    order: 2,
  },
  "avatar-portrait-safe.png": {
    label: "米白针织",
    subtitle: "安静陪写代码 · 林夕",
    personaKey: "coder",
    order: 3,
  },
};

function listAvatarFiles(): string[] {
  if (!fs.existsSync(ASSETS_DIR)) return [];
  return fs
    .readdirSync(ASSETS_DIR)
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f) && !/-test-/i.test(f))
    .sort((a, b) => {
      const oa = AVATAR_PROFILES[a]?.order ?? 99;
      const ob = AVATAR_PROFILES[b]?.order ?? 99;
      return oa !== ob ? oa - ob : a.localeCompare(b);
    });
}

function getAvatarLabel(filename: string): { label: string; subtitle: string; personaKey?: string } {
  const known = AVATAR_PROFILES[filename];
  if (known) return { label: known.label, subtitle: known.subtitle, personaKey: known.personaKey };
  const stem = filename.replace(/\.[^.]+$/, "").replace(/^avatar[-_]?/i, "");
  return { label: stem || filename, subtitle: "自定义角色" };
}

function compressBufferForGpu(buf: Buffer, label: string): Buffer {
  if (buf.byteLength <= GPU_UPLOAD_COMPRESS_THRESHOLD) return buf;
  // Detect PNG header (89 50 4E 47) so both built-in files and user-uploaded PNGs compress ~10x
  const isPng = buf.byteLength >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!isPng) return buf;
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tmpIn = path.join(os.tmpdir(), `openher-gpu-in-${stamp}.png`);
  const tmpOut = path.join(os.tmpdir(), `openher-gpu-out-${stamp}.jpg`);
  try {
    fs.writeFileSync(tmpIn, buf);
    execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "92", tmpIn, "--out", tmpOut], {
      stdio: "ignore",
      timeout: 5000,
    });
    if (fs.existsSync(tmpOut)) {
      const jpg = fs.readFileSync(tmpOut);
      if (jpg.byteLength > 1024 && jpg.byteLength < buf.byteLength) {
        console.log(
          `[gateway] Compressed GPU portrait upload ${label}: ${Math.round(buf.byteLength / 1024)}KB -> ${Math.round(jpg.byteLength / 1024)}KB JPEG`
        );
        return jpg;
      }
    }
  } catch {
    // Non-macOS or sips unavailable; keep original bytes
  } finally {
    try {
      if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {
      // ignore
    }
  }
  return buf;
}

function compressBase64ForGpu(imageBase64: string, label: string): string {
  const raw = Buffer.from(imageBase64, "base64");
  const compressed = compressBufferForGpu(raw, label);
  return compressed === raw ? imageBase64 : compressed.toString("base64");
}

// Cache compressed GPU-upload base64 per file mtime so default 1.5–1.9MB PNG uploads as ~150KB JPEG
const gpuAvatarB64Cache = new Map<string, { mtimeMs: number; b64: string; bytes: number }>();

function readAssetBase64ForGpu(filename: string): string | null {
  const safeName = path.basename(filename);
  const full = path.join(ASSETS_DIR, safeName);
  if (!fs.existsSync(full)) return null;
  const stat = fs.statSync(full);
  const cached = gpuAvatarB64Cache.get(safeName);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.b64;
  }
  const buf = compressBufferForGpu(fs.readFileSync(full), safeName);
  const b64 = buf.toString("base64");
  gpuAvatarB64Cache.set(safeName, { mtimeMs: stat.mtimeMs, b64, bytes: buf.byteLength });
  return b64;
}

function guessMime(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".webm") return "video/webm";
  return "image/jpeg";
}

function findIdleVideoForAvatar(avatarId: string): string | null {
  if (!fs.existsSync(ASSETS_DIR)) return null;
  const files = fs.readdirSync(ASSETS_DIR).filter((f) => /\.(mp4|webm)$/i.test(f));
  if (files.length === 0) return null;
  const stem = avatarId.replace(/\.[^.]+$/, "").toLowerCase();
  // Only bind an idle video that explicitly belongs to this character (avoid showing another character's video!)
  if (stem.includes("simli")) {
    const match = files.find((f) => f.toLowerCase().includes("simli"));
    if (match) return `/assets/${encodeURIComponent(match)}`;
  }
  const token = stem.replace(/^avatar[-_]?/, "");
  if (token) {
    const match = files.find((f) => f.toLowerCase().includes(token));
    if (match) return `/assets/${encodeURIComponent(match)}`;
  }
  return null;
}

// Persistent avatar server client shared by gateway
const avatarClient = new AvatarServerClient(AVATAR_WS_URL);
let cachedIdleLoopPacket: Uint8Array | null = null;
const connectedClients = new Set<WebSocket>();
const activeMossSessions = new Map<WebSocket, MossLiveClient>();
const activeLiveMossSessions = new Set<MossLiveClient>();
const activeViduSessions = new Map<WebSocket, ViduRealtimeSession>();
const unconfirmedViduSessions = new Map<string, ViduRealtimeSession>();
let lastViduStatus: ViduSessionStatus = { phase: "idle" };
let lastBroadcastViduStatusKey = "";
const recentMossTraces: MossProtocolTrace[] = [];

function viduStatusSignature(status: ViduSessionStatus): string {
  return JSON.stringify([
    status.phase,
    status.liveId ?? "",
    status.lastLiveId ?? "",
    status.platformStatus ?? "",
    status.model ?? "",
    status.message ?? "",
  ]);
}

function broadcastViduStatus(status: ViduSessionStatus): boolean {
  lastViduStatus = status;
  const sig = viduStatusSignature(status);
  if (sig === lastBroadcastViduStatusKey) {
    return false;
  }
  lastBroadcastViduStatusKey = sig;
  broadcastJson({ type: "vidu.status", status });
  return true;
}

function recordMossTrace(trace: MossProtocolTrace): void {
  recentMossTraces.push(trace);
  if (recentMossTraces.length > 1200) {
    recentMossTraces.splice(0, recentMossTraces.length - 1200);
  }
}

function getActiveViduSession(preferred?: ViduRealtimeSession | null): ViduRealtimeSession | null {
  if (preferred && preferred.isLive) return preferred;
  const liveList = Array.from(activeViduSessions.values()).filter((v) => v.isLive);
  return liveList.length > 0 ? liveList[liveList.length - 1] : null;
}

function getCurrentViduStatus(): ViduSessionStatus {
  const all = Array.from(activeViduSessions.values());
  if (all.length > 0) return all[all.length - 1].status;
  const unconfirmed = Array.from(unconfirmedViduSessions.values());
  if (unconfirmed.length > 0) return unconfirmed[unconfirmed.length - 1].status;
  return lastViduStatus;
}

function inferViduActionFromText(
  rawText: string,
  source: "voice" | "danmaku" | "host"
): { text: string; priority: "high" | "normal"; source: string; tag: string } | null {
  const t = (rawText || "").trim();
  if (!t) return null;
  const prio: "high" | "normal" = source === "voice" ? "high" : "normal";

  // Direct voice director phrasing (e.g. "给我做个飞吻的动作", "对着镜头转个圈")
  if (source === "voice") {
    const customMatch =
      /(?:做个|做一个|给我做个|帮我做个|表演个|来个|做一下)([^，。！？,.!?]{2,18})(?:的动作|动作|一下)?/.exec(t) ||
      /对着镜头([^，。！？,.!?]{2,16})(?:一下)?/.exec(t);
    if (customMatch && customMatch[1]) {
      const phrase = customMatch[1].trim();
      if (phrase.length >= 2 && !/什么|怎么|为什么|这个|那个/.test(phrase)) {
        return { text: `面带微笑自然对着镜头${phrase}`, priority: "high", source: "voice", tag: phrase.slice(0, 8) };
      }
    }
  }

  // Common live gestures (natural voice & danmaku triggers)
  if (/比心|比个心|笔芯|爱心|飞吻/i.test(t)) {
    return { text: "开心微笑并向镜头双手比心", priority: prio, source, tag: "比心" };
  }
  if (/挥手|挥挥手|打招呼|招招手|哈喽|hello|拜拜|再见|晚上好|早安|你好呀|欢迎来到直播间/i.test(t)) {
    return { text: "面带微笑向镜头自然挥手打招呼", priority: prio, source, tag: "挥手" };
  }
  if (/点点头|点个头|点头|嗯嗯/i.test(t)) {
    return { text: "温柔微笑并自然地点头回应", priority: prio, source, tag: "点头" };
  }
  if (/摇摇头|摇头|摆摆手/i.test(t)) {
    return { text: "轻轻微笑着摇摇头", priority: prio, source, tag: "摇头" };
  }
  if (/笑一个|笑一下|微笑|甜笑|开心笑|露齿笑|smile/i.test(t)) {
    return { text: "温柔甜美地对着镜头灿烂微笑", priority: prio, source, tag: "微笑" };
  }
  if (/点赞|竖大拇指|竖个大拇指|666|真棒|赞一个|厉害/i.test(t)) {
    return { text: "笑着竖起大拇指点赞", priority: prio, source, tag: "点赞" };
  }
  if (/鼓掌|拍拍手|拍手|掌声|太好了|恭喜/i.test(t)) {
    return { text: "开心笑着轻拍双手鼓掌", priority: prio, source, tag: "鼓掌" };
  }
  if (/比耶|比个耶|剪刀手|拍照|截屏|茄子/i.test(t)) {
    return { text: "俏皮微笑比出剪刀手", priority: prio, source, tag: "比耶" };
  }
  if (/歪头|卖萌|眨眨眼|眨眼|wink|撒娇/i.test(t)) {
    return { text: "俏皮歪头眨眼微笑卖萌", priority: prio, source, tag: "卖萌" };
  }
  if (/鞠躬|致谢|感谢大家|谢谢大家|谢谢你的礼物/i.test(t)) {
    return { text: "礼貌微笑点头致谢", priority: prio, source, tag: "致谢" };
  }
  if (/思考|想一想|托腮/i.test(t)) {
    return { text: "微微托腮若有所思并轻微笑", priority: prio, source, tag: "思考" };
  }
  if (/抱拳|拱手/i.test(t)) {
    return { text: "开心微笑双手抱拳致意", priority: prio, source, tag: "抱拳" };
  }
  if (/举手|抬手/i.test(t)) {
    return { text: "自然微笑抬手向镜头示意", priority: prio, source, tag: "举手" };
  }
  return null;
}

function inferViduActionFromDanmaku(
  batch: DanmakuEvent[]
): { text: string; priority: "high" | "normal"; source: string; tag?: string } | null {
  for (const item of batch) {
    if (item.danmakuType === "gift") {
      return { text: "开心微笑并向镜头双手比心感谢", priority: "high", source: "gift", tag: "礼物比心" };
    }
    if (item.danmakuType === "superchat") {
      return { text: "惊喜微笑并向镜头认真点头致谢", priority: "high", source: "superchat", tag: "SC致谢" };
    }
  }
  for (const item of batch) {
    const matched = inferViduActionFromText(item.content || "", "danmaku");
    if (matched) return matched;
  }
  if (batch.some((item) => item.danmakuType === "enter")) {
    return { text: "面带微笑向新进场观众轻轻挥手欢迎", priority: "normal", source: "enter", tag: "迎宾挥手" };
  }
  return null;
}

const viduAvatarBufCache = new Map<string, { mtimeMs: number; buf: Buffer; mime: string; cacheKey: string }>();

function readAssetBufferForVidu(filename: string): { buf: Buffer; mime: string; cacheKey: string } | null {
  const safeName = path.basename(filename);
  const full = path.join(ASSETS_DIR, safeName);
  if (!fs.existsSync(full)) return null;
  const stat = fs.statSync(full);
  const cached = viduAvatarBufCache.get(safeName);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return { buf: cached.buf, mime: cached.mime, cacheKey: cached.cacheKey };
  }
  const raw = fs.readFileSync(full);
  const compressed = compressBufferForGpu(raw, safeName);
  const mime = compressed !== raw ? "image/jpeg" : guessMime(safeName);
  const cacheKey = `${safeName}:${stat.mtimeMs}:${compressed.byteLength}`;
  viduAvatarBufCache.set(safeName, { mtimeMs: stat.mtimeMs, buf: compressed, mime, cacheKey });
  return { buf: compressed, mime, cacheKey };
}

// Live-streaming danmaku queue, priority scheduler, gift combo coalescer & cold-room warm-up
// (cyber-xiaoya-live & studio compatible)
let autoReplyDanmaku = true;
let idleChatterSec = 0; // 0 = off; 5..180 = auto warm-up seconds during live silence
let lastLiveActivityTs = Date.now();
let idleWarmupCursor = 0;
const IDLE_WARMUP_DIRECTIVES = [
  "直播间暂时有点安静，请像真人主播一样自然和镜头里的观众聊一句近况，顺便引导大家在弹幕里发个「挥手」或提个问题，1到2句轻松亲切。",
  "直播间刚好有小段空白，请热情自然地招呼新刷进来的朋友点点关注，聊聊今天直播间的互动玩法（打弹幕、送礼物比心），1到2句口语化表达。",
  "请轻松自然地暖一下场，问问大家现在在做什么，顺便预告接下来可以试试让你比心、点赞或实时答疑，1到2句活泼自然。",
];
const recentDanmaku: DanmakuEvent[] = [];
const pendingDanmakuBatch: DanmakuEvent[] = [];
let danmakuFlushTimer: NodeJS.Timeout | null = null;
let danmakuSeq = 0;
const liveStats: LiveRoomStats = {
  totalDanmaku: 0,
  totalGifts: 0,
  totalGiftCount: 0,
  totalActions: 0,
  totalIdleNudges: 0,
  pendingQueue: 0,
  idleChatterSec: 0,
};

function getLiveStats(): LiveRoomStats {
  return {
    ...liveStats,
    pendingQueue: pendingDanmakuBatch.length,
    idleChatterSec,
  };
}

function broadcastLiveStats(): void {
  broadcastJson({ type: "live.stats", stats: getLiveStats() });
}

function getCurrentViduActions(): ViduActionQueueState {
  const active = getActiveViduSession();
  return active ? active.actionQueueState : { active: null, queued: [], recent: [] };
}

function danmakuPriorityRank(item: DanmakuEvent): number {
  if (item.interrupt) return 4;
  if (item.danmakuType === "superchat") return 3;
  if (item.danmakuType === "gift") return 2;
  if (item.danmakuType === "chat") return 1;
  return 0; // enter
}

function setIdleChatterSeconds(sec: number): number {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) {
    idleChatterSec = 0;
  } else {
    idleChatterSec = Math.max(5, Math.min(180, Math.round(n)));
  }
  lastLiveActivityTs = Date.now();
  broadcastJson({
    type: "live.config",
    autoReply: autoReplyDanmaku,
    webhookUrl: LIVE_WEBHOOK_URL,
    idleChatterSec,
  });
  broadcastLiveStats();
  return idleChatterSec;
}

function getActiveMossClient(preferred?: MossLiveClient | null): MossLiveClient | null {
  if (preferred && preferred.isOpen) return preferred;
  const openClients = Array.from(activeMossSessions.values()).filter((c) => c.isOpen);
  return openClients.length > 0 ? openClients[openClients.length - 1] : null;
}

function getActiveLiveMossClient(): MossLiveClient | null {
  const openClients = Array.from(activeLiveMossSessions).filter((c) => c.isOpen);
  return openClients.length > 0 ? openClients[openClients.length - 1] : null;
}

function formatDanmakuLine(item: DanmakuEvent): string {
  if (item.danmakuType === "gift") {
    const giftName = item.gift || item.content || "小礼物";
    const cnt = item.count && item.count > 1 ? `${item.count} 个` : "1 个";
    return `[直播间礼物] 观众「${item.user}」送出了 ${cnt}「${giftName}」`;
  }
  if (item.danmakuType === "enter") {
    return `[直播间进场] 观众「${item.user}」刚刚进入了直播间`;
  }
  if (item.danmakuType === "superchat") {
    return `[直播间醒目留言] 观众「${item.user}」说：${item.content}`;
  }
  return `[直播间弹幕] 观众「${item.user}」说：${item.content}`;
}

function flushDanmakuBatch(preferredClient?: MossLiveClient | null, forceInterrupt = false): number {
  if (danmakuFlushTimer) {
    clearTimeout(danmakuFlushTimer);
    danmakuFlushTimer = null;
  }
  if (pendingDanmakuBatch.length === 0) return 0;
  const client = getActiveMossClient(preferredClient);
  if (!client) {
    pendingDanmakuBatch.length = 0;
    broadcastLiveStats();
    return 0;
  }

  // Priority scheduling: interrupt > superchat > gift > chat > enter (oldest first within same tier)
  pendingDanmakuBatch.sort((a, b) => {
    const diff = danmakuPriorityRank(b) - danmakuPriorityRank(a);
    return diff !== 0 ? diff : a.ts - b.ts;
  });

  const batch = pendingDanmakuBatch.splice(0, 4);
  lastLiveActivityTs = Date.now();
  const lines = batch.map(formatDanmakuLine).join("\n");
  const shouldInterrupt = forceInterrupt || batch.some((b) => Boolean(b.interrupt));
  const hasGift = batch.some((b) => b.danmakuType === "gift");
  const hasSuperchat = batch.some((b) => b.danmakuType === "superchat");
  const directive = hasGift
    ? "请立刻热情真诚地感谢刚才送礼物的直播间观众（可提到礼物名和连击数量），并顺带自然回应弹幕，1到2句口语，不要念出中括号标签。"
    : hasSuperchat
    ? "请优先热情认真地回应这条醒目留言观众并念出对方昵称，1到2句清晰亲切，不要念出中括号标签。"
    : batch.length > 1
    ? "请像真人主播一样自然念到刚才一两条观众昵称并口语化回应弹幕，1到3句轻松互动，不要念出中括号标签。"
    : "请像真人主播一样自然口语化回应刚才这条直播间弹幕，1到2句亲切有趣，不要念出中括号标签。";

  client.injectMessage("user", lines);
  const evtId = client.createResponse({
    instructions: directive,
    interrupt: shouldInterrupt,
  });

  // Trigger matching Vidu live gesture (type=9) with priority when a live Vidu session is active
  const activeVidu = getActiveViduSession();
  if (activeVidu) {
    const actionCue = inferViduActionFromDanmaku(batch);
    if (actionCue) {
      const ok = activeVidu.sendActionText(actionCue.text, {
        priority: actionCue.priority,
        source: actionCue.source,
      });
      if (ok) liveStats.totalActions += 1;
    }
  }

  for (const item of batch) {
    item.status = "dispatched";
    broadcastJson({ type: "live.danmaku", item });
  }
  broadcastLiveStats();

  broadcastJson({
    type: "log",
    level: "info",
    source: "gateway",
    message: `💬 已投喂 ${batch.length} 条弹幕至 MOSS 1.1${shouldInterrupt ? " (立即打断)" : " (优先级排队)"}${evtId ? ` [${evtId.slice(-8)}]` : ""}`,
    ts: Date.now(),
  });

  if (pendingDanmakuBatch.length > 0) {
    danmakuFlushTimer = setTimeout(() => flushDanmakuBatch(), 250);
  }
  return batch.length;
}

function ingestDanmaku(
  raw: {
    user?: string;
    content?: string;
    danmakuType?: DanmakuType;
    gift?: string;
    count?: number;
    source?: string;
    interrupt?: boolean;
  },
  opts?: { targetClient?: MossLiveClient | null; replyNow?: boolean; allowAutoReply?: boolean }
): DanmakuEvent {
  const danmakuType: DanmakuType =
    raw.danmakuType === "gift" || raw.danmakuType === "enter" || raw.danmakuType === "superchat"
      ? raw.danmakuType
      : "chat";
  const user = (raw.user || "直播间观众").trim().slice(0, 40) || "直播间观众";
  const content = (raw.content || (danmakuType === "gift" ? raw.gift || "送出礼物" : danmakuType === "enter" ? "进入直播间" : "")).trim().slice(0, 400);
  const giftName = raw.gift?.trim().slice(0, 60) || undefined;
  const giftCount = typeof raw.count === "number" && raw.count > 0 ? Math.round(raw.count) : danmakuType === "gift" ? 1 : undefined;
  lastLiveActivityTs = Date.now();
  liveStats.totalDanmaku += 1;
  if (danmakuType === "gift") {
    liveStats.totalGifts += 1;
    liveStats.totalGiftCount += giftCount ?? 1;
  }

  const activeClient = getActiveMossClient(opts?.targetClient);
  const shouldReply = Boolean(activeClient) && (opts?.replyNow ?? opts?.allowAutoReply ?? autoReplyDanmaku);

  // Gift combo coalescing: rapid same-user + same-gift events merge cleanly while pending in queue!
  if (shouldReply && danmakuType === "gift") {
    const giftKey = (giftName || content).toLowerCase();
    const existing = pendingDanmakuBatch.find(
      (p) =>
        p.danmakuType === "gift" &&
        p.user === user &&
        (p.gift || p.content).toLowerCase() === giftKey
    );
    if (existing) {
      existing.count = (existing.count || 1) + (giftCount || 1);
      existing.ts = Date.now();
      if (raw.interrupt) existing.interrupt = true;
      broadcastJson({ type: "live.danmaku", item: existing });
      broadcastLiveStats();
      if (existing.interrupt || opts?.replyNow) {
        flushDanmakuBatch(activeClient, Boolean(existing.interrupt));
      }
      return existing;
    }
  }

  const item: DanmakuEvent = {
    id: `dm-${Date.now()}-${++danmakuSeq}`,
    ts: Date.now(),
    user,
    content,
    danmakuType,
    gift: giftName,
    count: giftCount,
    source: (raw.source || "manual").trim().slice(0, 24),
    interrupt: Boolean(raw.interrupt),
    status: "received",
  };

  recentDanmaku.push(item);
  if (recentDanmaku.length > 60) {
    recentDanmaku.splice(0, recentDanmaku.length - 60);
  }

  if (shouldReply) {
    item.status = "queued";
    broadcastJson({ type: "live.danmaku", item });
    pendingDanmakuBatch.push(item);
    if (pendingDanmakuBatch.length > 16) {
      // Keep highest-priority items instead of dropping VIP/gifts under heavy chat bursts
      pendingDanmakuBatch.sort((a, b) => {
        const diff = danmakuPriorityRank(b) - danmakuPriorityRank(a);
        return diff !== 0 ? diff : a.ts - b.ts;
      });
      pendingDanmakuBatch.length = 16;
    }
    broadcastLiveStats();
    if (item.interrupt || opts?.replyNow || danmakuType === "superchat") {
      flushDanmakuBatch(activeClient, Boolean(item.interrupt));
    } else if (!danmakuFlushTimer) {
      // Keep fast 160ms response for chat/enter danmaku, while keeping 420ms window for gift combo coalescing!
      const debounceMs = danmakuType === "gift" ? 420 : 160;
      danmakuFlushTimer = setTimeout(() => flushDanmakuBatch(activeClient, false), debounceMs);
    }
  } else {
    broadcastJson({ type: "live.danmaku", item });
    broadcastLiveStats();
  }

  return item;
}

// Cold-room idle warm-up loop: ONLY runs for explicit appMode==="live" sessions when user enables idleChatterSec >= 5
const idleWarmupTimer = setInterval(() => {
  if (idleChatterSec < 5) return;
  if (pendingDanmakuBatch.length > 0) return;
  const liveClient = getActiveLiveMossClient();
  if (!liveClient) return;
  const idleMs = Date.now() - lastLiveActivityTs;
  if (idleMs < idleChatterSec * 1000) return;
  lastLiveActivityTs = Date.now();
  const directive = IDLE_WARMUP_DIRECTIVES[idleWarmupCursor % IDLE_WARMUP_DIRECTIVES.length];
  idleWarmupCursor += 1;
  liveStats.totalIdleNudges += 1;
  const evtId = liveClient.createResponse({ instructions: directive, interrupt: false });
  const activeVidu = getActiveViduSession();
  if (activeVidu && !activeVidu.actionQueueState.active) {
    if (activeVidu.sendActionText("自然微笑看着镜头并轻轻点头互动", { priority: "normal", source: "idle_warmup" })) {
      liveStats.totalActions += 1;
    }
  }
  broadcastLiveStats();
  broadcastJson({
    type: "log",
    level: "info",
    source: "gateway",
    message: `🎙 冷场自动暖场已触发（静默 ${Math.round(idleMs / 1000)}s${evtId ? ` · ${evtId.slice(-8)}` : ""}）`,
    ts: Date.now(),
  });
}, 1000);
idleWarmupTimer.unref();

function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.byteLength;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? (JSON.parse(raw) as Record<string, any>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

type EffectiveTurnMode = "avatar-gpu" | "avatar-mock" | "vidu-rtc" | "voice-fallback" | "voice-direct";

interface ChunkDiagnosticTrace {
  gwRecvTs: number;
  runId: string;
  turnId: string;
  chunkSeq: number;
  isFinal: boolean;
  isTail: boolean;
  inferMs: number;
  encodeMs?: number;
  rtf: number;
  payloadBytes: number;
  interChunkGapMs: number | null;
  mossAudioFirstTs: number | null;
  gwFirstSendTs?: number;
  firstAudioRecvTs?: number;
  lastAudioRecvTs?: number;
  sliceReadyTs?: number;
  gpuStartTs?: number;
  gpuEndTs?: number;
  sendEnqueueTs?: number;
  sendStartTs?: number;
  sendDoneTs?: number;
}

interface UpstreamAudioTrace {
  runId: string;
  chunkId: string;
  mossRecvTs: number;
  interPacketGapMs: number | null;
  gwSendAvatarTs: number | null;
  durationMs: number;
  bytes: number;
  route: "avatar" | "direct";
}

interface VideoSceneEventTrace {
  ts: number;
  source: "camera" | "screen";
  sceneVersion: number;
  frameHash: string;
  changed: boolean;
  keyFrame: boolean;
  refreshBurst?: boolean;
  captureSamples16k: number;
}

interface UnderrunWindowSnapshot {
  capturedAtTs: number;
  eventTs: number;
  runId: string;
  active: boolean;
  durationMs?: number;
  queuedMs: number;
  windowStartTs: number;
  windowEndTs: number;
  turnSummary: TurnDiagnosticSummary | null;
  upstreamAudio: UpstreamAudioTrace[];
  ackTraces: ChunkAckTrace[];
  mossTraces: MossProtocolTrace[];
  chunks: ChunkDiagnosticTrace[];
}

interface TurnDiagnosticSummary {
  runId: string;
  turnId: string;
  startedTs: number;
  appMode?: "1v1" | "live";
  requestedRenderMode?: RenderMode;
  avatarBindStateAtStart: string;
  avatarId: string | null;
  avatarImageHash: string | null;
  boundAvatarImageHashAtStart: string | null;
  hasVideoInput: boolean;
  videoSceneVersion: number | null;
  videoFrameHash: string | null;
  mode: EffectiveTurnMode;
  gpuChunks: number;
  directChunks: number;
  recoveredDirectChunks?: number;
  recoveredAudioMs?: number;
  fallbackAtTs: number | null;
  fallbackReason: string | null;
  lastSpeechStoppedTs: number | null;
  responseCreatedTs: number | null;
  responseAudioStartedTs: number | null;
  firstMossAudioTs: number | null;
  firstPacketWaitMs: number | null;
  maxUpstreamPacketGapMs: number | null;
  firstGwForwardTs: number | null;
  firstGpuChunkTs: number | null;
}

// Dual-aware 1V1 GPU credit flow control:
// Keeps the browser AudioWorklet smoothly stocked (~2.8s) even while ~2.5-3.0s is in flight across
// 960ms GPU slice accumulation + 330ms inference + SSH transfer, eliminating 3-7s mid-sentence MOSS stalls!
const TARGET_BROWSER_BUFFER_MS = 2800;
const MAX_PIPELINE_WATERMARK_MS = 6400;

interface ChunkAckTrace {
  ts: number;
  runId: string;
  chunkId: string;
  source: "pre-render-credit" | "credit-paced" | "vidu-paced" | "browser";
  browserQueuedMs: number;
  pipelineBufferedMs?: number;
}

const recentChunkTraces: ChunkDiagnosticTrace[] = [];
const recentUpstreamAudio: UpstreamAudioTrace[] = [];
const recentAckTraces: ChunkAckTrace[] = [];
const recentVideoSceneEvents: VideoSceneEventTrace[] = [];
const recentUnderrunWindows: UnderrunWindowSnapshot[] = [];
const recentTurnSummaries = new Map<string, TurnDiagnosticSummary>();
const globalLastChunkRecvTsByRun = new Map<string, number>();
const globalLastUpstreamRecvTsByRun = new Map<string, number>();
const globalMossFirstAudioTsByRun = new Map<string, number>();

function recordChunkTrace(trace: ChunkDiagnosticTrace): void {
  recentChunkTraces.push(trace);
  if (recentChunkTraces.length > 600) {
    recentChunkTraces.splice(0, recentChunkTraces.length - 600);
  }
}

function recordUpstreamAudio(trace: UpstreamAudioTrace): void {
  recentUpstreamAudio.push(trace);
  if (recentUpstreamAudio.length > 1200) {
    recentUpstreamAudio.splice(0, recentUpstreamAudio.length - 1200);
  }
}

function recordAckTrace(trace: ChunkAckTrace): void {
  recentAckTraces.push(trace);
  if (recentAckTraces.length > 1200) {
    recentAckTraces.splice(0, recentAckTraces.length - 1200);
  }
}

function recordVideoSceneEvent(evt: VideoSceneEventTrace): void {
  recentVideoSceneEvents.push(evt);
  if (recentVideoSceneEvents.length > 240) {
    recentVideoSceneEvents.splice(0, recentVideoSceneEvents.length - 240);
  }
}

function captureUnderrunWindowSnapshot(info: {
  runId: string;
  active: boolean;
  durationMs?: number;
  queuedMs: number;
  ts: number;
}): void {
  const windowStartTs = info.ts - 5000;
  const windowEndTs = info.ts + 5000;
  const snapshot: UnderrunWindowSnapshot = {
    capturedAtTs: Date.now(),
    eventTs: info.ts,
    runId: info.runId,
    active: info.active,
    durationMs: info.durationMs,
    queuedMs: info.queuedMs,
    windowStartTs,
    windowEndTs,
    turnSummary: recentTurnSummaries.get(info.runId) ? { ...recentTurnSummaries.get(info.runId)! } : null,
    upstreamAudio: recentUpstreamAudio.filter((u) => u.mossRecvTs >= windowStartTs && u.mossRecvTs <= windowEndTs),
    ackTraces: recentAckTraces.filter((a) => a.ts >= windowStartTs && a.ts <= windowEndTs),
    mossTraces: recentMossTraces.filter((m) => m.ts >= windowStartTs && m.ts <= windowEndTs),
    chunks: recentChunkTraces.filter((c) => c.gwRecvTs >= windowStartTs && c.gwRecvTs <= windowEndTs),
  };
  recentUnderrunWindows.push(snapshot);
  if (recentUnderrunWindows.length > 30) {
    recentUnderrunWindows.splice(0, recentUnderrunWindows.length - 30);
  }
  // Enrich the frozen snapshot with the post-5s tail once 5.2s have elapsed
  setTimeout(() => {
    snapshot.capturedAtTs = Date.now();
    snapshot.turnSummary = recentTurnSummaries.get(info.runId) ? { ...recentTurnSummaries.get(info.runId)! } : snapshot.turnSummary;
    snapshot.upstreamAudio = recentUpstreamAudio.filter((u) => u.mossRecvTs >= windowStartTs && u.mossRecvTs <= windowEndTs);
    snapshot.ackTraces = recentAckTraces.filter((a) => a.ts >= windowStartTs && a.ts <= windowEndTs);
    snapshot.mossTraces = recentMossTraces.filter((m) => m.ts >= windowStartTs && m.ts <= windowEndTs);
    snapshot.chunks = recentChunkTraces.filter((c) => c.gwRecvTs >= windowStartTs && c.gwRecvTs <= windowEndTs);
  }, 5200);
}

function upsertTurnSummary(runId: string, init: Partial<TurnDiagnosticSummary>): TurnDiagnosticSummary {
  let cur = recentTurnSummaries.get(runId);
  if (!cur) {
    cur = {
      runId,
      turnId: init.turnId ?? "",
      startedTs: init.startedTs ?? Date.now(),
      appMode: init.appMode,
      requestedRenderMode: init.requestedRenderMode,
      avatarBindStateAtStart: init.avatarBindStateAtStart ?? avatarClient.info.bindState ?? "idle",
      avatarId: init.avatarId ?? avatarClient.info.desiredAvatarId ?? null,
      avatarImageHash: init.avatarImageHash ?? avatarClient.info.desiredImageHash ?? null,
      boundAvatarImageHashAtStart: init.boundAvatarImageHashAtStart ?? avatarClient.info.boundImageHash ?? null,
      hasVideoInput: init.hasVideoInput ?? false,
      videoSceneVersion: init.videoSceneVersion ?? null,
      videoFrameHash: init.videoFrameHash ?? null,
      mode: init.mode ?? "voice-direct",
      gpuChunks: 0,
      directChunks: 0,
      fallbackAtTs: null,
      fallbackReason: null,
      lastSpeechStoppedTs: init.lastSpeechStoppedTs ?? null,
      responseCreatedTs: init.responseCreatedTs ?? null,
      responseAudioStartedTs: init.responseAudioStartedTs ?? null,
      firstMossAudioTs: null,
      firstPacketWaitMs: null,
      maxUpstreamPacketGapMs: null,
      firstGwForwardTs: null,
      firstGpuChunkTs: null,
    };
    recentTurnSummaries.set(runId, cur);
    if (recentTurnSummaries.size > 100) {
      const oldest = recentTurnSummaries.keys().next().value;
      if (oldest) recentTurnSummaries.delete(oldest);
    }
  } else {
    Object.assign(cur, init);
  }
  return cur;
}

function broadcastJson(msg: ServerControlMessage): void {
  const payload = JSON.stringify(msg);
  for (const c of connectedClients) {
    if (c.readyState === WebSocket.OPEN) c.send(payload);
  }
}

function sendJson(ws: WebSocket, msg: ServerControlMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

avatarClient.on("status", (info) => {
  if (!info.connected) cachedIdleLoopPacket = null;
  broadcastJson({ type: "avatar.status", info });
  // Only bootstrap DEFAULT_AVATAR when user hasn't already selected/uploaded a character!
  // If user selected/uploaded while offline, avatarClient.handleJson("ready") auto-binds their portrait.
  if (info.connected && !avatarClient.hasDesiredAvatar && info.bindState === "idle") {
    const b64 = readAssetBase64ForGpu(DEFAULT_AVATAR);
    if (b64) {
      avatarClient.setDesiredAvatar(DEFAULT_AVATAR, b64, info.modelType);
    }
  }
});

avatarClient.on("log", (level: "info" | "warn" | "error", message: string) => {
  broadcastJson({ type: "log", level, source: "avatar", message, ts: Date.now() });
});

avatarClient.on("rtt", (rttMs: number) => {
  broadcastJson({ type: "telemetry", data: { avatarRttMs: rttMs } });
});

avatarClient.on("idle_loop", (buf: Uint8Array) => {
  cachedIdleLoopPacket = buf;
  for (const c of connectedClients) {
    if (c.readyState === WebSocket.OPEN) c.send(buf);
  }
});

avatarClient.on("interrupted", (info: { flushMs: number }) => {
  broadcastJson({ type: "telemetry", data: { interruptFlushMs: info.flushMs } });
});

// Single global diagnostics recorder: prevents 2x duplication when multiple browser tabs connect!
avatarClient.on("video_chunk", (buf: Uint8Array, meta: AvatarVideoChunkMeta) => {
  const nowTs = Date.now();
  const prevTs = globalLastChunkRecvTsByRun.get(meta.runId);
  const interChunkGapMs = prevTs !== undefined ? nowTs - prevTs : null;
  globalLastChunkRecvTsByRun.set(meta.runId, nowTs);
  if (globalLastChunkRecvTsByRun.size > 100) {
    const oldest = globalLastChunkRecvTsByRun.keys().next().value;
    if (oldest) globalLastChunkRecvTsByRun.delete(oldest);
  }

  const summary = recentTurnSummaries.get(meta.runId);
  if (summary) {
    summary.gpuChunks += 1;
    if (summary.firstGpuChunkTs === null) summary.firstGpuChunkTs = nowTs;
  }

  recordChunkTrace({
    gwRecvTs: nowTs,
    runId: meta.runId,
    turnId: meta.turnId,
    chunkSeq: meta.chunkSeq,
    isFinal: Boolean(meta.isFinal),
    isTail: Boolean(meta.isTail),
    inferMs: meta.inferMs,
    encodeMs: meta.encodeMs,
    rtf: meta.rtf,
    payloadBytes: meta.payloadBytes ?? buf.byteLength,
    interChunkGapMs,
    mossAudioFirstTs: globalMossFirstAudioTsByRun.get(meta.runId) ?? null,
    gwFirstSendTs: meta.gwFirstSendTs,
    firstAudioRecvTs: meta.firstAudioRecvTs,
    lastAudioRecvTs: meta.lastAudioRecvTs,
    sliceReadyTs: meta.sliceReadyTs,
    gpuStartTs: meta.gpuStartTs,
    gpuEndTs: meta.gpuEndTs,
  });
});

avatarClient.on(
  "chunk_sent",
  (info: {
    runId: string;
    chunkSeq: number;
    sendEnqueueTs?: number;
    sendStartTs?: number;
    sendDoneTs?: number;
  }) => {
    for (let i = recentChunkTraces.length - 1; i >= 0; i--) {
      const tr = recentChunkTraces[i];
      if (tr.runId === info.runId && tr.chunkSeq === info.chunkSeq) {
        tr.sendEnqueueTs = info.sendEnqueueTs;
        tr.sendStartTs = info.sendStartTs;
        tr.sendDoneTs = info.sendDoneTs;
        break;
      }
    }
  }
);

avatarClient.connect();

// HTTP Server (Health, Assets, Avatars list, Live Danmaku Webhook, Diagnostics)
const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);

  if (urlObj.pathname === "/api/live/status" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        liveSessionActive: Boolean(getActiveMossClient()),
        liveModeActive: Boolean(getActiveLiveMossClient()),
        autoReplyDanmaku,
        idleChatterSec,
        webhookUrl: LIVE_WEBHOOK_URL,
        stats: getLiveStats(),
        viduActions: getCurrentViduActions(),
        recentDanmakuCount: recentDanmaku.length,
        recentDanmaku: recentDanmaku.slice(-20),
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/live/idle" && req.method === "POST") {
    readJsonBody(req)
      .then((body) => {
        const applied = setIdleChatterSeconds(Number(body.idleChatterSec ?? body.seconds ?? 0));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, idleChatterSec: applied, stats: getLiveStats() }));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/danmaku" && req.method === "POST") {
    readJsonBody(req)
      .then((body) => {
        const rawList: Array<Record<string, any>> = Array.isArray(body)
          ? body
          : Array.isArray(body.events)
          ? body.events
          : [body];
        const accepted: Array<{ id: string; status: string; danmakuType: DanmakuType }> = [];
        let skipped = 0;

        for (const entry of rawList) {
          if (!entry || typeof entry !== "object") continue;
          const norm = normalizeExternalDanmakuItem(entry);
          if (norm.skip) {
            skipped += 1;
            continue;
          }
          if (!norm.content.trim() && norm.danmakuType === "chat") {
            if (rawList.length === 1) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "content/text is required" }));
              return;
            }
            skipped += 1;
            continue;
          }
          const item = ingestDanmaku(
            {
              user: norm.user,
              content: norm.content,
              danmakuType: norm.danmakuType,
              gift: norm.gift,
              count: norm.count,
              source: norm.source,
              interrupt: norm.interrupt,
            },
            { allowAutoReply: norm.autoReply }
          );
          accepted.push({ id: item.id, status: item.status, danmakuType: item.danmakuType });
        }

        const first = accepted[0];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            id: first?.id ?? null,
            status: first?.status ?? (skipped > 0 ? "throttled" : "empty"),
            acceptedCount: accepted.length,
            skippedCount: skipped,
            liveSessionActive: Boolean(getActiveMossClient()),
          })
        );
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/stage/state" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        stageControl: stageControlState,
        autoReplyDanmaku,
        idleChatterSec,
        liveSessionActive: Boolean(getActiveMossClient()),
        liveModeActive: Boolean(getActiveLiveMossClient()),
        viduStatus: getCurrentViduStatus(),
        viduActions: getCurrentViduActions(),
        stats: getLiveStats(),
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/stage/control" && req.method === "POST") {
    readJsonBody(req)
      .then((body) => {
        if (typeof body.autoReplyDanmaku === "boolean") {
          autoReplyDanmaku = body.autoReplyDanmaku;
          broadcastJson({
            type: "live.config",
            autoReply: autoReplyDanmaku,
            webhookUrl: LIVE_WEBHOOK_URL,
            idleChatterSec,
          });
        }
        if (typeof body.idleChatterSec === "number") {
          setIdleChatterSeconds(body.idleChatterSec);
        }
        const next = updateStageControl({
          fit: body.fit === "fill" ? "fill" : body.fit === "9x16" ? "9x16" : undefined,
          showAiLabel: typeof body.showAiLabel === "boolean" ? body.showAiLabel : undefined,
          showHud: typeof body.showHud === "boolean" ? body.showHud : undefined,
          presenting: typeof body.presenting === "boolean" ? body.presenting : undefined,
          lastCommand:
            body.command === "hangup" || body.command === "resubscribe" || body.command === "sync"
              ? body.command
              : undefined,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, stageControl: next, autoReplyDanmaku, idleChatterSec }));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/douyin/snippet" && req.method === "GET") {
    try {
      const scriptPath = path.join(REPO_ROOT, "scripts", "douyin-danmaku-bridge.mjs");
      const snippet = execFileSync(
        process.execPath,
        [scriptPath, "--browser-snippet", "--gateway", `http://127.0.0.1:${PORT}`],
        { encoding: "utf-8", timeout: 4000 }
      );
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(snippet);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
    return;
  }

  if (urlObj.pathname === "/api/rtmp/config" && req.method === "GET") {
    const ffmpeg = detectFfmpegCapabilities();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        hasEnvRtmp: isValidRtmpUrl(ENV_LIVE_RTMP_URL),
        maskedEnvUrl: ENV_LIVE_RTMP_URL ? maskRtmpUrl(ENV_LIVE_RTMP_URL) : "",
        ffmpeg,
        relay: localRtmpRelay.status,
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/rtmp/probe" && req.method === "POST") {
    readJsonBody(req)
      .then(async (body) => {
        const target = resolveRequestedRtmpUrl({
          url: typeof body.url === "string" ? body.url : undefined,
          server: typeof body.server === "string" ? body.server : undefined,
          key: typeof body.key === "string" ? body.key : undefined,
          useEnv: Boolean(body.useEnv),
        });
        const result = await probeRtmpEndpoint(target);
        res.writeHead(result.ok ? 200 : 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/rtmp/stop" && req.method === "POST") {
    localRtmpRelay
      .stop("http_stop")
      .then(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, relay: localRtmpRelay.status }));
      })
      .catch((err) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if ((urlObj.pathname === "/api/live/speak" || urlObj.pathname === "/api/live/instruct") && req.method === "POST") {
    readJsonBody(req)
      .then((body) => {
        const client = getActiveMossClient();
        if (!client) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "No active MOSS-Live session" }));
          return;
        }
        const isSpeak = urlObj.pathname === "/api/live/speak";
        const text = String(isSpeak ? body.speech || body.text || "" : body.instructions || body.text || "").trim();
        if (!text) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: isSpeak ? "speech is required" : "instructions is required" }));
          return;
        }
        const eventId = client.createResponse(
          isSpeak
            ? { speech: text, interrupt: Boolean(body.interrupt), eventId: body.eventId }
            : { instructions: text, interrupt: Boolean(body.interrupt), eventId: body.eventId }
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, eventId }));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/live/cancel" && req.method === "POST") {
    readJsonBody(req)
      .then((body) => {
        const client = getActiveMossClient();
        if (!client) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "No active MOSS-Live session" }));
          return;
        }
        client.cancelResponse({
          runId: body.runId ? String(body.runId) : undefined,
          eventId: body.eventId ? String(body.eventId) : undefined,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/moss/voices" && req.method === "GET") {
    const allCurated = [...customDesignedVoices, ...CURATED_MOSS_VOICES];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        canDesign: Boolean(MOSS_API_KEY),
        defaultVoice: DEFAULT_VOICE,
        voices: allCurated,
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/moss/voices/design" && req.method === "POST") {
    if (!MOSS_API_KEY) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "MOSS_API_KEY 未配置" }));
      return;
    }
    readJsonBody(req)
      .then(async (body) => {
        const instruction = String(body.instruction || "").trim();
        const name = String(body.name || "定制女声").trim().slice(0, 24) || "定制女声";
        const sampleText =
          String(body.input || body.sampleText || "").trim() ||
          "晚上好呀，欢迎来到我的直播间，今晚想听我聊点什么呢？";
        if (!instruction) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "instruction 声音风格描述不能为空" }));
          return;
        }
        const gen = await mossApiRequestJson<{
          voice_id?: string;
          audio_url?: string;
          url?: string;
          data?: { voice_id?: string; url?: string; audio_url?: string };
        }>("POST", "/v1/audio/voice/generations", {
          model: "moss-voice-design-2.0",
          input: sampleText.slice(0, 200),
          instruction: instruction.slice(0, 400),
          delivery_method: "url",
          response_format: "mp3",
          sample_rate: 48000,
          create_voice: true,
        });
        const voiceId = gen.voice_id || gen.data?.voice_id || "";
        const previewUrl = gen.url || gen.audio_url || gen.data?.url || gen.data?.audio_url || "";
        if (!voiceId) {
          throw new Error("音色生成未返回 voice_id，请检查描述后重试");
        }
        const created: CuratedMossVoice = {
          id: voiceId,
          name,
          label: `✨ ${name} · AI定制女声`,
          gender: "female",
          category: "AI 定制",
          style: instruction.slice(0, 48),
          previewUrl: previewUrl || undefined,
          custom: true,
        };
        customDesignedVoices.unshift(created);
        if (customDesignedVoices.length > 20) customDesignedVoices.length = 20;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, voice: created, previewUrl }));
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/prewarm-avatar" && req.method === "POST") {
    if (!viduApi.hasKey) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, skipped: true, reason: "VIDU_API_KEY not configured" }));
      return;
    }
    readJsonBody(req, 8 * 1024 * 1024)
      .then(async (body) => {
        const avatarId = String(body.avatarId || DEFAULT_AVATAR);
        let buf: Buffer | undefined;
        let mime = "image/jpeg";
        let cacheKey: string | undefined;
        if (body.customAvatarBase64) {
          const raw = Buffer.from(String(body.customAvatarBase64), "base64");
          const compressed = compressBufferForGpu(raw, avatarId);
          buf = compressed;
          mime = compressed !== raw ? "image/jpeg" : "image/png";
          cacheKey = `custom:${avatarId}:${compressed.byteLength}:${compressed.subarray(0, 16).toString("hex")}`;
        } else {
          const asset = readAssetBufferForVidu(avatarId);
          if (asset) {
            buf = asset.buf;
            mime = asset.mime;
            cacheKey = asset.cacheKey;
          }
        }
        if (!buf) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Avatar asset not found" }));
          return;
        }
        const alreadyCached = viduApi.isImageCached(cacheKey);
        const uri = await viduApi.uploadImageBytes(buf, mime, cacheKey);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, cached: alreadyCached, avatarId, uriReady: Boolean(uri) }));
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/status" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        hasViduKey: viduApi.hasKey,
        defaultViduModel: DEFAULT_VIDU_MODEL,
        session: getCurrentViduStatus(),
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/vidu/credits" && req.method === "GET") {
    if (!viduApi.hasKey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "VIDU_API_KEY not configured" }));
      return;
    }
    const forceRefresh = urlObj.searchParams.get("refresh") === "1";
    viduApi
      .getCredits(forceRefresh)
      .then((credits) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, credits }));
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/avatars" && req.method === "GET") {
    if (!viduApi.hasKey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "VIDU_API_KEY not configured" }));
      return;
    }
    const forceRefresh = urlObj.searchParams.get("refresh") === "1";
    viduApi
      .listAvatars(forceRefresh)
      .then((items) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, avatars: items }));
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname.startsWith("/api/vidu/avatar-image/") && req.method === "GET") {
    if (!viduApi.hasKey) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "VIDU_API_KEY not configured" }));
      return;
    }
    const avatarId = decodeURIComponent(urlObj.pathname.slice("/api/vidu/avatar-image/".length)).replace(/\/+$/, "");
    viduApi
      .fetchAvatarImage(avatarId)
      .then(({ buf, contentType }) => {
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Disposition": "inline",
          "Cache-Control": "public, max-age=3600",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(buf);
      })
      .catch((err) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/action" && req.method === "POST") {
    readJsonBody(req)
      .then((body) => {
        const text = String(body.text || body.action || "").trim();
        const priority = body.priority === "high" ? "high" : "normal";
        const vidu = getActiveViduSession();
        if (!vidu) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "No active Vidu session" }));
          return;
        }
        if (!text) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "text is required" }));
          return;
        }
        if (vidu.sendActionText(text, { priority, source: "http" })) {
          liveStats.totalActions += 1;
          broadcastLiveStats();
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, actions: vidu.actionQueueState }));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/action/cancel-queued" && req.method === "POST") {
    const vidu = getActiveViduSession();
    if (!vidu) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "No active Vidu session" }));
      return;
    }
    const cancelledCount = vidu.cancelQueuedActions();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, cancelledCount, actions: vidu.actionQueueState }));
    return;
  }

  if (urlObj.pathname === "/api/vidu/interrupt" && req.method === "POST") {
    const vidu = getActiveViduSession();
    if (!vidu) {
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "No active Vidu session" }));
      return;
    }
    const { playedMs, sentSignal } = vidu.interrupt();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, playedMs, sentSignal }));
    return;
  }

  if (urlObj.pathname === "/api/vidu/recheck" && req.method === "POST") {
    readJsonBody(req)
      .then(async (body) => {
        const reqLiveId = body.liveId ? String(body.liveId) : "";
        const target =
          (reqLiveId && unconfirmedViduSessions.get(reqLiveId)) ||
          Array.from(unconfirmedViduSessions.values()).pop() ||
          Array.from(activeViduSessions.values()).pop();
        if (!target) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, confirmed: true, status: "none", session: getCurrentViduStatus() }));
          return;
        }
        const result = await target.recheckStopStatus(reqLiveId || undefined);
        if (result.confirmed && target.status.lastLiveId) {
          unconfirmedViduSessions.delete(target.status.lastLiveId);
        }
        // Broadcast only if session.on("status") didn't already broadcast this exact state (dedup double idle!)
        broadcastViduStatus(target.status);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...result, session: target.status }));
      })
      .catch((err) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/vidu/stop" && req.method === "POST") {
    const sessions = [
      ...Array.from(activeViduSessions.values()),
      ...Array.from(unconfirmedViduSessions.values()),
    ];
    Promise.allSettled(sessions.map((s) => s.stop("http_manual_stop")))
      .then(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, session: getCurrentViduStatus() }));
      })
      .catch((err) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
    return;
  }

  if (urlObj.pathname === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        hasMossKey: Boolean(MOSS_API_KEY),
        hasViduKey: viduApi.hasKey,
        defaultModel: DEFAULT_MODEL,
        defaultViduModel: DEFAULT_VIDU_MODEL,
        connectedTabs: connectedClients.size,
        avatarServer: avatarClient.info,
        avatarDiag: avatarClient.diagnosticsMeta,
        viduStatus: getCurrentViduStatus(),
        hasEnvRtmp: isValidRtmpUrl(ENV_LIVE_RTMP_URL),
        maskedEnvRtmpUrl: ENV_LIVE_RTMP_URL ? maskRtmpUrl(ENV_LIVE_RTMP_URL) : "",
        rtmpRelay: localRtmpRelay.status,
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/diagnostics") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ts: Date.now(),
        connectedTabs: connectedClients.size,
        avatarServer: avatarClient.info,
        avatarDiag: avatarClient.diagnosticsMeta,
        viduStatus: getCurrentViduStatus(),
        chunkCount: recentChunkTraces.length,
        turns: Array.from(recentTurnSummaries.values()),
        chunks: recentChunkTraces,
        upstreamAudio: recentUpstreamAudio,
        ackTraces: recentAckTraces,
        mossTraces: recentMossTraces,
        videoSceneEvents: recentVideoSceneEvents,
        underrunWindows: recentUnderrunWindows,
      })
    );
    return;
  }

  if (urlObj.pathname === "/api/avatars") {
    res.writeHead(200, { "Content-Type": "application/json" });
    const files = listAvatarFiles();
    res.end(
      JSON.stringify({
        defaultAvatar: DEFAULT_AVATAR,
        avatars: files.map((name) => {
          const meta = getAvatarLabel(name);
          return {
            id: name,
            label: meta.label,
            subtitle: meta.subtitle,
            personaKey: meta.personaKey ?? null,
            url: `/assets/${encodeURIComponent(name)}`,
            idleVideoUrl: findIdleVideoForAvatar(name),
          };
        }),
      })
    );
    return;
  }

  if (urlObj.pathname.startsWith("/assets/")) {
    const filename = path.basename(decodeURIComponent(urlObj.pathname.slice("/assets/".length)));
    const full = path.join(ASSETS_DIR, filename);
    if (!fs.existsSync(full)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const stat = fs.statSync(full);
    const mime = guessMime(filename);
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      const start = m && m[1] ? parseInt(m[1], 10) : 0;
      const end = m && m[2] ? Math.min(stat.size - 1, parseInt(m[2], 10)) : stat.size - 1;
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": end - start + 1,
        "Content-Type": mime,
      });
      fs.createReadStream(full, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": stat.size,
      "Accept-Ranges": "bytes",
      "Cache-Control": "public, max-age=3600",
    });
    fs.createReadStream(full).pipe(res);
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

const wss = new WebSocketServer({ noServer: true });
const rtmpWss = new WebSocketServer({ noServer: true });
const dycastWss = new WebSocketServer({ noServer: true });
const filterDycastDelivery = createDycastDeliveryFilter();

server.on("upgrade", (req, socket, head) => {
  const pathname = new URL(req.url || "/", `http://127.0.0.1:${PORT}`).pathname;
  if (pathname === "/ws") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
    return;
  }
  if (pathname === "/ws/rtmp-relay") {
    rtmpWss.handleUpgrade(req, socket, head, (ws) => {
      rtmpWss.emit("connection", ws, req);
    });
    return;
  }
  if (pathname === "/ws/dycast" || pathname === "/ws/danmaku") {
    dycastWss.handleUpgrade(req, socket, head, (ws) => {
      dycastWss.emit("connection", ws, req);
    });
    return;
  }
  socket.destroy();
});

// Native dycast / Douyin danmaku WebSocket receiver (dycast acts as WS client pushing DyMessage[] arrays)
dycastWss.on("connection", (ws) => {
  broadcastJson({
    type: "log",
    level: "info",
    source: "gateway",
    message: "✓ dycast / 外部弹幕 WebSocket 已直连到 /ws/dycast",
    ts: Date.now(),
  });
  ws.on("message", (data) => {
    try {
      const text = Buffer.isBuffer(data) ? data.toString("utf-8") : String(data);
      const parsed = JSON.parse(text);
      const list: Array<Record<string, any>> = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.events)
        ? parsed.events
        : Array.isArray(parsed?.messages)
        ? parsed.messages
        : [parsed];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        const norm = normalizeExternalDanmakuItem({ ...entry, source: entry.source || "dycast" });
        if (norm.skip) continue;
        if (!norm.content.trim() && norm.danmakuType === "chat") continue;
        const delivery = filterDycastDelivery(entry, norm.danmakuType === "gift", norm.count);
        if (!delivery) continue;
        ingestDanmaku(
          {
            user: norm.user,
            content: norm.content,
            danmakuType: norm.danmakuType,
            gift: norm.gift,
            count: delivery.count,
            source: norm.source,
            interrupt: norm.interrupt,
          },
          { allowAutoReply: norm.autoReply }
        );
      }
    } catch {
      // Ignore non-JSON heartbeat/ping frames
    }
  });
  ws.on("close", () => {
    broadcastJson({
      type: "log",
      level: "warn",
      source: "gateway",
      message: "dycast / 外部弹幕 WebSocket 已断开",
      ts: Date.now(),
    });
  });
});

rtmpWss.on("connection", (ws) => {
  const onStatus = (status: ReturnType<LocalRtmpRelay["status"]["valueOf"]> | any) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "rtmp.status", status }));
    }
  };
  const onLog = (level: "info" | "warn" | "error", message: string) => {
    broadcastJson({ type: "log", level, source: "gateway", message, ts: Date.now() });
  };
  localRtmpRelay.on("status", onStatus);
  localRtmpRelay.on("log", onLog);
  onStatus(localRtmpRelay.status);

  ws.on("message", async (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      localRtmpRelay.writeChunk(buf);
      return;
    }
    try {
      const msg = JSON.parse(data.toString("utf-8"));
      if (msg.type === "start") {
        const targetUrl = resolveRequestedRtmpUrl({
          url: typeof msg.url === "string" ? msg.url : undefined,
          server: typeof msg.server === "string" ? msg.server : undefined,
          key: typeof msg.key === "string" ? msg.key : undefined,
          useEnv: Boolean(msg.useEnv),
        });
        if (!isValidRtmpUrl(targetUrl)) {
          onStatus({
            phase: "error",
            uptimeSec: 0,
            bytesIn: 0,
            lastError: "推流地址未配置或格式错误（需 rtmp:// 或 rtmps://）",
            message: "推流地址无效",
          });
          return;
        }
        await localRtmpRelay.start({
          rtmpUrl: targetUrl,
          fps: Number(msg.fps) || 30,
          videoBitrateKbps: Number(msg.videoBitrateKbps) || 3500,
          audioBitrateKbps: Number(msg.audioBitrateKbps) || 128,
        });
        broadcastJson({
          type: "log",
          level: "info",
          source: "gateway",
          message: `📡 已启动本机 FFmpeg RTMP 推流 → ${maskRtmpUrl(targetUrl)}`,
          ts: Date.now(),
        });
      } else if (msg.type === "stop") {
        await localRtmpRelay.stop("client_stop");
      }
    } catch (err) {
      onStatus({
        phase: "error",
        uptimeSec: 0,
        bytesIn: 0,
        lastError: String(err),
        message: `RTMP 推流控制错误：${String(err)}`,
      });
    }
  });

  ws.on("close", () => {
    localRtmpRelay.off("status", onStatus);
    localRtmpRelay.off("log", onLog);
    if (localRtmpRelay.isActive) {
      void localRtmpRelay.stop("ws_closed");
    }
  });
});

wss.on("connection", (ws) => {
  connectedClients.add(ws);
  let moss: MossLiveClient | null = null;
  let vidu: ViduRealtimeSession | null = null;
  let sessionAppMode: "1v1" | "live" = "1v1";
  let renderMode: RenderMode = "avatar";
  let playbackMode: "client" | "server" = "client";
  let activeVideoSources = new Set<string>();
  let lastSpeechStoppedTs: number | null = null;
  let browserQueuedMs = 0;
  let unconfirmedForwardedMs = 0;
  const ownedRuns = new Set<string>();
  const activeTurnRunIds = new Map<string, string>(); // runId -> turnId (strictly active runs in THIS session!)
  const cancelledRuns = new Set<string>();
  const interruptedRuns = new Set<string>();
  const turnLockedToDirectRuns = new Set<string>();
  const completedMossRuns = new Set<string>();
  const stoppedMossRuns = new Set<string>();
  const directChunksByRun = new Map<string, number>();
  const avatarAudioChunksByRun = new Map<string, number>();
  const avatarVideoChunksByRun = new Map<string, number>();
  const avatarEndedRuns = new Map<string, string>();
  const renderCompleteSentRuns = new Set<string>();
  const localLastChunkRecvTsByRun = new Map<string, number>();
  const ackedMossChunksByRun = new Map<string, Set<string>>();
  const upstreamAudioDoneRuns = new Set<string>();
  const gpuInFlightMsByRun = new Map<string, number>();
  const pendingUpstreamAcksByRun = new Map<
    string,
    Array<{ turnId: string; chunkId: string; durationMs: number }>
  >();
  // Sample-exact unconfirmed GPU PCM buffer: guarantees 0 swallowed words & 0 duplicate samples on mid-turn GPU drop!
  const unconfirmedGpuPcmByRun = new Map<
    string,
    Array<{
      runId: string;
      turnId: string;
      chunkId: string;
      startSample16k: number;
      endSample16k: number;
      pcm16k: Uint8Array;
    }>
  >();
  const gpuSentSamples16kByRun = new Map<string, number>();
  const gpuDeliveredSamples16kByRun = new Map<string, number>();
  const runAvatarEpoch = new Map<string, number>();

  const resetSessionRunState = () => {
    browserQueuedMs = 0;
    unconfirmedForwardedMs = 0;
    ownedRuns.clear();
    activeTurnRunIds.clear();
    cancelledRuns.clear();
    interruptedRuns.clear();
    turnLockedToDirectRuns.clear();
    completedMossRuns.clear();
    stoppedMossRuns.clear();
    directChunksByRun.clear();
    avatarAudioChunksByRun.clear();
    avatarVideoChunksByRun.clear();
    avatarEndedRuns.clear();
    renderCompleteSentRuns.clear();
    localLastChunkRecvTsByRun.clear();
    ackedMossChunksByRun.clear();
    upstreamAudioDoneRuns.clear();
    gpuInFlightMsByRun.clear();
    pendingUpstreamAcksByRun.clear();
    unconfirmedGpuPcmByRun.clear();
    gpuSentSamples16kByRun.clear();
    gpuDeliveredSamples16kByRun.clear();
    runAvatarEpoch.clear();
  };

  const getExactGpuInFlightMs = (rid: string): number => {
    const sent = gpuSentSamples16kByRun.get(rid);
    const delivered = gpuDeliveredSamples16kByRun.get(rid) ?? 0;
    if (sent !== undefined) {
      return Math.max(0, (sent - delivered) / 16);
    }
    return gpuInFlightMsByRun.get(rid) ?? 0;
  };

  const getTotalPipelineBufferedMs = (runId?: string): number => {
    let inFlight = 0;
    if (runId) {
      inFlight = getExactGpuInFlightMs(runId);
    } else {
      for (const rid of activeTurnRunIds.keys()) inFlight += getExactGpuInFlightMs(rid);
    }
    return browserQueuedMs + unconfirmedForwardedMs + inFlight;
  };

  const sendMossChunkAck = (
    runId: string,
    turnId: string,
    chunkId: string,
    source: "pre-render-credit" | "credit-paced" | "vidu-paced" | "browser"
  ) => {
    if (!moss || !runId || !chunkId || cancelledRuns.has(runId)) return;
    let acked = ackedMossChunksByRun.get(runId);
    if (!acked) {
      acked = new Set<string>();
      ackedMossChunksByRun.set(runId, acked);
    }
    if (acked.has(chunkId)) return;
    acked.add(chunkId);
    moss.sendPlaybackChunkCompleted(runId, turnId, chunkId);
    recordAckTrace({
      ts: Date.now(),
      runId,
      chunkId,
      source,
      browserQueuedMs: Math.round(browserQueuedMs + unconfirmedForwardedMs),
      pipelineBufferedMs: Math.round(getTotalPipelineBufferedMs(runId)),
    });
  };

  const drainCreditAcks = (runId?: string) => {
    if (playbackMode !== "client" || renderMode !== "avatar") return;
    const keys = runId ? [runId] : Array.from(pendingUpstreamAcksByRun.keys());
    for (const rid of keys) {
      if (cancelledRuns.has(rid) || turnLockedToDirectRuns.has(rid)) {
        pendingUpstreamAcksByRun.delete(rid);
        continue;
      }
      // Once MOSS finishes generating audio for this turn, let the real browser AudioWorklet
      // ACK the remaining tail chunks and playback.completed so end-of-turn stays speaker-exact.
      if (upstreamAudioDoneRuns.has(rid)) continue;
      const list = pendingUpstreamAcksByRun.get(rid);
      if (!list || list.length === 0) continue;
      // Release ACKs proportionally to actual buffer headroom so MOSS streams smoothly at 1.0x
      // without bursting 20+ chunks at once OR starving the browser buffer!
      let releasedMs = 0;
      const baseBrowserMs = browserQueuedMs + unconfirmedForwardedMs;
      const basePipeMs = getTotalPipelineBufferedMs(rid);
      while (
        list.length > 0 &&
        baseBrowserMs + releasedMs < TARGET_BROWSER_BUFFER_MS &&
        basePipeMs + releasedMs < MAX_PIPELINE_WATERMARK_MS
      ) {
        const next = list.shift()!;
        releasedMs += Math.max(40, next.durationMs || 100);
        sendMossChunkAck(rid, next.turnId, next.chunkId, "pre-render-credit");
      }
      if (list.length === 0) pendingUpstreamAcksByRun.delete(rid);
    }
  };

  sendJson(ws, {
    type: "gateway.hello",
    hasMossKey: Boolean(MOSS_API_KEY),
    hasViduKey: viduApi.hasKey,
    defaultModel: DEFAULT_MODEL,
    defaultViduModel: DEFAULT_VIDU_MODEL,
    defaultVoice: DEFAULT_VOICE,
    defaultAvatar: DEFAULT_AVATAR,
    avatarServer: avatarClient.info,
    viduStatus: getCurrentViduStatus(),
    viduActions: getCurrentViduActions(),
    liveConfig: {
      autoReply: autoReplyDanmaku,
      webhookUrl: LIVE_WEBHOOK_URL,
      idleChatterSec,
    },
    liveStats: getLiveStats(),
  });

  if (cachedIdleLoopPacket && ws.readyState === WebSocket.OPEN) {
    ws.send(cachedIdleLoopPacket);
  }

  const resolveFallbackReason = (): string | null => {
    if (renderMode !== "avatar") return null;
    if (!avatarClient.isConnected) return "gpu_disconnected";
    if (avatarClient.info.bindState === "binding") return "avatar_binding";
    if (avatarClient.info.bindState === "error") return "avatar_bind_error";
    if (!avatarClient.isReadyForDesiredAvatar) return "avatar_hash_mismatch";
    return null;
  };

  const resolveEffectiveMode = (runId?: string): EffectiveTurnMode => {
    if (renderMode === "voice") return "voice-direct";
    if (renderMode === "vidu") return vidu?.isLive ? "vidu-rtc" : "voice-fallback";
    if ((runId && turnLockedToDirectRuns.has(runId)) || !avatarClient.isReadyForDesiredAvatar) {
      return "voice-fallback";
    }
    return avatarClient.info.backend.includes("mock") ? "avatar-mock" : "avatar-gpu";
  };

  const sendMossPlaybackCompletedOnce = (runId: string, turnId: string) => {
    if (!moss || !runId || completedMossRuns.has(runId) || stoppedMossRuns.has(runId)) return;
    completedMossRuns.add(runId);
    activeTurnRunIds.delete(runId);
    pendingUpstreamAcksByRun.delete(runId);
    gpuInFlightMsByRun.delete(runId);
    unconfirmedGpuPcmByRun.delete(runId);
    gpuSentSamples16kByRun.delete(runId);
    gpuDeliveredSamples16kByRun.delete(runId);
    runAvatarEpoch.delete(runId);
    moss.sendPlaybackCompleted(runId, turnId);
  };

  const sendMossPlaybackStoppedOnce = (runId: string, turnId: string, playedAudioMs: number) => {
    if (!moss || !runId || stoppedMossRuns.has(runId) || completedMossRuns.has(runId)) return;
    stoppedMossRuns.add(runId);
    activeTurnRunIds.delete(runId);
    pendingUpstreamAcksByRun.delete(runId);
    gpuInFlightMsByRun.delete(runId);
    unconfirmedGpuPcmByRun.delete(runId);
    gpuSentSamples16kByRun.delete(runId);
    gpuDeliveredSamples16kByRun.delete(runId);
    runAvatarEpoch.delete(runId);
    moss.sendPlaybackStopped(runId, turnId, playedAudioMs);
  };

  const stopViduIfActive = async (reason = "client_hangup") => {
    if (!vidu) return;
    const cur = vidu;
    await cur.stop(reason);
    if (cur.status.phase === "unconfirmed" && cur.status.liveId) {
      unconfirmedViduSessions.set(cur.status.liveId, cur);
    } else if (cur.status.lastLiveId) {
      unconfirmedViduSessions.delete(cur.status.lastLiveId);
    }
    if (vidu === cur && cur.status.phase !== "creating" && cur.status.phase !== "stopping") {
      vidu = null;
      activeViduSessions.delete(ws);
    }
  };

  const notifyRenderComplete = (runId: string, turnId: string, totalChunks: number) => {
    if (cancelledRuns.has(runId) || renderCompleteSentRuns.has(runId)) return;
    renderCompleteSentRuns.add(runId);
    avatarEndedRuns.delete(runId);
    unconfirmedGpuPcmByRun.delete(runId);
    sendJson(ws, {
      type: "response.audio.done",
      runId,
      turnId,
      totalChunks,
      renderComplete: true,
    });
  };

  // Sample-exact recovery: flushes EVERY undelivered 16kHz PCM sample still queued in GPU RAM
  // straight to the browser as DIRECT_AUDIO_CHUNK (0 swallowed words, 0 duplicate audio, 0 playback_timeout!)
  const degradeRunToDirectWithPcmRecovery = (
    runId: string,
    turnId: string,
    reason: string,
    dropTs: number
  ) => {
    if (
      !activeTurnRunIds.has(runId) ||
      cancelledRuns.has(runId) ||
      completedMossRuns.has(runId) ||
      stoppedMossRuns.has(runId)
    ) {
      return;
    }
    turnLockedToDirectRuns.add(runId);
    gpuInFlightMsByRun.set(runId, 0);
    pendingUpstreamAcksByRun.delete(runId);

    const deliveredSamples = gpuDeliveredSamples16kByRun.get(runId) ?? 0;
    const buffered = unconfirmedGpuPcmByRun.get(runId) ?? [];
    unconfirmedGpuPcmByRun.delete(runId);

    let recoveredCount = 0;
    let recoveredSamples = 0;
    for (const item of buffered) {
      if (item.endSample16k <= deliveredSamples) continue; // 100% already delivered in a GPU video chunk!
      const trimSamples = Math.max(0, deliveredSamples - item.startSample16k);
      const pcmSlice = trimSamples > 0 ? item.pcm16k.subarray(trimSamples * 2) : item.pcm16k;
      if (pcmSlice.byteLength < 2) continue;
      const sliceSamples = pcmSlice.byteLength >> 1;
      const directCount = (directChunksByRun.get(runId) ?? 0) + 1;
      directChunksByRun.set(runId, directCount);
      recoveredCount += 1;
      recoveredSamples += sliceSamples;
      const pkt = encodeDirectAudioPacket(
        {
          runId: item.runId,
          turnId: item.turnId || turnId,
          chunkId: item.chunkId,
          sampleRate: 16000,
          durationMs: (sliceSamples / 16000) * 1000,
        },
        pcmSlice
      );
      if (ws.readyState === WebSocket.OPEN) ws.send(pkt);
    }

    const recoveredMs = Math.round((recoveredSamples / 16000) * 1000);
    const totalDirect = directChunksByRun.get(runId) ?? 0;
    const totalGpu = avatarVideoChunksByRun.get(runId) ?? 0;
    const summary = recentTurnSummaries.get(runId);
    if (summary) {
      if (summary.mode !== "voice-fallback") {
        summary.mode = "voice-fallback";
        summary.fallbackAtTs = dropTs;
        summary.fallbackReason = reason;
      }
      summary.directChunks = totalDirect;
      if (recoveredCount > 0) {
        summary.recoveredDirectChunks = (summary.recoveredDirectChunks ?? 0) + recoveredCount;
        summary.recoveredAudioMs = (summary.recoveredAudioMs ?? 0) + recoveredMs;
      }
    }

    sendJson(ws, {
      type: "telemetry",
      data: {
        activeTurnMode: "voice-fallback",
        activeTurnGpuChunks: totalGpu,
        activeTurnFallbackReason: reason,
        activeTurnFallbackAtTs: dropTs,
      },
    });
    if (recoveredCount > 0) {
      sendJson(ws, {
        type: "log",
        level: "warn",
        source: "gateway",
        message: `⚡ 话轮 ${runId.slice(0, 8)} 降级纯语音并精准补播未交付音频 ${recoveredMs}ms (${recoveredCount} 包，原因：${reason})`,
        ts: dropTs,
      });
    }

    // Only emit renderComplete AFTER all recovered PCM chunks have been sent, with exact total chunk count!
    if (upstreamAudioDoneRuns.has(runId) || avatarEndedRuns.has(runId)) {
      const resolvedTurnId = turnId || avatarEndedRuns.get(runId) || activeTurnRunIds.get(runId) || "";
      notifyRenderComplete(runId, resolvedTurnId, totalDirect + totalGpu);
    }
  };

  const onAvatarVideoChunk = (buf: Uint8Array, meta: AvatarVideoChunkMeta, chunkAvatarEpoch?: number) => {
    // Only route video chunks to the browser tab that owns this active runId, and NEVER emit stale chunks
    // after a turn has been cancelled, degraded to voice-fallback, or switched to a different character!
    if (
      !ownedRuns.has(meta.runId) ||
      !activeTurnRunIds.has(meta.runId) ||
      cancelledRuns.has(meta.runId) ||
      turnLockedToDirectRuns.has(meta.runId)
    ) {
      return;
    }
    const expectedEpoch = runAvatarEpoch.get(meta.runId);
    if (
      (expectedEpoch !== undefined && expectedEpoch !== avatarClient.currentAvatarEpoch) ||
      (chunkAvatarEpoch !== undefined && chunkAvatarEpoch !== avatarClient.currentAvatarEpoch)
    ) {
      return;
    }
    const nowTs = Date.now();
    const prevTs = localLastChunkRecvTsByRun.get(meta.runId);
    const interChunkGapMs = prevTs !== undefined ? nowTs - prevTs : null;
    localLastChunkRecvTsByRun.set(meta.runId, nowTs);

    const seenCount = (avatarVideoChunksByRun.get(meta.runId) ?? 0) + 1;
    avatarVideoChunksByRun.set(meta.runId, seenCount);

    // Advance exact 16kHz delivered sample cursor from this video packet's embedded PCM payload
    // and prune confirmed PCM from unconfirmedGpuPcmByRun!
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const metaLen = view.getUint32(1, true);
    const pcmBytesInChunk = buf.byteLength >= 9 + metaLen ? view.getUint32(5 + metaLen, true) : 0;
    const prevDelivered = gpuDeliveredSamples16kByRun.get(meta.runId) ?? 0;
    const newDelivered = prevDelivered + (pcmBytesInChunk >> 1);
    gpuDeliveredSamples16kByRun.set(meta.runId, newDelivered);
    const pendingBuf = unconfirmedGpuPcmByRun.get(meta.runId);
    if (pendingBuf && pendingBuf.length > 0) {
      let dropUntil = 0;
      while (dropUntil < pendingBuf.length && pendingBuf[dropUntil].endSample16k <= newDelivered) {
        dropUntil++;
      }
      if (dropUntil > 0) pendingBuf.splice(0, dropUntil);
    }

    const payloadBytes = meta.payloadBytes ?? buf.byteLength;
    const isTail = Boolean(meta.isTail);
    const isFinal = Boolean(meta.isFinal);
    const sliceMs = pcmBytesInChunk > 0 ? (pcmBytesInChunk / 2 / 16000) * 1000 : isTail ? 400 : avatarClient.info.sliceMs || 960;
    gpuInFlightMsByRun.set(meta.runId, Math.max(0, (gpuInFlightMsByRun.get(meta.runId) ?? 0) - sliceMs));
    unconfirmedForwardedMs += sliceMs;

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(buf);
      sendJson(ws, {
        type: "telemetry",
        data: {
          avatarInferMs: meta.inferMs,
          avatarRtf: isTail ? undefined : meta.rtf,
          avatarFps: meta.fps,
          chunkGapMs: interChunkGapMs ?? undefined,
          payloadKb: Math.round(payloadBytes / 1024),
          encodeMs: meta.encodeMs,
          isTail,
          activeTurnMode: meta.backend.includes("mock") ? "avatar-mock" : "avatar-gpu",
          activeTurnGpuChunks: seenCount,
        },
      });
    }

    if (isFinal) {
      gpuInFlightMsByRun.delete(meta.runId);
      unconfirmedGpuPcmByRun.delete(meta.runId);
      notifyRenderComplete(meta.runId, meta.turnId, (directChunksByRun.get(meta.runId) ?? 0) + seenCount);
    } else {
      drainCreditAcks(meta.runId);
    }
  };

  const onAvatarTurnDone = (info: { runId: string; turnId: string; totalChunks: number }) => {
    if (!ownedRuns.has(info.runId) || turnLockedToDirectRuns.has(info.runId)) return;
    notifyRenderComplete(
      info.runId,
      info.turnId,
      (directChunksByRun.get(info.runId) ?? 0) + (info.totalChunks || (avatarVideoChunksByRun.get(info.runId) ?? 0))
    );
  };

  const onAvatarStatusChange = (info: { connected: boolean }) => {
    if (!info.connected) {
      // Strictly operate ONLY on currently ACTIVE turns of THIS session (never overwrite historical finished runs!)
      const dropTs = Date.now();
      for (const [runId, turnId] of Array.from(activeTurnRunIds.entries())) {
        if ((avatarAudioChunksByRun.get(runId) ?? 0) > 0 && !renderCompleteSentRuns.has(runId)) {
          degradeRunToDirectWithPcmRecovery(runId, turnId, "gpu_disconnected_mid_turn", dropTs);
        }
      }
    }
  };

  avatarClient.on("video_chunk", onAvatarVideoChunk);
  avatarClient.on("turn_done", onAvatarTurnDone);
  avatarClient.on("status", onAvatarStatusChange);

  const attachMossListeners = (client: MossLiveClient) => {
    client.on("trace", (trace: MossProtocolTrace) => {
      recordMossTrace(trace);
    });
    client.on("log", (level, message) => {
      sendJson(ws, { type: "log", level, source: "moss", message, ts: Date.now() });
    });
    client.on("status", (st) => {
      sendJson(ws, { type: "moss.status", ...st });
      // Critical P0 fix: if MOSS disconnects or errors unexpectedly, auto-hangup Vidu so credits never keep burning!
      if ((st.state === "error" || st.state === "idle") && vidu && (vidu.status.phase === "live" || vidu.status.phase === "creating" || vidu.status.phase === "connecting")) {
        sendJson(ws, {
          type: "log",
          level: "warn",
          source: "gateway",
          message: `⚠ MOSS 语音会话已断开 (${st.state})，自动联动挂断微度会话并核验停表`,
          ts: Date.now(),
        });
        void stopViduIfActive(`moss_${st.state}`);
      }
    });
    client.on("media.output", (m) => {
      sendJson(ws, { type: "moss.media_output", ...m });
    });
    client.on("standby", (s) => {
      sendJson(ws, { type: "moss.standby", ...s });
    });
    client.on("speech", (active: boolean) => {
      if (!active) {
        lastSpeechStoppedTs = Date.now();
      }
      sendJson(ws, { type: "moss.speech", active });
    });
    client.on("input.completed", (ic) => {
      sendJson(ws, { type: "input.completed", ...ic });
    });
    let lastVoiceActionTag = "";
    let lastVoiceActionTs = 0;
    let lastHostAutoActionTs = 0;

    client.on("transcript.input", (t) => {
      sendJson(ws, { type: "transcript.input", ...t });
      // Voice-controlled live gestures: speak "微笑 / 点头 / 挥手 / 比心 / 点赞 / 做个..." to drive Vidu directly!
      if (renderMode === "vidu" && vidu?.isLive && t.text) {
        const cue = inferViduActionFromText(t.text, "voice");
        if (cue) {
          const now = Date.now();
          const isDup = cue.tag === lastVoiceActionTag && now - lastVoiceActionTs < 2500;
          if (!isDup) {
            lastVoiceActionTag = cue.tag;
            lastVoiceActionTs = now;
            if (vidu.sendActionText(cue.text, { priority: "high", source: "voice" })) {
              liveStats.totalActions += 1;
              broadcastLiveStats();
              sendJson(ws, {
                type: "log",
                level: "info",
                source: "avatar",
                message: `🎙 语音控动作已触发「${cue.tag}」→ ${cue.text}`,
                ts: now,
              });
            }
          }
        }
      }
    });
    client.on("transcript.output", (t) => {
      sendJson(ws, { type: "transcript.output", ...t });
      if (renderMode === "vidu" && vidu?.isLive && t.done && t.text) {
        vidu.sendOutputText(t.text);
        const now = Date.now();
        if (now - lastVoiceActionTs >= 6000 && now - lastHostAutoActionTs >= 8000) {
          const hostCue = inferViduActionFromText(t.text, "host");
          if (hostCue && !vidu.actionQueueState.active) {
            lastHostAutoActionTs = now;
            if (vidu.sendActionText(hostCue.text, { priority: "normal", source: "host" })) {
              liveStats.totalActions += 1;
              broadcastLiveStats();
            }
          }
        }
      }
    });
    client.on("response.created", (rc) => {
      if (rc.runId) {
        ownedRuns.add(rc.runId);
        const nowTs = Date.now();
        const sceneMeta = client.currentVideoSceneMeta;
        upsertTurnSummary(rc.runId, {
          turnId: rc.turnId,
          appMode: sessionAppMode,
          requestedRenderMode: renderMode,
          hasVideoInput: activeVideoSources.size > 0,
          videoSceneVersion: sceneMeta?.sceneVersion ?? null,
          videoFrameHash: sceneMeta?.frameHash ?? null,
          lastSpeechStoppedTs,
          responseCreatedTs: nowTs,
        });
      }
      sendJson(ws, { type: "response.created", ...rc });
    });
    client.on("response.cancelled", (rc) => {
      sendJson(ws, { type: "response.cancelled", ...rc });
    });
    client.on("response.started", (r) => {
      ownedRuns.add(r.runId);
      activeTurnRunIds.set(r.runId, r.turnId);
      cancelledRuns.delete(r.runId);
      interruptedRuns.delete(r.runId);
      turnLockedToDirectRuns.delete(r.runId);
      completedMossRuns.delete(r.runId);
      stoppedMossRuns.delete(r.runId);
      renderCompleteSentRuns.delete(r.runId);
      upstreamAudioDoneRuns.delete(r.runId);
      ackedMossChunksByRun.delete(r.runId);
      pendingUpstreamAcksByRun.delete(r.runId);
      gpuInFlightMsByRun.set(r.runId, 0);
      directChunksByRun.set(r.runId, 0);
      avatarAudioChunksByRun.set(r.runId, 0);
      avatarVideoChunksByRun.set(r.runId, 0);
      avatarEndedRuns.delete(r.runId);
      unconfirmedGpuPcmByRun.delete(r.runId);
      gpuSentSamples16kByRun.set(r.runId, 0);
      gpuDeliveredSamples16kByRun.set(r.runId, 0);
      runAvatarEpoch.set(r.runId, avatarClient.currentAvatarEpoch);
      localLastChunkRecvTsByRun.delete(r.runId);
      globalLastUpstreamRecvTsByRun.delete(r.runId);
      const nowTs = Date.now();
      const fbReason = resolveFallbackReason();
      if (renderMode === "avatar" && fbReason) {
        // Lock this turn to direct voice fallback (next turn resumes GPU once bound & ready!)
        turnLockedToDirectRuns.add(r.runId);
      }
      const effMode = resolveEffectiveMode(r.runId);
      const sceneMeta = client.currentVideoSceneMeta;
      upsertTurnSummary(r.runId, {
        turnId: r.turnId,
        startedTs: nowTs,
        appMode: sessionAppMode,
        requestedRenderMode: renderMode,
        avatarBindStateAtStart: avatarClient.info.bindState ?? "idle",
        avatarId: avatarClient.info.desiredAvatarId ?? null,
        avatarImageHash: avatarClient.info.desiredImageHash ?? null,
        boundAvatarImageHashAtStart: avatarClient.info.boundImageHash ?? null,
        hasVideoInput: activeVideoSources.size > 0,
        videoSceneVersion: sceneMeta?.sceneVersion ?? null,
        videoFrameHash: sceneMeta?.frameHash ?? null,
        lastSpeechStoppedTs,
        responseAudioStartedTs: nowTs,
        mode: effMode,
        fallbackAtTs: fbReason ? nowTs : null,
        fallbackReason: fbReason,
      });
      sendJson(ws, {
        type: "telemetry",
        data: {
          activeTurnMode: effMode,
          activeTurnGpuChunks: 0,
          activeTurnFallbackReason: fbReason ?? undefined,
          activeTurnFallbackAtTs: fbReason ? nowTs : undefined,
        },
      });
      sendJson(ws, { type: "response.started", ...r });
      if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
    });
    client.on("response.audio.done", (r) => {
      if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
      upstreamAudioDoneRuns.add(r.runId);
      pendingUpstreamAcksByRun.delete(r.runId);
      if (renderMode === "vidu" && vidu?.isLive) {
        vidu.markTurnAudioDone(r.runId, r.turnId);
        sendJson(ws, {
          type: "response.audio.done",
          runId: r.runId,
          turnId: r.turnId,
          renderComplete: false,
        });
        return;
      }
      const sentToAvatar = avatarAudioChunksByRun.get(r.runId) ?? 0;
      if (sentToAvatar > 0 && avatarClient.isConnected && !turnLockedToDirectRuns.has(r.runId)) {
        avatarEndedRuns.set(r.runId, r.turnId);
        avatarClient.sendEndTurn(r.runId, r.turnId);
        sendJson(ws, {
          type: "response.audio.done",
          runId: r.runId,
          turnId: r.turnId,
          renderComplete: false,
        });
      } else {
        const directCount = directChunksByRun.get(r.runId) ?? 0;
        const avatarSeen = avatarVideoChunksByRun.get(r.runId) ?? 0;
        notifyRenderComplete(r.runId, r.turnId, directCount + avatarSeen);
      }
    });
    client.on("response.interrupt", (r) => {
      const firstInterrupt = !r.runId || !interruptedRuns.has(r.runId);
      if (r.runId) {
        cancelledRuns.add(r.runId);
        interruptedRuns.add(r.runId);
        activeTurnRunIds.delete(r.runId);
      }
      avatarEndedRuns.delete(r.runId);
      upstreamAudioDoneRuns.delete(r.runId);
      pendingUpstreamAcksByRun.delete(r.runId);
      gpuInFlightMsByRun.delete(r.runId);
      unconfirmedGpuPcmByRun.delete(r.runId);
      gpuSentSamples16kByRun.delete(r.runId);
      gpuDeliveredSamples16kByRun.delete(r.runId);
      runAvatarEpoch.delete(r.runId);
      browserQueuedMs = 0;
      unconfirmedForwardedMs = 0;
      if (firstInterrupt) {
        if (renderMode === "vidu" && vidu?.isLive) {
          const { playedMs } = vidu.interrupt(r.runId);
          sendMossPlaybackStoppedOnce(r.runId, r.turnId, playedMs);
        }
        if (avatarClient.isConnected) {
          avatarClient.sendInterrupt(r.runId, r.turnId);
        }
      }
      sendJson(ws, { type: "response.interrupt", ...r });
    });
    client.on("response.ended", (r) => {
      sendJson(ws, { type: "response.ended", ...r });
    });
    client.on("session.closed", (r) => {
      sendJson(ws, { type: "session.closed", ...r });
      if (vidu && (vidu.status.phase === "live" || vidu.status.phase === "creating" || vidu.status.phase === "connecting")) {
        void stopViduIfActive("moss_session_closed");
      }
    });
    client.on("rtt", (rttMs: number) => {
      sendJson(ws, { type: "telemetry", data: { mossRttMs: rttMs } });
    });
    client.on("audio", (evt: MossAudioChunkEvent) => {
      if (cancelledRuns.has(evt.runId)) return;
      ownedRuns.add(evt.runId);
      if (!activeTurnRunIds.has(evt.runId)) activeTurnRunIds.set(evt.runId, evt.turnId);
      if (!globalMossFirstAudioTsByRun.has(evt.runId)) {
        globalMossFirstAudioTsByRun.set(evt.runId, evt.recvTs);
      }
      const prevRecvTs = globalLastUpstreamRecvTsByRun.get(evt.runId);
      const interPacketGapMs = prevRecvTs !== undefined ? evt.recvTs - prevRecvTs : null;
      globalLastUpstreamRecvTsByRun.set(evt.runId, evt.recvTs);

      const summary = upsertTurnSummary(evt.runId, { turnId: evt.turnId });
      if (summary.firstMossAudioTs === null) {
        summary.firstMossAudioTs = evt.recvTs;
        if (summary.lastSpeechStoppedTs !== null) {
          summary.firstPacketWaitMs = Math.max(0, evt.recvTs - summary.lastSpeechStoppedTs);
        }
      }
      if (interPacketGapMs !== null) {
        summary.maxUpstreamPacketGapMs =
          summary.maxUpstreamPacketGapMs === null
            ? interPacketGapMs
            : Math.max(summary.maxUpstreamPacketGapMs, interPacketGapMs);
      }

      if (renderMode === "vidu" && vidu?.isLive) {
        const pcm24k = resamplePcm16Mono(evt.pcm, evt.sampleRate, 24000);
        vidu.enqueuePcm(evt.runId, evt.turnId, evt.chunkId, pcm24k);
        recordUpstreamAudio({
          runId: evt.runId,
          chunkId: evt.chunkId,
          mossRecvTs: evt.recvTs,
          interPacketGapMs,
          gwSendAvatarTs: Date.now(),
          durationMs: Math.round(evt.durationMs),
          bytes: pcm24k.byteLength,
          route: "avatar",
        });
      } else if (
        renderMode === "avatar" &&
        !turnLockedToDirectRuns.has(evt.runId) &&
        avatarClient.isReadyForDesiredAvatar
      ) {
        avatarAudioChunksByRun.set(evt.runId, (avatarAudioChunksByRun.get(evt.runId) ?? 0) + 1);
        const pcm16k = resamplePcm16Mono(evt.pcm, evt.sampleRate, 16000);
        const startSample16k = gpuSentSamples16kByRun.get(evt.runId) ?? 0;
        const endSample16k = startSample16k + (pcm16k.byteLength >> 1);
        gpuSentSamples16kByRun.set(evt.runId, endSample16k);
        const bufList = unconfirmedGpuPcmByRun.get(evt.runId) ?? [];
        bufList.push({
          runId: evt.runId,
          turnId: evt.turnId,
          chunkId: evt.chunkId,
          startSample16k,
          endSample16k,
          pcm16k: new Uint8Array(pcm16k),
        });
        unconfirmedGpuPcmByRun.set(evt.runId, bufList);
        if (!runAvatarEpoch.has(evt.runId)) {
          runAvatarEpoch.set(evt.runId, avatarClient.currentAvatarEpoch);
        }

        const sendTs = avatarClient.sendAudioChunk(evt.runId, evt.turnId, evt.chunkId, pcm16k);
        if (summary.firstGwForwardTs === null) summary.firstGwForwardTs = sendTs;
        gpuInFlightMsByRun.set(evt.runId, (gpuInFlightMsByRun.get(evt.runId) ?? 0) + evt.durationMs);
        if (playbackMode === "client" && evt.chunkId && !upstreamAudioDoneRuns.has(evt.runId)) {
          const list = pendingUpstreamAcksByRun.get(evt.runId) ?? [];
          list.push({ turnId: evt.turnId, chunkId: evt.chunkId, durationMs: evt.durationMs });
          pendingUpstreamAcksByRun.set(evt.runId, list);
          drainCreditAcks(evt.runId);
        }
        recordUpstreamAudio({
          runId: evt.runId,
          chunkId: evt.chunkId,
          mossRecvTs: evt.recvTs,
          interPacketGapMs,
          gwSendAvatarTs: sendTs,
          durationMs: Math.round(evt.durationMs),
          bytes: pcm16k.byteLength,
          route: "avatar",
        });
      } else {
        if (renderMode === "avatar" && (unconfirmedGpuPcmByRun.get(evt.runId)?.length ?? 0) > 0) {
          degradeRunToDirectWithPcmRecovery(
            evt.runId,
            evt.turnId,
            resolveFallbackReason() || "gpu_disconnected",
            Date.now()
          );
        }
        const directCount = (directChunksByRun.get(evt.runId) ?? 0) + 1;
        directChunksByRun.set(evt.runId, directCount);
        summary.directChunks = directCount;
        if (renderMode === "avatar") {
          turnLockedToDirectRuns.add(evt.runId);
          if (summary.mode !== "voice-fallback") {
            const fbReason = resolveFallbackReason() || "gpu_disconnected";
            const fbTs = Date.now();
            summary.mode = "voice-fallback";
            summary.fallbackAtTs = fbTs;
            summary.fallbackReason = fbReason;
            sendJson(ws, {
              type: "telemetry",
              data: {
                activeTurnMode: "voice-fallback",
                activeTurnGpuChunks: summary.gpuChunks,
                activeTurnFallbackReason: fbReason,
                activeTurnFallbackAtTs: fbTs,
              },
            });
            const reasonLabel =
              fbReason === "avatar_binding"
                ? "当前角色仍在 GPU 绑定中"
                : fbReason === "avatar_bind_error"
                ? "角色绑定失败"
                : fbReason === "avatar_hash_mismatch"
                ? "GPU 角色摘要未对齐"
                : "GPU 渲染未连通";
            sendJson(ws, {
              type: "log",
              level: "warn",
              source: "gateway",
              message: `⚠ 话轮 ${evt.runId.slice(0, 8)} 已降级纯语音（${reasonLabel}，本轮 GPU 分片=${summary.gpuChunks}，将在恢复就绪后的下一话轮切回视频）`,
              ts: fbTs,
            });
          }
        }
        recordUpstreamAudio({
          runId: evt.runId,
          chunkId: evt.chunkId,
          mossRecvTs: evt.recvTs,
          interPacketGapMs,
          gwSendAvatarTs: null,
          durationMs: Math.round(evt.durationMs),
          bytes: evt.pcm.byteLength,
          route: "direct",
        });
        const pkt = encodeDirectAudioPacket(
          {
            runId: evt.runId,
            turnId: evt.turnId,
            chunkId: evt.chunkId,
            sampleRate: evt.sampleRate,
            durationMs: evt.durationMs,
          },
          evt.pcm
        );
        if (ws.readyState === WebSocket.OPEN) ws.send(pkt);
      }
    });
  };

  ws.on("message", async (raw: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(raw)
        ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        : new Uint8Array(raw as ArrayBuffer);
      const tag = buf[0];
      if (tag === BIN_TAG.MIC_AUDIO_PCM16 && moss?.isOpen) {
        moss.sendAudioPcm16(buf.subarray(1));
      } else if ((tag === BIN_TAG.VIDEO_CAMERA || tag === BIN_TAG.VIDEO_SCREEN) && moss?.isOpen) {
        moss.sendTaggedVideoPacket(buf);
      }
      return;
    }

    let msg: ClientControlMessage;
    try {
      msg = JSON.parse(raw.toString("utf8")) as ClientControlMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case "session.start": {
        if (!MOSS_API_KEY) {
          sendJson(ws, {
            type: "moss.status",
            state: "error",
            message: "MOSS_API_KEY is missing in .env",
          });
          return;
        }
        // Hard protocol boundary: ONLY explicit appMode === "live" may launch Vidu!
        // Omitting appMode (legacy clients) defaults safely to "1v1" so Vidu can never be billed accidentally.
        const requestedAppMode = msg.appMode === "live" ? "live" : "1v1";
        sessionAppMode = requestedAppMode;
        if (requestedAppMode !== "live" && msg.renderMode === "vidu") {
          renderMode = "voice";
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "⚠ 非直播间模式（或未显式声明 appMode=live）禁止启动微度 Vidu，已自动切回 MOSS-Live 1.1 纯语音直连（0 积分消耗）",
            ts: Date.now(),
          });
        } else {
          renderMode = msg.renderMode;
        }
        playbackMode = msg.config.playbackMode === "server" ? "server" : "client";
        activeVideoSources.clear();
        lastSpeechStoppedTs = null;
        resetSessionRunState();
        if (moss) {
          activeMossSessions.delete(ws);
          activeLiveMossSessions.delete(moss);
          await moss.closeGracefully();
          moss = null;
        }
        await stopViduIfActive("session_restart");

        if (renderMode === "vidu") {
          if (!viduApi.hasKey) {
            sendJson(ws, {
              type: "moss.status",
              state: "error",
              message: "VIDU_API_KEY 未配置，请先在 .env 配置后再启动微度模式",
            });
            return;
          }
          sendJson(ws, {
            type: "moss.status",
            state: "connecting",
            message: "正在初始化微度数字人渲染会话...",
          });
          const session = new ViduRealtimeSession(viduApi);
          vidu = session;
          activeViduSessions.set(ws, session);
          const monitorPcm = msg.viduPcmMonitor === true && requestedAppMode === "live";
          if (monitorPcm) {
            // Only the controller that opted in and owns this Vidu session gets the paced PCM.
            session.on("pcm_fed", (pcm: Uint8Array, sequence: number, firstOfRun: boolean) => {
              if (vidu !== session || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 64 * 1024) return;
              const packet = new Uint8Array(6 + pcm.byteLength);
              packet[0] = BIN_TAG.VIDU_MONITOR_PCM;
              packet[1] = firstOfRun ? 1 : 0;
              new DataView(packet.buffer).setUint32(2, sequence, true);
              packet.set(pcm, 6);
              ws.send(packet);
            });
            session.on("pcm_interrupted", () => {
              if (vidu === session && ws.readyState === WebSocket.OPEN) {
                ws.send(Uint8Array.of(BIN_TAG.VIDU_MONITOR_PCM, 2));
              }
            });
          }
          session.on("status", (status: ViduSessionStatus) => {
            if (
              monitorPcm &&
              vidu === session &&
              ws.readyState === WebSocket.OPEN &&
              ["stopping", "idle", "error", "unconfirmed"].includes(status.phase)
            ) {
              ws.send(Uint8Array.of(BIN_TAG.VIDU_MONITOR_PCM, 3));
            }
            if (status.phase === "unconfirmed" && status.liveId) {
              unconfirmedViduSessions.set(status.liveId, session);
            } else if (status.phase === "idle" && status.lastLiveId) {
              unconfirmedViduSessions.delete(status.lastLiveId);
            }
            broadcastViduStatus(status);
          });
          session.on("log", (level, message) => {
            sendJson(ws, { type: "log", level, source: "avatar", message, ts: Date.now() });
          });
          session.on("rtc", (payload: { liveId: string; model: string; rtc: any }) => {
            sendJson(ws, { type: "vidu.rtc", ...payload });
          });
          session.on("actions", (state: ViduActionQueueState) => {
            broadcastJson({ type: "vidu.actions", state });
          });
          session.on("chunk_fed", ({ runId, turnId, chunkId }: { runId: string; turnId: string; chunkId: string }) => {
            sendMossChunkAck(runId, turnId, chunkId, "vidu-paced");
          });
          session.on("turn_fed", ({ runId, turnId }: { runId: string; turnId: string }) => {
            if (!cancelledRuns.has(runId)) {
              sendMossPlaybackCompletedOnce(runId, turnId);
              notifyRenderComplete(runId, turnId, 0);
            }
          });
          session.on("force_hangup", () => {
            if (vidu === session) {
              vidu = null;
              activeViduSessions.delete(ws);
            }
          });

          let imageBuffer: Buffer | undefined;
          let imageMime: string | undefined;
          let imageCacheKey: string | undefined;
          if (!msg.viduConfig?.avatarId) {
            if (msg.customAvatarBase64) {
              const raw = Buffer.from(msg.customAvatarBase64, "base64");
              const compressed = compressBufferForGpu(raw, msg.avatarId || "custom.png");
              imageBuffer = compressed;
              imageMime = compressed !== raw ? "image/jpeg" : "image/png";
              imageCacheKey = `custom:${msg.avatarId || "custom.png"}:${compressed.byteLength}:${compressed.subarray(0, 16).toString("hex")}`;
            } else {
              const asset = readAssetBufferForVidu(msg.avatarId || DEFAULT_AVATAR);
              if (asset) {
                imageBuffer = asset.buf;
                imageMime = asset.mime;
                imageCacheKey = asset.cacheKey;
              }
            }
          }

          try {
            const resolvedViduRtmpUrls = (msg.viduConfig?.rtmpUrls || [])
              .map((u) => (u === "__ENV__" ? ENV_LIVE_RTMP_URL : u))
              .filter((u) => isValidRtmpUrl(u));
            await session.start({
              model: msg.viduConfig?.model || DEFAULT_VIDU_MODEL,
              resolution: msg.viduConfig?.resolution || "720p",
              avatarId: msg.viduConfig?.avatarId,
              imageBuffer,
              imageMime,
              imageCacheKey,
              persona: msg.config.prompt,
              enableActionLib: msg.viduConfig?.enableActionLib ?? true,
              actionLibraryId: msg.viduConfig?.actionLibraryId,
              enableRecording: msg.viduConfig?.enableRecording,
              rtmpUrls: resolvedViduRtmpUrls.length > 0 ? resolvedViduRtmpUrls : undefined,
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            if (vidu === session) {
              vidu = null;
              activeViduSessions.delete(ws);
            }
            if (errMsg === "VIDU_START_CANCELLED") {
              sendJson(ws, { type: "moss.status", state: "idle", message: "微度创建已取消" });
              return;
            }
            sendJson(ws, {
              type: "moss.status",
              state: "error",
              message: `微度启动失败：${errMsg}`,
            });
            return;
          }
          // Re-check if WS closed while Vidu was starting
          if (ws.readyState !== WebSocket.OPEN) {
            await stopViduIfActive("ws_closed_during_start");
            return;
          }
        } else if (renderMode === "avatar" && (msg.customAvatarBase64 || msg.avatarId)) {
          const targetAvatarId = msg.avatarId || DEFAULT_AVATAR;
          const b64 = msg.customAvatarBase64
            ? compressBase64ForGpu(msg.customAvatarBase64, targetAvatarId)
            : readAssetBase64ForGpu(targetAvatarId);
          if (b64) {
            const res = avatarClient.setDesiredAvatar(targetAvatarId, b64, avatarClient.info.modelType);
            if (res.changed) cachedIdleLoopPacket = null;
          }
        }

        moss = new MossLiveClient({
          apiKey: MOSS_API_KEY,
          wsBaseUrl: MOSS_WS_URL,
          config: msg.config,
          enableVideo: msg.enableVideo ?? true,
        });
        activeMossSessions.set(ws, moss);
        if (sessionAppMode === "live") {
          activeLiveMossSessions.add(moss);
          lastLiveActivityTs = Date.now();
        }
        attachMossListeners(moss);
        moss.connect();
        break;
      }

      case "session.stop": {
        // Trigger Vidu stop + MOSS close together so session_stop owns the single shared stop task cleanly
        resetSessionRunState();
        const viduStopTask = stopViduIfActive("session_stop");
        if (moss) {
          activeMossSessions.delete(ws);
          activeLiveMossSessions.delete(moss);
          await moss.closeGracefully();
          moss = null;
        }
        await viduStopTask;
        break;
      }

      case "vidu.action": {
        if (vidu?.isLive) {
          if (vidu.sendActionText(msg.text, { priority: msg.priority, source: "manual" })) {
            liveStats.totalActions += 1;
            broadcastLiveStats();
          }
        } else {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "avatar",
            message: "微度会话未处于实时状态，无法触发动作",
            ts: Date.now(),
          });
        }
        break;
      }

      case "vidu.action.cancel_queued": {
        if (vidu?.isLive) {
          const count = vidu.cancelQueuedActions();
          if (count === 0) {
            sendJson(ws, {
              type: "log",
              level: "info",
              source: "avatar",
              message: "当前没有排队中的后续动作（正在执行的动作不受影响）",
              ts: Date.now(),
            });
          }
        } else {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "avatar",
            message: "微度会话未处于实时状态，无排队动作可撤销",
            ts: Date.now(),
          });
        }
        break;
      }

      case "vidu.interrupt": {
        if (vidu?.isLive) {
          vidu.interrupt();
        }
        break;
      }

      case "vidu.stop": {
        await stopViduIfActive(msg.reason || "manual_vidu_stop");
        break;
      }

      case "vidu.recheck": {
        const target =
          (msg.liveId && unconfirmedViduSessions.get(msg.liveId)) ||
          vidu ||
          Array.from(unconfirmedViduSessions.values()).pop();
        if (target) {
          const res = await target.recheckStopStatus(msg.liveId);
          if (res.confirmed && target.status.lastLiveId) {
            unconfirmedViduSessions.delete(target.status.lastLiveId);
          }
          // Only notify if session.on("status") did not already emit this exact status!
          const emitted = broadcastViduStatus(target.status);
          if (!emitted && target.status.phase !== "idle") {
            sendJson(ws, { type: "vidu.status", status: target.status });
          }
        } else {
          sendJson(ws, { type: "vidu.status", status: getCurrentViduStatus() });
        }
        break;
      }

      case "session.update": {
        moss?.updateConfig(msg.config);
        break;
      }

      case "media.output.configure": {
        moss?.configureMediaOutput({
          deliveryLeadMs: msg.deliveryLeadMs,
          speed: msg.speed,
          volumeDb: msg.volumeDb,
        });
        break;
      }

      case "live.danmaku": {
        ingestDanmaku(
          {
            user: msg.user,
            content: msg.content,
            danmakuType: msg.danmakuType,
            gift: msg.gift,
            count: msg.count,
            source: msg.source || "studio",
            interrupt: msg.interrupt,
          },
          { targetClient: moss, replyNow: msg.replyNow }
        );
        break;
      }

      case "live.danmaku.config": {
        autoReplyDanmaku = Boolean(msg.autoReply);
        broadcastJson({
          type: "live.config",
          autoReply: autoReplyDanmaku,
          webhookUrl: LIVE_WEBHOOK_URL,
          idleChatterSec,
        });
        break;
      }

      case "live.idle_config": {
        setIdleChatterSeconds(Number(msg.idleChatterSec ?? 0));
        break;
      }

      case "live.speak": {
        if (!moss?.isOpen) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "请先开启 MOSS-Live 通话后再发送直播口播",
            ts: Date.now(),
          });
          break;
        }
        if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
        const evtId = moss.createResponse({
          speech: msg.speech,
          interrupt: msg.interrupt,
          eventId: msg.eventId,
        });
        sendJson(ws, {
          type: "log",
          level: "info",
          source: "gateway",
          message: `📢 已下发原样口播${msg.interrupt ? " (立即打断)" : ""}${evtId ? ` [${evtId.slice(-8)}]` : ""}`,
          ts: Date.now(),
        });
        break;
      }

      case "live.instruct": {
        if (!moss?.isOpen) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "请先开启 MOSS-Live 通话后再发送指令播报",
            ts: Date.now(),
          });
          break;
        }
        if (sessionAppMode === "live") lastLiveActivityTs = Date.now();
        const evtId = moss.createResponse({
          instructions: msg.instructions,
          interrupt: msg.interrupt,
          eventId: msg.eventId,
        });
        sendJson(ws, {
          type: "log",
          level: "info",
          source: "gateway",
          message: `🎬 已下发直播指令${msg.interrupt ? " (立即打断)" : ""}${evtId ? ` [${evtId.slice(-8)}]` : ""}`,
          ts: Date.now(),
        });
        break;
      }

      case "live.cancel": {
        if (vidu?.isLive) {
          vidu.interrupt();
        }
        if (moss?.isOpen) {
          moss.cancelResponse({ runId: msg.runId, eventId: msg.eventId });
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "gateway",
            message: "✋ 已向 MOSS 1.1 发送 response.cancel 取消播报",
            ts: Date.now(),
          });
        }
        break;
      }

      case "render.mode": {
        renderMode = msg.mode;
        sendJson(ws, {
          type: "log",
          level: "info",
          source: "gateway",
          message: `Render mode switched to: ${renderMode}`,
          ts: Date.now(),
        });
        break;
      }

      case "avatar.select": {
        const targetId = msg.avatarId || DEFAULT_AVATAR;
        const b64 = msg.imageBase64
          ? compressBase64ForGpu(msg.imageBase64, targetId)
          : readAssetBase64ForGpu(targetId);
        if (b64) {
          // ALWAYS save desiredAvatar (even when GPU is offline!) so connecting/reconnecting GPU
          // binds the user's latest selected/uploaded portrait instead of reverting to default!
          const res = avatarClient.setDesiredAvatar(
            targetId,
            b64,
            msg.modelType ?? avatarClient.info.modelType
          );
          if (res.changed) {
            cachedIdleLoopPacket = null;
            // Mid-playback character switch: interrupt old GPU run & recover its undelivered PCM
            // as direct voice so ZERO old-character video frames leak during re-binding!
            const switchTs = Date.now();
            for (const [runId, turnId] of Array.from(activeTurnRunIds.entries())) {
              if ((avatarAudioChunksByRun.get(runId) ?? 0) > 0 && !renderCompleteSentRuns.has(runId)) {
                if (avatarClient.isConnected) {
                  avatarClient.sendInterrupt(runId, turnId);
                }
                degradeRunToDirectWithPcmRecovery(runId, turnId, "avatar_switched_mid_turn", switchTs);
              }
            }
          }
        }
        break;
      }

      case "avatar.retry_bind": {
        const sent = avatarClient.retryBind();
        if (!sent) {
          sendJson(ws, {
            type: "log",
            level: "warn",
            source: "avatar",
            message: avatarClient.isConnected ? "当前无待绑定角色或正在绑定中" : "GPU 尚未连接，请先连接渲染服务",
            ts: Date.now(),
          });
        }
        break;
      }

      case "avatar.connect": {
        avatarClient.connect(msg.url);
        break;
      }

      case "mic.state": {
        moss?.setMicState(msg.enabled);
        break;
      }

      case "video.state": {
        if (msg.enabled) activeVideoSources.add(msg.source);
        else activeVideoSources.delete(msg.source);
        moss?.setVideoState(msg.source, msg.enabled);
        break;
      }

      case "video.scene_meta": {
        moss?.updateVideoSceneMeta({
          sceneVersion: msg.sceneVersion,
          frameHash: msg.frameHash,
          source: msg.source,
          ts: msg.ts,
        });
        recordVideoSceneEvent({
          ts: msg.ts || Date.now(),
          source: msg.source,
          sceneVersion: msg.sceneVersion,
          frameHash: msg.frameHash,
          changed: msg.changed,
          keyFrame: msg.keyFrame,
          refreshBurst: msg.refreshBurst,
          captureSamples16k: msg.captureSamples16k,
        });
        break;
      }

      case "diagnostics.underrun": {
        captureUnderrunWindowSnapshot({
          runId: msg.runId,
          active: msg.active,
          durationMs: msg.durationMs,
          queuedMs: msg.queuedMs,
          ts: msg.ts || Date.now(),
        });
        break;
      }

      case "playback.chunk.completed": {
        if (renderMode === "vidu") break;
        sendMossChunkAck(msg.runId, msg.turnId, msg.chunkId, "browser");
        break;
      }

      case "playback.buffer": {
        browserQueuedMs = Math.max(0, Number(msg.queuedMs || 0));
        unconfirmedForwardedMs = 0;
        drainCreditAcks(msg.runId || undefined);
        break;
      }

      case "playback.completed": {
        if (renderMode === "vidu") break;
        sendMossPlaybackCompletedOnce(msg.runId, msg.turnId);
        break;
      }

      case "playback.stopped": {
        if (renderMode === "vidu") break;
        browserQueuedMs = 0;
        unconfirmedForwardedMs = 0;
        sendMossPlaybackStoppedOnce(msg.runId, msg.turnId, msg.playedAudioMs);
        break;
      }

      case "test.mock_audio": {
        const runId = `mock-run-${Date.now()}`;
        const turnId = `mock-turn-1`;
        ownedRuns.add(runId);
        activeTurnRunIds.set(runId, turnId);
        runAvatarEpoch.set(runId, avatarClient.currentAvatarEpoch);
        const pcm = generateTestTonePcm16(msg.durationSec ?? 2.4, 16000);
        const effMode = resolveEffectiveMode();
        upsertTurnSummary(runId, {
          turnId,
          startedTs: Date.now(),
          mode: effMode,
          firstMossAudioTs: Date.now(),
        });
        sendJson(ws, { type: "response.started", runId, turnId });
        sendJson(ws, {
          type: "transcript.output",
          text: "[Pipeline Self-Test] 正在验证 16kHz 音频分块 → 渲染端 → 原图贴回锁步播放器全链路...",
          done: true,
          runId,
          turnId,
        });
        if (renderMode === "vidu" && vidu?.isLive) {
          const pcm24k = resamplePcm16Mono(pcm, 16000, 24000);
          vidu.sendOutputText("大家好，正在验证微度实时口型与音画同步链路。");
          vidu.enqueuePcm(runId, turnId, "1", pcm24k);
          vidu.markTurnAudioDone(runId, turnId);
          sendJson(ws, { type: "response.audio.done", runId, turnId, renderComplete: false });
        } else if (renderMode === "avatar" && avatarClient.isReadyForDesiredAvatar) {
          avatarEndedRuns.set(runId, turnId);
          globalMossFirstAudioTsByRun.set(runId, Date.now());
          const stepBytes = 16000 * 2 * 0.32; // 320ms chunks
          let seq = 1;
          for (let off = 0; off < pcm.byteLength; off += stepBytes) {
            const slice = pcm.subarray(off, Math.min(pcm.byteLength, off + stepBytes));
            avatarClient.sendAudioChunk(runId, turnId, String(seq++), slice);
          }
          avatarClient.sendEndTurn(runId, turnId);
          sendJson(ws, { type: "response.audio.done", runId, turnId, renderComplete: false });
        } else {
          const pkt = encodeDirectAudioPacket(
            {
              runId,
              turnId,
              chunkId: "1",
              sampleRate: 16000,
              durationMs: pcm16DurationMs(pcm.byteLength, 16000),
            },
            pcm
          );
          ws.send(pkt);
          sendJson(ws, { type: "response.audio.done", runId, turnId, totalChunks: 1, renderComplete: true });
        }
        break;
      }

      case "ping": {
        sendJson(ws, { type: "pong", ts: msg.ts, serverTs: Date.now() });
        break;
      }
    }
  });

  ws.on("close", async () => {
    connectedClients.delete(ws);
    activeMossSessions.delete(ws);
    resetSessionRunState();
    avatarClient.off("video_chunk", onAvatarVideoChunk);
    avatarClient.off("turn_done", onAvatarTurnDone);
    avatarClient.off("status", onAvatarStatusChange);
    await stopViduIfActive("ws_closed");
    if (moss) {
      activeLiveMossSessions.delete(moss);
      await moss.closeGracefully();
      moss = null;
    }
  });
});

// Graceful process shutdown: guarantee active Vidu sessions hang up so credits never leak!
const shutdownAll = async (sig: string) => {
  const viduList = Array.from(activeViduSessions.values());
  activeViduSessions.clear();
  await Promise.allSettled([
    ...viduList.map((s) => s.stop(`gateway_${sig}`)),
    localRtmpRelay.stop(`gateway_${sig}`),
  ]);
  process.exit(0);
};
process.once("SIGINT", () => void shutdownAll("SIGINT"));
process.once("SIGTERM", () => void shutdownAll("SIGTERM"));

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[gateway] OpenHer Gateway listening on http://127.0.0.1:${PORT} (ws://127.0.0.1:${PORT}/ws)`);
  console.log(
    `[gateway] MOSS_MODEL=${DEFAULT_MODEL} | MOSS_KEY=${MOSS_API_KEY ? "configured" : "MISSING"} | VIDU_KEY=${viduApi.hasKey ? "configured" : "not-set"} (${DEFAULT_VIDU_MODEL}) | AVATAR_WS=${AVATAR_WS_URL}`
  );
  // Free background warm-up of Vidu credits & cloud avatars cache so first browser load is instant 200 OK
  if (viduApi.hasKey && !process.env.VIDU_HTTP_BASE && !process.env.VIDU_HTTP_BASE_URL) {
    void viduApi.getCredits().catch(() => {});
    void viduApi
      .listAvatars()
      .then((items) => {
        const first = items.find((a) => a.status === "success" && a.imageUri);
        if (first) return viduApi.fetchAvatarImage(first.id);
      })
      .catch(() => {});
  }
});
