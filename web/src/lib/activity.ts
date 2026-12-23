import type { Activity } from "../api/types";

// What a program said about itself, in words. The server writes the same in alerts
// (`says` in server/src/web/activity/terminal.rs).

/** Programs send a short name for other programs to read. */
const APPS: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex", kimi: "Kimi Code", "kimi-code": "Kimi Code" };
export const appName = (app: string): string => APPS[app] ?? app;

/** "Claude Code needs permission". The message of the program goes next to it. */
export function headline({ state, kind, app, title, message, needs_you }: Activity): string | undefined {
  const name = app && appName(app);
  const who = (name && title ? `${name} (${title})` : name || title) || "A program";
  switch (state) {
    case "blocked": return `${who} ${kind === "permission" ? "needs permission" : kind === "question" ? "has a question" : kind === "auth" ? "needs you to sign in" : "is waiting for you"}`;
    case "error": return `${who} failed`;
    case "done": return `${who} is done`;
    case "working": return `${who} is working`;
    case "idle": return undefined;
    // A notification that a program asked for, or the bell.
    default: return needs_you ? title ?? (message ? "Message from a program" : "The bell rang") : undefined;
  }
}
