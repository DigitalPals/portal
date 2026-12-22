import { endSession } from "../data/sessions";
import { closeTab } from "../data/tabs";
import { errorText } from "../lib/util";
import { toast } from "../ui/toast";
import { openOverlay } from "./overlays";

/** Show why a change was refused. The change itself has already disappeared again. */
export const report = (work: Promise<unknown>): void => { work.catch((error) => toast(errorText(error), { kind: "error" })); };

/** The one question before a shell stops for good. `done` runs once it is gone. */
export function askToEnd(id: string, name: string, done?: () => void): void {
  openOverlay({
    kind: "ask", title: `End ${name}?`, text: "The shell and everything running in it stops. Its last output stays on your Hub for 14 days.",
    no: "Keep running", yes: "End session", icon: "stop",
    run: async () => { await endSession(id); closeTab(id); done?.(); },
  });
}
