import { createContext, useContext, useMemo, type ReactNode } from "react";
import { Toaster, toast as sonner } from "sonner";

// sonner does the stacking, hover fan-out, pause on hover and swipe; this file keeps the app's
// useToast() shape so call sites never import sonner themselves

type ToastKind = "info" | "success" | "error";

/** how a toast went away: its timer ran out, it was clicked away or replaced, or its action ran */
export type ToastCloseReason = "timeout" | "dismiss" | "action";

export interface ToastOptions {
  action?: { label: string; onClick: () => void };
  /** runs once, however the toast goes away. an undo toast commits on anything but "action" */
  onClose?: (reason: ToastCloseReason) => void;
  /** small picture on the left, a file path or url */
  thumb?: string | null;
}

interface ToastApi {
  show: (message: ReactNode, kind?: ToastKind, durationMs?: number, opts?: ToastOptions) => number;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used within <ToastProvider>");
  return ctx;
}

let seq = 0;

function show(message: ReactNode, kind: ToastKind = "info", durationMs = 3200, opts?: ToastOptions): number {
  const id = ++seq;
  // sonner reports a dismiss after an action too (toast.dismiss below), first reason wins
  let settled = false;
  const settle = (reason: ToastCloseReason) => {
    if (settled) return;
    settled = true;
    try {
      opts?.onClose?.(reason);
    } catch (err) {
      console.error("[toast] onClose failed", err);
    }
  };
  const thumb = opts?.thumb ? (/^(https?|file|data|blob):/.test(opts.thumb) ? opts.thumb : `file://${opts.thumb}`) : null;
  sonner.custom(
    () => (
      <div className={`toast toast-${kind}${thumb ? " has-thumb" : ""}`} onClick={() => sonner.dismiss(id)}>
        {thumb ? <img className="toast-thumb" src={thumb} alt="" draggable={false} /> : null}
        <span className="toast-msg">{message}</span>
        {opts?.action ? (
          <button
            type="button"
            className="toast-action"
            onClick={(e) => {
              e.stopPropagation();
              settle("action");
              opts.action!.onClick();
              sonner.dismiss(id);
            }}
          >
            {opts.action.label}
          </button>
        ) : null}
        {durationMs > 0 ? (
          <span className="toast-countdown" style={{ animationDuration: `${durationMs}ms` }} aria-hidden="true" />
        ) : null}
      </div>
    ),
    {
      id,
      duration: durationMs > 0 ? durationMs : Infinity,
      onAutoClose: () => settle("timeout"),
      onDismiss: () => settle("dismiss"),
    },
  );
  return id;
}

const api: ToastApi = { show, dismiss: (id) => void sonner.dismiss(id) };

export function ToastProvider({ children }: { children: ReactNode }) {
  const value = useMemo(() => api, []);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <Toaster
        theme="dark"
        position="bottom-right"
        offset={20}
        gap={8}
        visibleToasts={4}
        // above modals' backdrop (4000) is too much, toasts sat at 300 before and the player is 3000
        style={{ zIndex: 300, ["--width" as string]: "370px" }}
      />
    </ToastContext.Provider>
  );
}
