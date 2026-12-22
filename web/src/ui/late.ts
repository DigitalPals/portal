import { toast } from "./toast";

// For the parts that load after the first page.

export const whenIdle = (run: () => void): void => { (window.requestIdleCallback ?? ((go: () => void) => setTimeout(go, 300)))(run); };

/** After a server update the files this page would load next are gone. */
export const isUpdate = (error: unknown): boolean => /module|preload/i.test(String(error));
export const reload = { label: "Reload", run: () => location.reload() };

export function didNotOpen(error: unknown): void {
  console.error(error);
  toast(isUpdate(error) ? "Portal was updated. Reload to go on." : `This did not open. ${String(error)}`, { kind: "error", action: reload });
}
