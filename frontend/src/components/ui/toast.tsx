import * as React from "react";
import { X } from "lucide-react";

type ToastType = "success" | "error" | "info";

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
}

interface ToastContextValue {
  showToast: (options: {
    message: string;
    type?: ToastType;
    duration?: number;
  }) => void;
}

const ToastContext = React.createContext<ToastContextValue>({
  showToast: () => {},
});

let nextToastId = 1;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<ToastItem[]>([]);

  const dismiss = React.useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = React.useCallback(
    ({
      message,
      type = "info",
      duration = 3200,
    }: {
      message: string;
      type?: ToastType;
      duration?: number;
    }) => {
      const id = nextToastId++;
      setToasts((prev) => [...prev.slice(-2), { id, message, type }]);
      window.setTimeout(() => dismiss(id), duration);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed bottom-5 right-5 z-[120] flex flex-col gap-2"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role="status"
            className="pointer-events-auto flex items-center gap-3 rounded-[5px] border border-[var(--hairline-strong)] bg-[var(--modal-bg)] px-3.5 py-2.5 text-xs font-medium text-[var(--ink)] shadow-[0_18px_40px_rgba(0,0,0,0.45)]"
          >
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{
                background:
                  toast.type === "error"
                    ? "var(--signal-err)"
                    : toast.type === "success"
                      ? "var(--signal-ok)"
                      : "var(--vermilion)",
              }}
            />
            <span>{toast.message}</span>
            <button
              type="button"
              onClick={() => dismiss(toast.id)}
              aria-label="關閉通知"
              className="ml-1 border-0 bg-transparent p-0.5 text-[var(--ink-3)] hover:text-[var(--ink)]"
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return React.useContext(ToastContext);
}
