import { useState, type FormEvent } from "react";
import { Eye, EyeOff, KeyRound, Loader2 } from "lucide-react";

interface RoomLockScreenProps {
  onUnlock: (token: string) => Promise<{ ok: boolean; error?: string }>;
}

export function RoomLockScreen({ onUnlock }: RoomLockScreenProps) {
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await onUnlock(token);
      if (!result.ok) {
        setError(result.error || "口令或金鑰不正確，請再試一次");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-[100dvh] w-full items-center justify-center bg-[var(--deck-bg)] p-6 text-[var(--ink)]">
      <div className="w-full max-w-md rounded-[10px] border border-[var(--hairline-strong)] bg-[var(--panel-bg)] p-7 shadow-2xl">
        <div className="mb-6 flex items-center gap-2.5">
          <span className="sona-led is-live" aria-hidden="true" />
          <span className="sona-wordmark">SONA</span>
          <span className="sona-chip ml-auto">SOUND ROOM</span>
        </div>

        <h1 className="mb-1.5 text-xl font-semibold tracking-tight">
          輸入房間口令進入音樂房
        </h1>
        <p className="mb-6 text-xs leading-relaxed text-[var(--ink-2)]">
          輸入共享口令即可一起收聽與點歌；若你是房主，請輸入管理員金鑰以開啟完整設定權限。
        </p>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="sona-eyebrow">ROOM PASSCODE / OWNER KEY</span>
            <div className="flex items-center gap-2 rounded-[6px] border border-[var(--hairline-strong)] bg-[var(--recessed-bg)] px-3 py-2.5">
              <KeyRound size={15} className="shrink-0 text-[var(--ink-3)]" />
              <input
                type={showToken ? "text" : "password"}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="輸入房間口令或房主金鑰…"
                className="w-full border-0 bg-transparent text-base text-[var(--ink)] outline-none placeholder:text-[var(--ink-3)] sm:text-sm"
              />
              <button
                type="button"
                className="sona-tool-btn h-7 w-7 shrink-0"
                aria-label={showToken ? "隱藏輸入" : "顯示輸入"}
                onClick={() => setShowToken((v) => !v)}
              >
                {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </label>

          {error && (
            <p className="text-xs font-medium text-[var(--vermilion)]">{error}</p>
          )}

          <button
            type="submit"
            disabled={busy || token.trim().length === 0}
            className="sona-play-btn mt-1 w-full justify-center py-2.5"
          >
            {busy ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <KeyRound size={15} />
            )}
            <span>{busy ? "驗證中…" : "進入音樂房"}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
