import { useEffect, useRef, useState } from "react";
import { api } from "@/services/api";
import { useLibraryStore, getCurrentDevice } from "@/stores/libraryStore";
import { detectDeviceInfo } from "@/utils/device-info";
import { toSyncedLibraryPayload } from "@/utils/librarySync";
import { getWebSocketUrl } from "@/utils/websocket-url";
import type { SyncSessionDevice, SyncedLibraryPayload } from "@/types/library";

const SNAPSHOT_SYNC_DEBOUNCE_MS = 500;

/**
 * 修正歷史同步風暴根因：
 * 1. bootstrap 只於 (ready, currentDeviceId) 就緒時執行一次（不再依賴 syncSessionId / deviceToken / profileName 觸發遞迴迴圈）
 * 2. 曲庫快照持久化於伺服器 SQLite（/ws/sync + 離線啟動即下發），兩台裝置不同時在線也能同步
 */
export function useLibrarySync(): void {
  const [socketAttempt, setSocketAttempt] = useState(0);
  const snapshot = useLibraryStore((state) => state.snapshot);
  const ready = useLibraryStore((state) => state.ready);
  const syncStatus = useLibraryStore((state) => state.syncStatus);
  const setSyncStatus = useLibraryStore((state) => state.setSyncStatus);
  const applySyncSession = useLibraryStore((state) => state.applySyncSession);
  const updatePairedDevices = useLibraryStore((state) => state.updatePairedDevices);
  const updateProfileName = useLibraryStore((state) => state.updateProfileName);
  const refreshCurrentDevice = useLibraryStore((state) => state.refreshCurrentDevice);
  const mergeRemoteSnapshot = useLibraryStore((state) => state.mergeRemoteSnapshot);
  const removeSyncSession = useLibraryStore((state) => state.removeSyncSession);

  const socketRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snapshotSyncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const lastSentPayloadRef = useRef<string | null>(null);
  const bootstrappedDeviceRef = useRef<string | null>(null);

  const currentDevice = getCurrentDevice(snapshot);
  const currentDeviceId = currentDevice?.id ?? null;
  const snapshotProfileId = snapshot?.profileId ?? "";
  const snapshotProfileName = snapshot?.profileName ?? "未命名使用者";
  const snapshotSessionId = snapshot?.syncSessionId ?? null;
  const snapshotDeviceToken = snapshot?.syncDeviceToken ?? null;

  const sendSnapshot = (
    nextSnapshot = useLibraryStore.getState().snapshot,
    options: { force?: boolean } = {},
  ): void => {
    if (
      !nextSnapshot?.syncSessionId ||
      socketRef.current?.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    const payload = toSyncedLibraryPayload(nextSnapshot);
    const serializedPayload = JSON.stringify(payload);

    if (!options.force && serializedPayload === lastSentPayloadRef.current) {
      return;
    }

    lastSentPayloadRef.current = serializedPayload;
    socketRef.current.send(
      JSON.stringify({
        type: "sync_snapshot",
        sessionId: nextSnapshot.syncSessionId,
        sourceDeviceId: nextSnapshot.deviceId,
        payload,
      }),
    );
  };

  // Bootstrap 僅在裝置首次就緒時跑一次（杜絕每次 applySyncSession 觸發無窮迴圈）
  useEffect(() => {
    if (!ready || !currentDeviceId) {
      return;
    }

    if (bootstrappedDeviceRef.current === currentDeviceId) {
      return;
    }
    bootstrappedDeviceRef.current = currentDeviceId;

    let cancelled = false;

    async function bootstrapSyncSession() {
      const current = useLibraryStore.getState().snapshot;
      if (!current) return;

      setSyncStatus("connecting", { error: null });
      const runtimeDevice = await detectDeviceInfo();
      if (cancelled) return;

      await refreshCurrentDevice({
        kind: runtimeDevice.kind,
        reportedName: runtimeDevice.reportedName,
        metadata: runtimeDevice.metadata,
      });

      const devicePayload = {
        id: current.deviceId,
        name: runtimeDevice.legacyName,
        kind: runtimeDevice.kind,
        reportedName: runtimeDevice.reportedName,
        metadata: runtimeDevice.metadata,
      };

      let response = await api.createSyncSession({
        sessionId: current.syncSessionId,
        deviceToken: current.syncDeviceToken,
        profileId: current.profileId,
        profileName: current.profileName,
        device: devicePayload,
      });

      if (cancelled) return;

      // 若舊 session 已失效，單次安全重建（絕不遞迴重試）
      if (
        !response.success &&
        current.syncSessionId &&
        (response.code === "SYNC_SESSION_NOT_FOUND" ||
          response.code === "SYNC_REPAIR_REQUIRED")
      ) {
        await removeSyncSession();
        response = await api.createSyncSession({
          sessionId: null,
          deviceToken: null,
          profileId: current.profileId,
          profileName: current.profileName,
          device: devicePayload,
        });
      }

      if (cancelled) return;

      if (!response.success || !response.data) {
        setSyncStatus("error", {
          error: response.error || "無法建立同步 session",
        });
        return;
      }

      await applySyncSession({
        ...response.data,
        pairCode: response.data.pairCode,
        profileName:
          String((response.data as { profileName?: unknown }).profileName ?? "").trim() ||
          current.profileName,
      });
    }

    void bootstrapSyncSession();

    return () => {
      cancelled = true;
    };
  }, [
    applySyncSession,
    currentDeviceId,
    ready,
    refreshCurrentDevice,
    removeSyncSession,
    setSyncStatus,
  ]);

  // WebSocket 同步通道（只依賴 sessionId / deviceToken / currentDeviceId）
  useEffect(() => {
    if (!ready || !snapshotSessionId || !snapshotDeviceToken || !currentDeviceId) {
      return;
    }

    const ws = new WebSocket(getWebSocketUrl("/ws/sync"));
    let closedIntentionally = false;
    socketRef.current = ws;

    ws.onopen = () => {
      reconnectAttemptsRef.current = 0;

      void (async () => {
        const runtimeDevice = await detectDeviceInfo();
        if (closedIntentionally || ws.readyState !== WebSocket.OPEN) return;

        ws.send(
          JSON.stringify({
            type: "sync_register",
            sessionId: snapshotSessionId,
            deviceId: currentDeviceId,
            deviceName: runtimeDevice.legacyName,
            deviceKind: runtimeDevice.kind,
            deviceToken: snapshotDeviceToken,
            reportedName: runtimeDevice.reportedName,
            deviceMetadata: runtimeDevice.metadata,
          }),
        );
      })();
    };

    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data) as Record<string, unknown>;

        switch (message.type) {
          case "sync_registered":
            if (Array.isArray(message.devices)) {
              void updatePairedDevices(message.devices as SyncSessionDevice[]);
            }
            setSyncStatus("connected", {
              pairCode: String(message.pairCode ?? ""),
              error: null,
            });
            sendSnapshot(undefined, { force: true });
            break;

          case "sync_devices":
            if (Array.isArray(message.devices)) {
              void updatePairedDevices(message.devices as SyncSessionDevice[]);
            }
            break;

          case "sync_snapshot_request":
            sendSnapshot(undefined, { force: true });
            break;

          case "sync_snapshot":
            if (message.payload) {
              void mergeRemoteSnapshot(message.payload as SyncedLibraryPayload);
            }
            break;

          case "sync_revoked":
            void removeSyncSession().then(() => {
              setSyncStatus("error", {
                error: "此裝置已被移出同步 session，請重新配對",
              });
            });
            break;

          case "sync_profile_updated":
            void updateProfileName(
              String(message.profileName ?? snapshotProfileName ?? "").trim() ||
                "未命名使用者",
            );
            break;

          case "sync_error":
            setSyncStatus("error", {
              error: String(message.error ?? "同步連線發生錯誤"),
            });
            break;

          default:
            break;
        }
      } catch {
        setSyncStatus("error", { error: "同步訊息解析失敗" });
      }
    };

    ws.onclose = () => {
      socketRef.current = null;
      if (closedIntentionally) return;

      if (reconnectAttemptsRef.current >= 5) {
        setSyncStatus("error", { error: "同步連線中斷" });
        return;
      }

      const delay = Math.min(1000 * 2 ** reconnectAttemptsRef.current, 8000);
      reconnectAttemptsRef.current += 1;
      reconnectTimeoutRef.current = setTimeout(() => {
        setSyncStatus("connecting", { error: null });
        setSocketAttempt((attempt) => attempt + 1);
      }, delay);
    };

    return () => {
      closedIntentionally = true;
      ws.close();
      socketRef.current = null;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      if (snapshotSyncTimeoutRef.current) {
        clearTimeout(snapshotSyncTimeoutRef.current);
        snapshotSyncTimeoutRef.current = null;
      }
    };
  }, [
    currentDeviceId,
    mergeRemoteSnapshot,
    ready,
    removeSyncSession,
    setSyncStatus,
    snapshotDeviceToken,
    snapshotProfileId,
    snapshotProfileName,
    snapshotSessionId,
    socketAttempt,
    updatePairedDevices,
    updateProfileName,
  ]);

  // 曲庫異動時防抖推送並由伺服器 SQLite 持久化
  useEffect(() => {
    if (
      !ready ||
      !snapshotSessionId ||
      !snapshot ||
      syncStatus !== "connected" ||
      socketRef.current?.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    if (snapshotSyncTimeoutRef.current) {
      clearTimeout(snapshotSyncTimeoutRef.current);
    }

    snapshotSyncTimeoutRef.current = setTimeout(() => {
      sendSnapshot(snapshot);
      snapshotSyncTimeoutRef.current = null;
    }, SNAPSHOT_SYNC_DEBOUNCE_MS);

    return () => {
      if (snapshotSyncTimeoutRef.current) {
        clearTimeout(snapshotSyncTimeoutRef.current);
        snapshotSyncTimeoutRef.current = null;
      }
    };
  }, [ready, snapshot, snapshotSessionId, syncStatus]);
}
