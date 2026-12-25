import { useState, type FormEvent } from "react";
import { KeyRound, Loader2 } from "lucide-react";

interface RoomLockScreenProps {
  onUnlock: (token: string) => Promise<{ ok: boolean; error?: string }>;
}

export function RoomLockScreen({ onUnlock }: RoomLockScreenProps) {
  const [token, setToken] = useState("");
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
        setError(result.error || "無效的房間權杖");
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
          <span className="sona-chip ml-auto">PRIVATE ROOM</span>
        </div>

        <h1 className="mb-1.5 text-xl font-semibold tracking-tight">
          此音樂房已啟用存取保護
        </h1>
        <p className="mb-6 text-xs leading-relaxed text-[var(--ink-2)]">
          請透過房主分享的專屬連結直接進入，或在下方貼上管理員金鑰（ROOM_ADMIN_KEY）或分享權杖解鎖。
        </p>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="sona-eyebrow">ACCESS TOKEN / ADMIN KEY</span>
            <div className="flex items-center gap-2 rounded-[6px] border border-[var(--hairline-strong)] bg-[var(--recessed-bg)] px-3 py-2.5">
              <KeyRound size={15} className="shrink-0 text-[var(--ink-3)]" />
              <input
                type="password"
                autoComplete="off"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="貼上 sona_adm_… / sona_dj_… / sona_ls_…"
                className="w-full border-0 bg-transparent text-base text-[var(--ink)] outline-none placeholder:text-[var(--ink-3)] sm:text-sm"
              />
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
            <span>{busy ? "驗證中…" : "進入房間"}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
