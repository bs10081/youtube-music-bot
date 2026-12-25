import { useEffect, useState } from "react";
import { Bot, Check, Copy, Link2, LogOut, RefreshCw, Trash2 } from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { api, type SystemInfoResponse } from "@/services/api";
import { usePlayerStore } from "@/stores/playerStore";
import { useToast } from "@/components/ui/toast";
import { frontendAppMetadata } from "@/lib/app-metadata";
import type {
  AudioOutputStatus,
  FoliaBridgeStatus,
  PlaybackOutputMode,
  RoomAuthSession,
  RoomShareBundle,
} from "@/types";

interface AcousticRackDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: "carbon" | "alabaster";
  onThemeChange: (theme: "carbon" | "alabaster") => void;
  vinylFinish: "colored" | "classic";
  onVinylFinishChange: (finish: "colored" | "classic") => void;
  solid: boolean;
  onSolidChange: (solid: boolean) => void;
  authSession?: RoomAuthSession;
  onLogout?: () => Promise<void>;
}

const CROSSFADE_PRESETS = [1, 2, 4, 6, 8] as const;

export function AcousticRackDialog({
  open,
  onOpenChange,
  theme,
  onThemeChange,
  vinylFinish,
  onVinylFinishChange,
  solid,
  onSolidChange,
  authSession,
  onLogout,
}: AcousticRackDialogProps) {
  const settings = usePlayerStore((s) => s.playbackState.playbackSettings);
  const webAudio = usePlayerStore((s) => s.playbackState.webAudio);
  const wsAudioOutput = usePlayerStore((s) => s.audioOutput);
  const connected = usePlayerStore((s) => s.connectionStatus === "connected");
  const { showToast } = useToast();

  const [sysInfo, setSysInfo] = useState<SystemInfoResponse | null>(null);
  const [audioOutput, setAudioOutput] = useState<AudioOutputStatus | null>(
    wsAudioOutput,
  );
  const [folia, setFolia] = useState<FoliaBridgeStatus | null>(null);
  const [shareBundle, setShareBundle] = useState<RoomShareBundle | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isAdmin = authSession ? authSession.isAdmin : true;

  useEffect(() => {
    if (wsAudioOutput) setAudioOutput(wsAudioOutput);
  }, [wsAudioOutput]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const tasks: Promise<unknown>[] = [
      api.getSystemInfo(),
      api.getAudioOutputs(),
      api.getFoliaBridgeStatus(),
    ];
    if (isAdmin) {
      tasks.push(api.getShareBundle());
    }

    void Promise.all(tasks).then(([sys, audio, foliaRes, shareRes]) => {
      if (!active) return;
      const sysTyped = sys as Awaited<ReturnType<typeof api.getSystemInfo>>;
      const audioTyped = audio as Awaited<ReturnType<typeof api.getAudioOutputs>>;
      const foliaTyped = foliaRes as Awaited<
        ReturnType<typeof api.getFoliaBridgeStatus>
      >;
      if (sysTyped.success && sysTyped.data) setSysInfo(sysTyped.data);
      if (audioTyped.success && audioTyped.data) setAudioOutput(audioTyped.data);
      if (foliaTyped.success && foliaTyped.data) setFolia(foliaTyped.data);
      if (shareRes) {
        const shareTyped = shareRes as Awaited<
          ReturnType<typeof api.getShareBundle>
        >;
        if (shareTyped.success && shareTyped.data) {
          setShareBundle(shareTyped.data);
        }
      }
    });
    return () => {
      active = false;
    };
  }, [open, isAdmin]);

  const updateSettings = async (partial: Partial<typeof settings>) => {
    if (!connected || busy) return;
    setBusy(true);
    try {
      const next = { ...settings, ...partial };
      const res = await api.updatePlaybackSettings(next);
      if (!res.success) {
        showToast({ message: res.error || "更新設定失敗", type: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAudioOutput = async (
    payload: { mode: "system" } | { mode: "manual"; sink: string },
  ) => {
    setBusy(true);
    try {
      const res = await api.setAudioOutput(payload);
      if (res.success && res.data) {
        setAudioOutput(res.data);
      } else {
        showToast({ message: res.error || "切換音訊輸出失敗", type: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleWebAudioMode = async (mode: PlaybackOutputMode) => {
    if (!connected || busy || webAudio?.mode === mode) return;
    setBusy(true);
    try {
      const res = await api.setAudioMode(mode);
      if (res.success && res.data) {
        usePlayerStore.getState().updatePlaybackState({ webAudio: res.data });
        showToast({
          message:
            mode === "host"
              ? "已切換為實體音響輸出"
              : mode === "web"
                ? "已切換為僅網頁串流（主機靜音）"
                : "已開啟同步廣播（主機＋網頁同步收聽）",
          type: "success",
        });
      } else {
        showToast({
          message: res.error || "切換音訊輸出模式失敗",
          type: "error",
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const copyValue = async (id: string, value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      showToast({ message: `已複製${label}`, type: "success" });
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1800);
    } catch {
      showToast({ message: "複製失敗，請手動選取", type: "error" });
    }
  };

  const handleRotate = async (
    kind: "dj" | "listener" | "agent" | "joinCode" | "trustedPeers",
    label: string,
  ) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.rotateShareToken(kind);
      if (res.success && res.data) {
        setShareBundle(res.data);
        showToast({ message: `已更新${label}，舊權杖立即失效`, type: "success" });
      } else {
        showToast({ message: res.error || "更新權杖失敗", type: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRevokePeer = async (address: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.revokeTokenbarPeer(address);
      if (res.success && res.data) {
        setShareBundle(res.data);
        showToast({ message: `已移除 ${address}`, type: "success" });
      }
    } finally {
      setBusy(false);
    }
  };

  const toggleFolia = async () => {
    if (!folia || busy) return;
    setBusy(true);
    try {
      const res = folia.enabled
        ? await api.disableFoliaBridge()
        : await api.enableFoliaBridge();
      if (res.success && res.data) {
        setFolia(res.data);
      } else {
        showToast({ message: res.error || "切換 Folia Bridge 失敗", type: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <div className="res-dialog-header">
          <DialogTitle>SONA 聲學機架與外觀</DialogTitle>
          <DialogDescription>
            響度正規化、無縫混音、主機音訊輸出與介面材質
          </DialogDescription>
          <DialogClose />
        </div>

        <div className="res-dialog-body flex flex-col gap-3">
          {/* Appearance Theme */}
          <div className="flex flex-col gap-3 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div className="min-w-0">
              <strong className="block text-[13px] font-semibold">機身外觀塗裝</strong>
              <small className="text-[11.5px] text-[var(--ink-3)]">
                Carbon Atelier 黑曜石 / Alabaster 溫潤石膏
              </small>
            </div>
            <div className="grid w-full shrink-0 grid-cols-2 rounded-[5px] border border-[var(--hairline-strong)] bg-[var(--recessed-bg)] p-0.5 sm:inline-flex sm:w-auto">
              {(
                [
                  ["carbon", "Carbon"],
                  ["alabaster", "Alabaster"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onThemeChange(id)}
                  className={`h-8 whitespace-nowrap rounded-[4px] border-0 px-3 text-xs font-semibold sm:h-7 ${
                    theme === id
                      ? "bg-[var(--ink)] text-[var(--deck-bg)]"
                      : "bg-transparent text-[var(--ink-2)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Vinyl Record Pressing Finish */}
          <div className="flex flex-col gap-3 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div className="min-w-0">
              <strong className="block text-[13px] font-semibold">唱片壓製材質</strong>
              <small className="text-[11.5px] text-[var(--ink-3)]">
                依專輯色相動態壓製煙燻大理石彩膠 / 經典 180g 黑膠
              </small>
            </div>
            <div className="grid w-full shrink-0 grid-cols-2 rounded-[5px] border border-[var(--hairline-strong)] bg-[var(--recessed-bg)] p-0.5 sm:inline-flex sm:w-auto">
              {(
                [
                  ["colored", "限定彩膠"],
                  ["classic", "經典黑膠"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onVinylFinishChange(id)}
                  className={`h-8 whitespace-nowrap rounded-[4px] border-0 px-3 text-xs font-semibold sm:h-7 ${
                    vinylFinish === id
                      ? "bg-[var(--ink)] text-[var(--deck-bg)]"
                      : "bg-transparent text-[var(--ink-2)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Solid Material Toggle */}
          <label className="flex cursor-pointer items-center justify-between gap-4 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5">
            <div>
              <strong className="block text-[13px] font-semibold">純粹靜態模式</strong>
              <small className="text-[11.5px] text-[var(--ink-3)]">
                關閉專輯光暈與微粒材質，極致省電
              </small>
            </div>
            <input
              type="checkbox"
              className="h-4 w-4 accent-[var(--vermilion)]"
              checked={solid}
              onChange={(e) => onSolidChange(e.target.checked)}
            />
          </label>

          {/* Loudness Normalization (Admin only when room auth is enabled) */}
          {isAdmin && (
            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5">
              <div>
                <strong className="block text-[13px] font-semibold">
                  跨曲響度正規化（-14 LUFS）
                </strong>
                <small className="text-[11.5px] text-[var(--ink-3)]">
                  優先套用 YouTube 原生 LUFS 靜態增益（省 43× CPU）
                </small>
              </div>
              <input
                type="checkbox"
                className="h-4 w-4 accent-[var(--vermilion)]"
                disabled={!connected || busy}
                checked={settings.volumeNormalizationEnabled}
                onChange={(e) =>
                  void updateSettings({
                    volumeNormalizationEnabled: e.target.checked,
                  })
                }
              />
            </label>
          )}

          {/* Crossfade (Admin only) */}
          {isAdmin && (
            <div className="flex flex-col gap-3 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5">
              <label className="flex cursor-pointer items-center justify-between gap-4">
                <div>
                  <strong className="block text-[13px] font-semibold">
                    無縫淡入淡出（Crossfade）
                  </strong>
                  <small className="text-[11.5px] text-[var(--ink-3)]">
                    雙常駐溫熱 Deck 等功率平滑換歌
                  </small>
                </div>
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-[var(--vermilion)]"
                  disabled={!connected || busy}
                  checked={settings.crossfadeEnabled}
                  onChange={(e) =>
                    void updateSettings({ crossfadeEnabled: e.target.checked })
                  }
                />
              </label>

              {settings.crossfadeEnabled && (
                <div className="flex items-center gap-1.5">
                  {CROSSFADE_PRESETS.map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      disabled={!connected || busy}
                      onClick={() =>
                        void updateSettings({ crossfadeDurationSeconds: sec })
                      }
                      className={`mono h-7 flex-1 rounded-[4px] border text-[11px] font-semibold ${
                        settings.crossfadeDurationSeconds === sec
                          ? "border-[var(--vermilion)] bg-[var(--vermilion-soft)] text-[var(--vermilion)]"
                          : "border-[var(--hairline)] bg-[var(--recessed-bg)] text-[var(--ink-2)]"
                      }`}
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Web Audio Live Streaming Mode (only rendered when WEB_STREAM_ENABLED=true and Admin) */}
          {isAdmin && webAudio?.featureEnabled && (
            <div className="flex flex-col gap-3 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <strong className="block text-[13px] font-semibold">
                    音訊輸出模式
                  </strong>
                  <small className="text-[11.5px] text-[var(--ink-3)]">
                    {webAudio.mode === "host"
                      ? "僅從主機實體音響出聲（零編碼器負載）"
                      : webAudio.mode === "web"
                        ? "主機靜音，僅由瀏覽器 / iPhone 收聽直播串流"
                        : "主機實體音響與網頁瀏覽器同步直播收聽"}
                  </small>
                </div>
                {webAudio.mode !== "host" && (
                  <span className="sona-chip is-hot shrink-0">
                    LIVE · {webAudio.listenerCount} 人
                  </span>
                )}
              </div>

              <div className="grid w-full grid-cols-3 rounded-[5px] border border-[var(--hairline-strong)] bg-[var(--recessed-bg)] p-0.5">
                {(
                  [
                    ["host", "實體音響"],
                    ["web", "僅網頁"],
                    ["both", "同步廣播"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    disabled={
                      !connected ||
                      busy ||
                      (id !== "host" && !webAudio.encoderAvailable)
                    }
                    onClick={() => void handleWebAudioMode(id)}
                    className={`h-8 whitespace-nowrap rounded-[4px] border-0 px-2 text-xs font-semibold transition-colors sm:h-7 ${
                      webAudio.mode === id
                        ? "bg-[var(--ink)] text-[var(--deck-bg)]"
                        : "bg-transparent text-[var(--ink-2)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {!webAudio.encoderAvailable && (
                <small className="text-[11px] text-[var(--vermilion)]">
                  主機未偵測到 ffmpeg，目前僅能使用實體音響輸出。
                </small>
              )}
            </div>
          )}

          {/* Container PulseAudio Output Sink */}
          {isAdmin && audioOutput?.supported && (
            <div className="flex flex-col gap-2.5 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5">
              <div className="flex items-center justify-between">
                <strong className="text-[13px] font-semibold">主機音訊輸出裝置</strong>
                <span className="sona-chip">{audioOutput.mode.toUpperCase()}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAudioOutput({ mode: "system" })}
                  className={`sona-pill ${audioOutput.mode === "system" ? "!bg-[var(--ink)] !text-[var(--deck-bg)]" : ""}`}
                >
                  跟隨系統輸出
                </button>
                {audioOutput.sinks.map((sink) => (
                  <button
                    key={sink.name}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void handleAudioOutput({ mode: "manual", sink: sink.name })
                    }
                    className={`sona-pill ${
                      audioOutput.mode === "manual" && sink.isDefault
                        ? "!border-[var(--vermilion)] !text-[var(--vermilion)]"
                        : ""
                    }`}
                  >
                    {sink.description}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Optional Folia Bridge */}
          {isAdmin && folia && (
            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5">
              <div>
                <strong className="block text-[13px] font-semibold">
                  Folia 外部歌詞橋接（選配）
                </strong>
                <small className="mono text-[10.5px] text-[var(--ink-3)]">
                  {folia.enabled
                    ? `${folia.wsUrl} · ${folia.clients} clients`
                    : "內建 /stage 已免裝外掛；僅供外部 Folia 桌機版連線"}
                </small>
              </div>
              <input
                type="checkbox"
                className="h-4 w-4 accent-[var(--vermilion)]"
                disabled={busy}
                checked={folia.enabled}
                onChange={() => void toggleFolia()}
              />
            </label>
          )}

          {/* Room Sharing & AI Agent Access (Admin / Owner) */}
          {shareBundle && isAdmin && (
            <div className="flex flex-col gap-3 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Link2 size={14} className="text-[var(--vermilion)]" />
                  <strong className="text-[13px] font-semibold">
                    分享房間與 AI 接入
                  </strong>
                </div>
                <span className="sona-chip">
                  {shareBundle.authEnabled ? "AUTH ON" : "OPEN LAN"}
                </span>
              </div>

              {shareBundle.authEnabled && shareBundle.roomPasscode && (
                <div className="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--hairline)] bg-[var(--recessed-bg)] px-2.5 py-2">
                  <div className="min-w-0">
                    <span className="block text-xs font-semibold">
                      房間共享口令（DJ 權限）
                    </span>
                    <small className="mono text-[11px] text-[var(--ink-2)]">
                      {shareBundle.roomPasscode}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="sona-tool-btn h-7 w-7 shrink-0"
                    aria-label="複製房間口令"
                    onClick={() =>
                      void copyValue(
                        "passcode",
                        shareBundle.roomPasscode!,
                        "房間口令",
                      )
                    }
                  >
                    {copiedId === "passcode" ? (
                      <Check size={13} />
                    ) : (
                      <Copy size={13} />
                    )}
                  </button>
                </div>
              )}

              {shareBundle.authEnabled && (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--hairline)] bg-[var(--recessed-bg)] px-2.5 py-2">
                    <div className="min-w-0">
                      <span className="block text-xs font-semibold">
                        共同點歌連結 (DJ)
                      </span>
                      <small className="text-[10.5px] text-[var(--ink-3)]">
                        可點歌、排程與收聽
                      </small>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        className="sona-tool-btn h-7 w-7"
                        aria-label="複製共同點歌連結"
                        onClick={() =>
                          void copyValue(
                            "dj",
                            `${window.location.origin}/?join=${encodeURIComponent(shareBundle.djToken)}`,
                            "共同點歌連結",
                          )
                        }
                      >
                        {copiedId === "dj" ? (
                          <Check size={13} />
                        ) : (
                          <Copy size={13} />
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        className="sona-tool-btn h-7 w-7"
                        aria-label="重置共同點歌連結"
                        title="作廢舊連結並產生新連結"
                        onClick={() => void handleRotate("dj", "共同點歌連結")}
                      >
                        <RefreshCw size={12} />
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 rounded-[5px] border border-[var(--hairline)] bg-[var(--recessed-bg)] px-2.5 py-2">
                    <div className="min-w-0">
                      <span className="block text-xs font-semibold">
                        純收聽連結 (Listen)
                      </span>
                      <small className="text-[10.5px] text-[var(--ink-3)]">
                        同步收聽與看歌詞（唯讀）
                      </small>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        className="sona-tool-btn h-7 w-7"
                        aria-label="複製純收聽連結"
                        onClick={() =>
                          void copyValue(
                            "listener",
                            `${window.location.origin}/?join=${encodeURIComponent(shareBundle.listenerToken)}`,
                            "純收聽連結",
                          )
                        }
                      >
                        {copiedId === "listener" ? (
                          <Check size={13} />
                        ) : (
                          <Copy size={13} />
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        className="sona-tool-btn h-7 w-7"
                        aria-label="重置純收聽連結"
                        title="作廢舊連結並產生新連結"
                        onClick={() =>
                          void handleRotate("listener", "純收聽連結")
                        }
                      >
                        <RefreshCw size={12} />
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* AI MCP + Tokenbar Quick Access */}
              <div className="flex flex-col gap-2 rounded-[5px] border border-[var(--hairline)] bg-[var(--recessed-bg)] p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Bot size={13} className="shrink-0 text-[var(--ink-2)]" />
                    <span className="truncate text-xs font-semibold">
                      Remote MCP / Agent 接入
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      className="sona-pill h-6 px-2 text-[10.5px]"
                      onClick={() =>
                        void copyValue(
                          "mcp",
                          shareBundle.authEnabled ||
                            shareBundle.agentKeyConfiguredByEnv
                            ? `${window.location.origin}/mcp?key=${encodeURIComponent(shareBundle.agentKey)}`
                            : `${window.location.origin}/mcp`,
                          "MCP 連線網址",
                        )
                      }
                    >
                      {copiedId === "mcp" ? "已複製" : "複製 MCP URL"}
                    </button>
                    <button
                      type="button"
                      className="sona-pill h-6 px-2 text-[10.5px]"
                      onClick={() =>
                        void copyValue(
                          "llms",
                          `${window.location.origin}/llms.txt`,
                          "llms.txt 文件網址",
                        )
                      }
                    >
                      {copiedId === "llms" ? "已複製" : "llms.txt"}
                    </button>
                  </div>
                </div>

                {shareBundle.tokenbar?.enabled && (
                  <div className="flex flex-col gap-1.5 border-t border-[var(--hairline)] pt-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="mono truncate text-[10.5px] text-[var(--ink-2)]">
                        Tokenbar:{" "}
                        {shareBundle.tokenbar.address || "註冊連線中…"}
                      </span>
                      <span
                        className={`sona-chip shrink-0 ${
                          shareBundle.tokenbar.connected ? "is-accent" : ""
                        }`}
                      >
                        {shareBundle.tokenbar.connected ? "ONLINE" : "CONNECTING"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="mono text-[10.5px] text-[var(--ink-2)]">
                        入房口令：<strong>{shareBundle.agentJoinCode}</strong>
                      </span>
                      <div className="flex items-center gap-1">
                        {shareBundle.tokenbar.address && (
                          <button
                            type="button"
                            className="sona-pill h-6 px-2 text-[10.5px]"
                            onClick={() =>
                              void copyValue(
                                "tb",
                                `${shareBundle.tokenbar!.address} (口令: ${shareBundle.agentJoinCode})`,
                                "Tokenbar 連線資訊",
                              )
                            }
                          >
                            複製位址與口令
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          className="sona-tool-btn h-6 w-6"
                          title="更換入房口令"
                          onClick={() =>
                            void handleRotate("joinCode", "入房口令")
                          }
                        >
                          <RefreshCw size={11} />
                        </button>
                      </div>
                    </div>

                    {shareBundle.trustedTokenbarPeers.length > 0 && (
                      <div className="mt-1 flex flex-col gap-1">
                        <span className="text-[10.5px] text-[var(--ink-3)]">
                          已配對 Agent（{shareBundle.trustedTokenbarPeers.length}）
                        </span>
                        {shareBundle.trustedTokenbarPeers.map((peer) => (
                          <div
                            key={peer}
                            className="flex items-center justify-between gap-2 text-[10.5px]"
                          >
                            <span className="mono truncate text-[var(--ink-2)]">
                              {peer}
                            </span>
                            <button
                              type="button"
                              disabled={busy}
                              className="sona-tool-btn h-6 w-6 shrink-0"
                              aria-label={`移除 ${peer}`}
                              onClick={() => void handleRevokePeer(peer)}
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Session Sign-out when room auth is enabled */}
          {authSession?.authEnabled && authSession.role && onLogout && (
            <div className="flex items-center justify-between gap-3 rounded-[6px] border border-[var(--hairline)] bg-[var(--panel-bg)] p-3.5">
              <div className="min-w-0">
                <strong className="block text-[13px] font-semibold">
                  {authSession.role === "admin"
                    ? "目前身分：房主 (Owner)"
                    : authSession.role === "dj"
                      ? "目前身分：點歌成員 (DJ)"
                      : "目前身分：純收聽 (Listener)"}
                </strong>
                <small className="text-[11.5px] text-[var(--ink-3)]">
                  {authSession.role === "admin"
                    ? "擁有完整系統與音訊設定權限"
                    : authSession.role === "dj"
                      ? "可收聽直播、搜尋與共同點歌"
                      : "唯讀模式，僅可同步收聽與查看歌詞"}
                </small>
              </div>
              <button
                type="button"
                className="sona-pill shrink-0"
                onClick={() => {
                  onOpenChange(false);
                  void onLogout();
                }}
              >
                <LogOut size={13} />
                <span>登出</span>
              </button>
            </div>
          )}

          {/* Engine Telemetry */}
          <div className="flex items-center justify-between rounded-[6px] border border-[var(--hairline)] bg-[var(--recessed-bg)] px-3.5 py-2.5">
            <div className="mono text-[10.5px] text-[var(--ink-2)]">
              UI {frontendAppMetadata.buildVersion}
              {sysInfo ? ` · API ${sysInfo.buildVersion}` : ""}
            </div>
            <span className="sona-chip is-accent">v{frontendAppMetadata.appVersion}</span>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
