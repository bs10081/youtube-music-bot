import { useCallback, useEffect, useState } from "react";
import { api } from "@/services/api";
import type { RoomAuthSession } from "@/types";

const OPEN_DEFAULT_SESSION: RoomAuthSession = {
  authEnabled: false,
  role: "admin",
  canQueue: true,
  canControl: true,
  isAdmin: true,
};

export interface RoomAuthHandle {
  session: RoomAuthSession;
  ready: boolean;
  unlockWithToken: (
    token: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

export function useRoomAuth(): RoomAuthHandle {
  const [session, setSession] = useState<RoomAuthSession>(OPEN_DEFAULT_SESSION);
  const [ready, setReady] = useState(false);

  const refresh = useCallback(async () => {
    const res = await api.getAuthSession();
    if (res.success && res.data) {
      setSession(res.data);
    }
    setReady(true);
  }, []);

  useEffect(() => {
    let active = true;
    const bootstrap = async () => {
      try {
        const url = new URL(window.location.href);
        const joinToken =
          url.searchParams.get("join")?.trim() ||
          url.searchParams.get("token")?.trim();

        if (joinToken) {
          const exchangeRes = await api.exchangeAuthToken(joinToken);
          url.searchParams.delete("join");
          url.searchParams.delete("token");
          window.history.replaceState(null, "", url.toString());

          if (active && exchangeRes.success && exchangeRes.data) {
            setSession(exchangeRes.data);
            setReady(true);
            return;
          }
        }

        const sessionRes = await api.getAuthSession();
        if (active && sessionRes.success && sessionRes.data) {
          setSession(sessionRes.data);
        }
      } catch {
        // Default to open session if unreachable (e.g., unit test stubs)
      } finally {
        if (active) {
          setReady(true);
        }
      }
    };

    void bootstrap();
    return () => {
      active = false;
    };
  }, []);

  const unlockWithToken = useCallback(async (token: string) => {
    const trimmed = token.trim();
    if (!trimmed) {
      return { ok: false, error: "請輸入房間權杖或管理員金鑰" };
    }
    const res = await api.exchangeAuthToken(trimmed);
    if (res.success && res.data) {
      setSession(res.data);
      return { ok: true };
    }
    return { ok: false, error: res.error || "金鑰驗證失敗" };
  }, []);

  const logout = useCallback(async () => {
    const res = await api.logoutAuth();
    if (res.success && res.data) {
      setSession(res.data);
    }
  }, []);

  return {
    session,
    ready,
    unlockWithToken,
    logout,
    refresh,
  };
}
