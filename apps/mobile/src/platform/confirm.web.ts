// Web build of ./confirm.ts: the browser's own confirm dialog (OK = the action, Cancel = cancel).
import type { ConfirmOptions } from "./confirm";

export type { ConfirmOptions } from "./confirm";

export function confirmAction(o: ConfirmOptions): void {
  const ok = typeof window !== "undefined" && window.confirm(`${o.title}\n\n${o.message}`);
  if (ok) o.onConfirm();
}
