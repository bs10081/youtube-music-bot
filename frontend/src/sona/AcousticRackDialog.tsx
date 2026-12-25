import { useEffect, useState } from "react";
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
import type { AudioOutputStatus, FoliaBridgeStatus } from "@/types";

interface AcousticRackDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  theme: "carbon" | "alabaster";
  onThemeChange: (theme: "carbon" | "alabaster") => void;
  vinylFinish: "colored" | "classic";
  onVinylFinishChange: (finish: "colored" | "classic") => void;
  solid: boolean;
  onSolidChange: (solid: boolean) => void;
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
}: AcousticRackDialogProps) {
  const settings = usePlayerStore((s) => s.playbackState.playbackSettings);
  const wsAudioOutput = usePlayerStore((s) => s.audioOutput);
  const connected = usePlayerStore((s) => s.connectionStatus === "connected");
  const { showToast } = useToast();

  const [sysInfo, setSysInfo] = useState<SystemInfoResponse | null>(null);
  const [audioOutput, setAudioOutput] = useState<AudioOutputStatus | null>(
    wsAudioOutput,
  );
  const [folia, setFolia] = useState<FoliaBridgeStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (wsAudioOutput) setAudioOutput(wsAudioOutput);
  }, [wsAudioOutput]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void Promise.all([
      api.getSystemInfo(),
      api.getAudioOutputs(),
      api.getFoliaBridgeStatus(),
    ]).then(([sys, audio, foliaRes]) => {
      if (!active) return;
      if (sys.success && sys.data) setSysInfo(sys.data);
      if (audio.success && audio.data) setAudioOutput(audio.data);
      if (foliaRes.success && foliaRes.data) setFolia(foliaRes.data);
    });
    return () => {
      active = false;
    };
  }, [open]);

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

          {/* Loudness Normalization */}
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
                void updateSettings({ volumeNormalizationEnabled: e.target.checked })
              }
            />
          </label>

          {/* Crossfade */}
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

          {/* Container PulseAudio Output Sink */}
          {audioOutput?.supported && (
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
          {folia && (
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
