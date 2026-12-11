import React, { useEffect, useState } from "react";
import type { DanmakuEvent, LiveRoomStats, StageControlState, ViduActionQueueState, ViduSessionStatus } from "@openher/protocol";

interface LiveStatusSnapshot {
  liveSessionActive: boolean;
  liveModeActive: boolean;
  autoReplyDanmaku: boolean;
  idleChatterSec: number;
  webhookUrl: string;
  stats: LiveRoomStats;
  viduActions: ViduActionQueueState;
  recentDanmaku: DanmakuEvent[];
}

const QUICK_ACTIONS = [
  "自然微笑看着镜头挥手打招呼",
  "对着镜头俏皮比心感谢大家",
  "轻轻点头认真倾听观众说话",
  "开心鼓掌欢迎新进直播间的朋友",
];

const QUICK_INSTRUCTS = [
  "热情欢迎刚进直播间的朋友，顺口引导大家点左上角关注，说话自然别像念广告",
  "聊一个轻松有趣的晚间话题，邀请公屏观众打字互动",
  "简短介绍一下你是基于 MOSS-Live 1.1 开源项目 OpenHer 驱动的实时全双工 AI 主播",
];

export default function AdminConsole() {
  const [live, setLive] = useState<LiveStatusSnapshot | null>(null);
  const [viduStatus, setViduStatus] = useState<ViduSessionStatus>({ phase: "idle" });
  const [stageCtrl, setStageCtrl] = useState<StageControlState>({
    fit: "9x16",
    showAiLabel: true,
    showHud: false,
    commandSeq: 0,
  });
  const [speechText, setSpeechText] = useState("");
  const [instructText, setInstructText] = useState("");
  const [interruptSpeak, setInterruptSpeak] = useState(false);
  const [customAction, setCustomAction] = useState("");
  const [dmUser, setDmUser] = useState("榜一大哥");
  const [dmText, setDmText] = useState("");
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const showToast = (ok: boolean, text: string) => {
    setToast({ ok, text });
  };

  const refreshAll = async () => {
    try {
      const [liveRes, stageRes] = await Promise.all([
        fetch("/api/live/status").then((r) => r.json()),
        fetch("/api/stage/state").then((r) => r.json()),
      ]);
      if (liveRes?.ok) setLive(liveRes);
      if (stageRes?.ok) {
        if (stageRes.stageControl) setStageCtrl(stageRes.stageControl);
        if (stageRes.viduStatus) setViduStatus(stageRes.viduStatus);
      }
    } catch {
      // keep previous snapshot on transient poll failure
    }
  };

  useEffect(() => {
    void refreshAll();
    const timer = window.setInterval(() => void refreshAll(), 1500);
    return () => window.clearInterval(timer);
  }, []);

  const postStageControl = async (patch: Record<string, unknown>, label: string) => {
    try {
      const res = await fetch("/api/stage/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (data?.ok) {
        if (data.stageControl) setStageCtrl(data.stageControl);
        showToast(true, `✓ ${label}`);
        void refreshAll();
      } else {
        showToast(false, data?.error || "控制失败");
      }
    } catch (err) {
      showToast(false, String(err));
    }
  };

  const handleSpeak = async (mode: "speak" | "instruct", textOverride?: string) => {
    const text = (textOverride ?? (mode === "speak" ? speechText : instructText)).trim();
    if (!text) return;
    setBusy(true);
    try {
      const url = mode === "speak" ? "/api/live/speak" : "/api/live/instruct";
      const body =
        mode === "speak"
          ? { speech: text, interrupt: interruptSpeak }
          : { instructions: text, interrupt: interruptSpeak };
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data?.ok) {
        showToast(true, mode === "speak" ? "✓ 已发送指定口播（主播即将原话念出）" : "✓ 已下发导演指令（主播即将自由发挥）");
        if (!textOverride) {
          if (mode === "speak") setSpeechText("");
          else setInstructText("");
        }
      } else {
        showToast(false, data?.error || "发送失败：请先在开播窗口开启直播或纯语音彩排");
      }
    } catch (err) {
      showToast(false, String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAction = async (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    try {
      const res = await fetch("/api/vidu/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: clean, priority: "high" }),
      });
      const data = await res.json();
      if (data?.ok) {
        showToast(true, `✓ 已触发主播动作：${clean}`);
        setCustomAction("");
      } else {
        showToast(false, data?.error || "当前未开启微度视频直播，无法触发肢体动作");
      }
    } catch (err) {
      showToast(false, String(err));
    }
  };

  const handleSendDanmaku = async (danmakuType: "chat" | "gift" | "superchat") => {
    const content = dmText.trim() || (danmakuType === "gift" ? "浪漫比心" : "");
    if (!content) return;
    try {
      const res = await fetch("/api/danmaku", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user: dmUser.trim() || "导播测试",
          content,
          danmakuType,
          gift: danmakuType === "gift" ? content : undefined,
          count: danmakuType === "gift" ? 3 : undefined,
          source: "admin",
          interrupt: danmakuType === "superchat",
        }),
      });
      const data = await res.json();
      if (data?.ok) {
        showToast(true, `✓ 已推送${danmakuType === "gift" ? "礼物" : danmakuType === "superchat" ? "醒目留言" : "弹幕"}到主播队列`);
        setDmText("");
        void refreshAll();
      } else {
        showToast(false, data?.error || "发送失败");
      }
    } catch (err) {
      showToast(false, String(err));
    }
  };

  const handleOpenStagePopup = () => {
    const innerH = Math.min(920, Math.max(600, window.screen.availHeight - 140));
    const innerW = Math.round((innerH * 9) / 16);
    const chromeH = Math.max(28, window.outerHeight - window.innerHeight);
    window.open(
      `${window.location.origin}/stage?fit=${stageCtrl.fit}&aiLabel=${stageCtrl.showAiLabel ? 1 : 0}&hud=${stageCtrl.showHud ? 1 : 0}&audioSink=BlackHole`,
      "OpenHerStage9x16",
      `popup=yes,resizable=yes,width=${innerW},height=${innerH + chromeH}`
    );
  };

  const handleCopyDycastWs = async () => {
    const ws = "ws://127.0.0.1:8787/ws/dycast";
    await navigator.clipboard?.writeText(ws).catch(() => {});
    showToast(true, `✓ 已复制 dycast 直连地址：${ws}`);
  };

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#070b14",
        color: "#e2e8f0",
        fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
        padding: "20px 24px 48px",
      }}
    >
      <div style={{ maxWidth: 1180, margin: "0 auto" }}>
        {/* HEADER */}
        <header
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            paddingBottom: 16,
            marginBottom: 18,
            borderBottom: "1px solid rgba(148,163,184,0.18)",
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, display: "flex", alignItems: "center", gap: 10 }}>
              <span>🎛 OpenHer 导播管理后台 (/admin)</span>
              <span
                style={{
                  fontSize: 12,
                  padding: "3px 10px",
                  borderRadius: 999,
                  background: live?.liveSessionActive ? "rgba(16,185,129,0.18)" : "rgba(148,163,184,0.16)",
                  color: live?.liveSessionActive ? "#6ee7b7" : "#94a3b8",
                  border: `1px solid ${live?.liveSessionActive ? "rgba(16,185,129,0.45)" : "rgba(148,163,184,0.28)"}`,
                }}
              >
                {live?.liveSessionActive ? "● MOSS-Live 1.1 在播" : "○ MOSS 未开播"}
              </span>
              <span
                style={{
                  fontSize: 12,
                  padding: "3px 10px",
                  borderRadius: 999,
                  background: viduStatus.phase === "live" ? "rgba(34,211,238,0.16)" : "rgba(148,163,184,0.12)",
                  color: viduStatus.phase === "live" ? "#67e8f9" : "#94a3b8",
                }}
              >
                微度：{viduStatus.phase}
              </span>
            </h1>
            <div style={{ fontSize: 12.5, color: "#94a3b8", marginTop: 4 }}>
              独立后台操控正在播出的 <code>/stage</code> 纯净画面——不断流、不碰直播伴侣捕获窗口，随时发口播、切比例、控动作、看真实弹幕。
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="mini-btn primary" onClick={handleOpenStagePopup}>
              🪟 弹出 9:16 纯净播控窗 (/stage)
            </button>
            <button className="mini-btn" onClick={() => window.open("/", "_blank")}>
              ⚙ 打开完整工作台 (/)
            </button>
            <button className="mini-btn" onClick={() => void handleCopyDycastWs()}>
              📋 复制 dycast 地址
            </button>
          </div>
        </header>

        {toast && (
          <div
            style={{
              marginBottom: 14,
              padding: "9px 14px",
              borderRadius: 10,
              fontSize: 13,
              background: toast.ok ? "rgba(16,185,129,0.14)" : "rgba(244,63,94,0.14)",
              color: toast.ok ? "#6ee7b7" : "#fda4af",
              border: `1px solid ${toast.ok ? "rgba(16,185,129,0.35)" : "rgba(244,63,94,0.35)"}`,
            }}
          >
            {toast.text}
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 16 }}>
          {/* CARD 1: SPEECH & DIRECTOR INSTRUCTIONS */}
          <section className="card" style={{ margin: 0 }}>
            <div className="card-title">🎙 后台让主播说话（实时插入播报）</div>
            <label className="inline-check" style={{ marginBottom: 10 }}>
              <input
                type="checkbox"
                checked={interruptSpeak}
                onChange={(e) => setInterruptSpeak(e.target.checked)}
              />
              <span>立即打断主播当前说话并插播（不勾则等她说完当前句再说）</span>
            </label>

            <div className="field" style={{ marginBottom: 10 }}>
              <label>指定台词原话朗读（POST /api/live/speak）</label>
              <textarea
                rows={2}
                value={speechText}
                onChange={(e) => setSpeechText(e.target.value)}
                placeholder="例如：欢迎刚进来的朋友！点点左上角关注，公屏想聊什么都可以打出来～"
              />
              <button
                className="mini-btn primary"
                style={{ marginTop: 6 }}
                disabled={busy || !speechText.trim()}
                onClick={() => void handleSpeak("speak")}
              >
                ▶ 立刻原话念出
              </button>
            </div>

            <div className="field" style={{ marginBottom: 8 }}>
              <label>导演指令自由发挥（POST /api/live/instruct）</label>
              <textarea
                rows={2}
                value={instructText}
                onChange={(e) => setInstructText(e.target.value)}
                placeholder="例如：用温柔撒娇的语气感谢榜一大哥，顺便问问大家晚上吃的什么"
              />
              <button
                className="mini-btn primary"
                style={{ marginTop: 6 }}
                disabled={busy || !instructText.trim()}
                onClick={() => void handleSpeak("instruct")}
              >
                ✨ 下发导演指令
              </button>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              {QUICK_INSTRUCTS.map((q, idx) => (
                <button
                  key={idx}
                  className="mini-btn"
                  disabled={busy}
                  onClick={() => void handleSpeak("instruct", q)}
                >
                  快捷话术 #{idx + 1}
                </button>
              ))}
            </div>
          </section>

          {/* CARD 2: REMOTE STAGE APPEARANCE & STREAM CONTROL */}
          <section className="card" style={{ margin: 0 }}>
            <div className="card-title">📺 远程控制纯净输出画面（实时同步 /stage）</div>

            <div className="field" style={{ marginBottom: 10 }}>
              <label>直播间画面填充比例（适配抖音直播伴侣窗口/浏览器/桌面采集）</label>
              <div className="seg-group">
                <button
                  className={`seg-btn ${stageCtrl.fit === "9x16" ? "active" : ""}`}
                  onClick={() => void postStageControl({ fit: "9x16" }, "已切为标准 9:16 竖屏比例")}
                >
                  📱 9:16 抖音标准竖屏
                </button>
                <button
                  className={`seg-btn ${stageCtrl.fit === "fill" ? "active" : ""}`}
                  onClick={() => void postStageControl({ fit: "fill" }, "已切为铺满整个采集窗口（零黑边）")}
                >
                  ⛶ 铺满整个窗口 (无黑边)
                </button>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={stageCtrl.showAiLabel}
                  onChange={(e) => void postStageControl({ showAiLabel: e.target.checked }, "已切换 AI 合规角标")}
                />
                <span>显示左上角「AI 合成内容 · 虚拟数字人直播」抖音合规角标</span>
              </label>
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={stageCtrl.showHud}
                  onChange={(e) => void postStageControl({ showHud: e.target.checked }, "已切换舞台弹幕浮层")}
                />
                <span>在纯净画面叠加模拟弹幕/进房 HUD（推真实抖音建议关闭防重影）</span>
              </label>
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={Boolean(live?.autoReplyDanmaku)}
                  onChange={(e) =>
                    void postStageControl({ autoReplyDanmaku: e.target.checked }, e.target.checked ? "已开启自动回复弹幕" : "已暂停自动回复弹幕")
                  }
                />
                <span>自动回复公屏弹幕与礼物（关闭后仅记录不自动发言）</span>
              </label>
            </div>

            <div className="field" style={{ marginBottom: 10 }}>
              <label>冷场自动暖场间隔（防抖音判无人挂机）</label>
              <div className="rtmp-actions-row">
                {[0, 15, 25, 45].map((sec) => (
                  <button
                    key={sec}
                    className={`mini-btn ${live?.idleChatterSec === sec ? "primary" : ""}`}
                    onClick={() => void postStageControl({ idleChatterSec: sec }, sec === 0 ? "已关闭冷场暖场" : `冷场暖场已设为 ${sec} 秒`)}
                  >
                    {sec === 0 ? "关闭" : `${sec}s`}
                  </button>
                ))}
              </div>
            </div>

            <div className="rtmp-actions-row" style={{ paddingTop: 8, borderTop: "1px solid rgba(148,163,184,0.18)" }}>
              <button
                className="mini-btn"
                onClick={() => void postStageControl({ presenting: true }, "已远程将主页面切入纯净输出")}
              >
                📺 远程切纯净输出
              </button>
              <button
                className="mini-btn"
                onClick={() => void postStageControl({ presenting: false }, "已远程切回完整控制台")}
              >
                ⚙ 远程返回控制台
              </button>
              <button
                className="mini-btn"
                onClick={() => void postStageControl({ command: "resubscribe" }, "已触发远程重拉微度视频流")}
              >
                🔄 远程重拉画面
              </button>
              <button
                className="mini-btn danger"
                onClick={() => {
                  void postStageControl({ command: "hangup" }, "已下发远程下播指令");
                  void fetch("/api/vidu/stop", { method: "POST" }).catch(() => {});
                }}
              >
                ⏹ 远程安全下播
              </button>
            </div>
          </section>

          {/* CARD 3: ACTIONS + LIVE DANMAKU MONITOR */}
          <section className="card" style={{ margin: 0 }}>
            <div className="card-title">🎭 动作触发 & 实时弹幕监控</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
              {QUICK_ACTIONS.map((act) => (
                <button key={act} className="mini-btn" onClick={() => void handleAction(act)}>
                  {act.slice(0, 8)}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
              <input
                type="text"
                value={customAction}
                onChange={(e) => setCustomAction(e.target.value)}
                placeholder="自定义微度肢体动作..."
                style={{ flex: 1 }}
              />
              <button className="mini-btn primary" onClick={() => void handleAction(customAction)}>
                触发动作
              </button>
            </div>

            <div className="field" style={{ marginBottom: 10 }}>
              <label>手动插播弹幕 / 礼物测试（验证队列与主播回复）</label>
              <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
                <input
                  type="text"
                  value={dmUser}
                  onChange={(e) => setDmUser(e.target.value)}
                  placeholder="昵称"
                  style={{ width: 96 }}
                />
                <input
                  type="text"
                  value={dmText}
                  onChange={(e) => setDmText(e.target.value)}
                  placeholder="输入弹幕或礼物名..."
                  style={{ flex: 1 }}
                />
              </div>
              <div className="rtmp-actions-row">
                <button className="mini-btn" onClick={() => void handleSendDanmaku("chat")}>
                  发弹幕
                </button>
                <button className="mini-btn" onClick={() => void handleSendDanmaku("gift")}>
                  刷礼物 ×3
                </button>
                <button className="mini-btn primary" onClick={() => void handleSendDanmaku("superchat")}>
                  醒目留言 (优先插队)
                </button>
              </div>
            </div>

            <div style={{ fontSize: 12, color: "#94a3b8", marginBottom: 6 }}>
              实时收到弹幕：{live?.stats?.totalDanmaku ?? 0} 条 · 礼物：{live?.stats?.totalGiftCount ?? 0} 个 · 待回复队列：{live?.stats?.pendingQueue ?? 0}
            </div>
            <div
              style={{
                maxHeight: 220,
                overflowY: "auto",
                background: "rgba(15,23,42,0.6)",
                border: "1px solid rgba(148,163,184,0.16)",
                borderRadius: 8,
                padding: 8,
                fontSize: 12,
                display: "flex",
                flexDirection: "column",
                gap: 5,
              }}
            >
              {(live?.recentDanmaku || []).slice(-15).reverse().map((dm) => (
                <div key={dm.id} style={{ lineHeight: 1.45 }}>
                  <span style={{ color: dm.danmakuType === "gift" ? "#fbbf24" : "#38bdf8", fontWeight: 600 }}>
                    [{dm.source}] {dm.user}：
                  </span>
                  <span>
                    {dm.danmakuType === "gift" ? `送出 ${dm.gift || dm.content} ×${dm.count || 1}` : dm.content}
                  </span>
                  <span style={{ color: "#64748b", marginLeft: 6 }}>({dm.status})</span>
                </div>
              ))}
              {(!live?.recentDanmaku || live.recentDanmaku.length === 0) && (
                <div style={{ color: "#64748b" }}>暂无弹幕；将 dycast 转发填为 ws://127.0.0.1:8787/ws/dycast 即可在此实时看到所有观众回复。</div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
