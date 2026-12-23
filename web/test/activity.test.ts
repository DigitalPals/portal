import "./browser";
import { describe, expect, it, vi } from "vitest";
import type { Activity, Session } from "../src/api/types";
import { markOf } from "../src/data/sessions";
import { headline } from "../src/lib/activity";

const session = (activity?: Activity) => ({ session_id: "1", active: true, activity }) as Session;

describe("what a program says about itself", () => {
  // The same words as in alerts: `says` in server/src/web/activity/terminal.rs.
  it.each<[Activity, string | undefined]>([
    [{ state: "blocked", kind: "permission", app: "claude-code" }, "Claude Code needs permission"],
    [{ state: "blocked", kind: "question", app: "kimi-code" }, "Kimi Code has a question"],
    [{ state: "blocked", kind: "auth", app: "brew" }, "brew needs you to sign in"],
    [{ state: "blocked" }, "A program is waiting for you"],
    [{ state: "blocked", app: "deploy", title: "EU West", kind: "question" }, "deploy (EU West) has a question"],
    [{ state: "working", app: "codex" }, "Codex is working"],
    [{ state: "done", title: "cargo build" }, "cargo build is done"],
    [{ state: "error", title: "cargo build" }, "cargo build failed"],
    [{ state: "idle", app: "codex" }, undefined],
    [{ needs_you: true, title: "CI", message: "All green" }, "CI"],
    [{ needs_you: true, message: "Build done" }, "Message from a program"],
    [{ needs_you: true }, "The bell rang"],
    [{ window_title: "htop" }, undefined],
    [{}, undefined],
  ])("%j", (activity, text) => expect(headline(activity)).toBe(text));

  it("has a sign of its own for every state, for who sees no colours", () => {
    // A question that somebody has seen is still open, but does not call for attention any more.
    const states: Activity[] = [{ state: "blocked", needs_you: true }, { state: "blocked" }, { state: "working" }, { state: "done", needs_you: true }, { state: "error", needs_you: true }];
    const marks = states.map((activity) => markOf(session(activity))!);
    expect(marks.map(([, text]) => text)).toEqual(["needs you", "waiting", "working", "done", "failed"]);
    expect(new Set(marks.map(([, , sign]) => sign)).size).toBe(5);
    expect(markOf(session({ needs_you: true }))![1]).toBe("needs you");
    for (const quiet of [undefined, session(), session({ state: "idle", app: "codex" }), session({ window_title: "~" })]) expect(markOf(quiet)).toBeUndefined();
  });
});

describe("whether somebody looks at Portal", () => {
  it("ends when nobody touches it, and starts again with a touch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { page, windowEvents } = await import("./browser");
    Object.assign(page, { hasFocus: () => true, visibilityState: "visible" });
    vi.resetModules();
    const { AWAY, looking } = await import("../src/lib/attention");
    const fire = (target: EventTarget, type: string) => target.dispatchEvent(new Event(type));
    expect(looking()).toBe(true);
    vi.advanceTimersByTime(AWAY - 1000);
    fire(windowEvents, "keydown");
    vi.advanceTimersByTime(AWAY - 1000);
    expect(looking()).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(looking()).toBe(false);
    fire(windowEvents, "pointermove");
    expect(looking()).toBe(true);
    // Another window, or another tab of the browser.
    Object.assign(page, { hasFocus: () => false });
    fire(windowEvents, "blur");
    fire(windowEvents, "pointermove");
    expect(looking()).toBe(false);
    Object.assign(page, { hasFocus: () => true, visibilityState: "hidden" });
    fire(page, "visibilitychange");
    vi.advanceTimersByTime(10 * AWAY);
    expect(looking()).toBe(false);
    // Coming back is enough, also without a touch.
    Object.assign(page, { visibilityState: "visible" });
    fire(page, "visibilitychange");
    expect(looking()).toBe(true);
    vi.useRealTimers();
  });
});
