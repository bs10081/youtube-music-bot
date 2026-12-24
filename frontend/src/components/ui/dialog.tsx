import * as React from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

interface DialogContextValue {
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  titleId: string;
  descriptionId: string;
}

const DialogContext = React.createContext<DialogContextValue>({
  open: false,
  titleId: "",
  descriptionId: "",
});

export function Dialog({
  open = false,
  onOpenChange,
  children,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const titleId = React.useId();
  const descriptionId = React.useId();

  return (
    <DialogContext.Provider value={{ open, onOpenChange, titleId, descriptionId }}>
      {children}
    </DialogContext.Provider>
  );
}

export const DialogContent = React.forwardRef<
  HTMLDialogElement,
  { className?: string; children: React.ReactNode }
>(({ className, children }, forwardedRef) => {
  const { open, onOpenChange, titleId, descriptionId } =
    React.useContext(DialogContext);
  const localRef = React.useRef<HTMLDialogElement | null>(null);

  const setRef = React.useCallback(
    (node: HTMLDialogElement | null) => {
      localRef.current = node;
      if (typeof forwardedRef === "function") forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef],
  );

  React.useEffect(() => {
    const el = localRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        try {
          el.showModal?.();
        } catch {
          el.setAttribute("open", "");
        }
      }
    } else if (el.open) {
      el.close?.();
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={setRef}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(e) => {
        e.preventDefault();
        onOpenChange?.(false);
      }}
      onClick={(e) => {
        if (e.target === localRef.current) onOpenChange?.(false);
      }}
      className={cn("res-dialog", className)}
    >
      <div className="res-dialog-surface">{children}</div>
    </dialog>
  );
});
DialogContent.displayName = "DialogContent";

export function DialogTitle({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const { titleId } = React.useContext(DialogContext);
  return (
    <h2 id={titleId} className={cn("res-dialog-title", className)}>
      {children}
    </h2>
  );
}

export function DialogDescription({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const { descriptionId } = React.useContext(DialogContext);
  return (
    <p id={descriptionId} className={cn("res-dialog-desc", className)}>
      {children}
    </p>
  );
}

export function DialogClose({ className }: { className?: string }) {
  const { onOpenChange } = React.useContext(DialogContext);
  return (
    <button
      type="button"
      onClick={() => onOpenChange?.(false)}
      aria-label="關閉"
      className={cn("res-dialog-close", className)}
    >
      <X size={15} aria-hidden="true" />
    </button>
  );
}
