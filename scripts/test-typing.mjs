// End-to-end check of typing with a keyboard on Android, in a real Chromium against a real Portal
// server, a real SSH server and bash. Such a keyboard presses no keys: it changes the text in a
// field, a word at a time, and changes it again later. This does what Gboard and others do through
// Chrome, and compares what the program in the terminal got with what a person meant.
//
//   npm ci --prefix web && npm run build --prefix web && cargo build -p portal
//   nix develop --command node scripts/test-typing.mjs target/debug/portal
//
// The same needs as scripts/test-web-client.mjs. SHOTS=folder saves screenshots.
import { sleep } from "./chromium.mjs";
import { check, js, lines, openPortal } from "./fixture.mjs";

const portal = await openPortal(process.argv[2] || "target/debug/portal");
const { page, evaluate, waitFor, click, type, enter, ask, output, printed, connected, problems, shot } = portal;
const FIELD = `document.querySelector(".term[data-in-use] .xterm-helper-textarea")`;

/** A key without a name goes down, the keyboard changes the field, and the key comes up. */
async function change(run) {
  const key = { key: "Unidentified", code: "", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 };
  await page("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
  await run();
  await page("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}
/** The words that the keyboard is still thinking about. `over`: a word that was finished before. */
const compose = (text, over) => change(() => page("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length, ...(over && { replacementStart: over[0], replacementEnd: over[1] }) }));
const commit = (text) => change(() => page("Input.insertText", { text }));
/** Somebody takes a moment to get to Enter. */
const pressEnter = async () => { await sleep(80); await enter(); };
/**
 * A text and Enter, faster than a finger. Chrome makes this of a text with a new line behind it, from the keyboard's
 * own clipboard. `over`: how many letters before it go first, as a correction does.
 */
const atOnce = (text, over = 0) => evaluate(`(() => {
  const field = ${FIELD}, at = field.selectionStart;
  if (${over}) { field.setSelectionRange(at - ${over}, at); document.execCommand("delete"); }
  document.execCommand("insertText", false, ${js(text)});
  const key = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }), goes = document.activeElement.dispatchEvent(key);
  // A browser presses the button that has the focus.
  if (goes && document.activeElement.matches("button")) document.activeElement.click();
})()`);
/** Letter by letter, and at the end maybe another word than what was typed. */
const word = async (text, becomes = text + " ") => { for (let n = 1; n <= text.length; n++) await compose(text.slice(0, n)); await commit(becomes); };
/** One event for `n` UTF-16 units. */
const deleteBefore = (n) => change(() => evaluate(`(() => { const field = ${FIELD}, at = field.selectionStart; field.setSelectionRange(Math.max(0, at - ${n}), at); document.execCommand("delete"); })()`));
const caret = async (at) => { await evaluate(`${FIELD}.setSelectionRange(${at}, ${at})`); await sleep(80); };
/** This one is a real key on most keyboards. */
const backspace = async () => { for (const type of ["rawKeyDown", "keyUp"]) await page("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }); };

let id, round = 0;
/** What a program gets that reads a line like a shell does. `before`: what is on that line already, as after an arrow key. */
async function gets(what, meant, keys, { before = "", flags = "-e" } = {}) {
  const n = ++round;
  await commit(`IFS= read -r ${flags} ${before && `-i ${js(before)} `}x; printf 'GOT${n}<%s>\\n' "$x"`);
  await pressEnter();
  await sleep(300);
  await keys();
  await sleep(150);
  await pressEnter();
  let got;
  for (let i = 0; i < 40 && got === undefined; i++, await sleep(100)) got = new RegExp(`\\nGOT${n}<([^\\n]*)>`).exec(lines(await output(id)).join("\n"))?.[1];
  check(got === meant, `${what}: ${js(got)}${got === meant ? "" : `, and not ${js(meant)}`}`);
}

try {
  await page("Emulation.setDeviceMetricsOverride", { width: 412, height: 860, deviceScaleFactor: 1, mobile: true });
  await page("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await page("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] });
  // As Chrome says it with "Desktop site" on: a computer with Linux. Only the finger tells that it is none.
  await page("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36" });
  await page("Page.addScriptToEvaluateOnNewDocument", { source: "{ const Real = WebSocket; window.sockets = []; window.WebSocket = class extends Real { constructor(...all) { super(...all); sockets.push(this); } }; }" });
  await page("Page.reload");
  await click("test server", ".host-main");
  await click("Trust and connect");
  await waitFor(`${FIELD} && document.querySelector(".term-keys")`, "the terminal");
  await sleep(800);
  await evaluate(`${FIELD}.focus()`);
  id = await connected();
  await commit("export LC_ALL=C.UTF-8");
  await pressEnter();

  await gets("words, with a space after each", "hello big world ", async () => { await word("hello"); await word("big"); await word("world"); });
  await gets("a correction at the space", "the cat ", async () => { await word("teh", "the "); await word("cat"); });
  await gets("a correction that is taken back", "teh", async () => { await word("teh", "the "); await deleteBefore(4); await commit("teh"); });
  await gets("a glide, where the next word brings the space", "hello world", async () => { await compose("hello"); await commit("hello "); await compose("world"); await commit("world"); });
  await gets("a suggestion for an earlier word", "git push origin", async () => { await word("git"); await word("psuh"); await word("origin", "origin"); await caret(6); await compose("push", [4, 8]); await commit("push"); });
  await gets("a letter in the middle, after a swipe on the space bar", "hello world", async () => { await word("hello"); await word("wrld", "wrld"); await caret(7); await commit("o"); });
  await gets("a voice that changes its mind", "How are you doing today? ", async () => { for (const text of ["how", "how our", "how are you", "how are you doing to day"]) await compose(text); await commit("How are you doing today? "); });
  await gets("two spaces for a full stop", "done. ", async () => { await word("done"); await deleteBefore(1); await commit(". "); });
  await gets("a smile that goes away again", "ab", async () => { await commit("ab"); await commit("😀"); await deleteBefore(2); });
  await gets("a heart, which is two signs of which one has no width", "ab", async () => { await commit("ab"); await commit("❤️"); await deleteBefore(2); });
  await gets("a thumb with a colour", "ab", async () => { await commit("ab"); await commit("👍🏽"); await deleteBefore(4); });
  await gets("Backspace from what was typed into what was there", "ls -l", async () => { await commit("foo"); for (let n = 0; n < 4; n++) await backspace(); }, { before: "ls -la" });
  await gets("Backspace at the start of what was typed", "ls -lfoo", async () => { await commit("foo"); await caret(0); await backspace(); }, { before: "ls -la" });
  await gets("a password that nobody sees, with a slip", "hunter2", async () => { for (const text of ["h", "hu", "hun", "hunr", "hun", "hunt", "hunte", "hunter", "hunter2"]) await compose(text); await commit("hunter2"); }, { flags: "-s" });
  await gets("a line from the keyboard's clipboard", "echo one", async () => { await atOnce("echo one"); await sleep(200); check(!lines(await output(id)).join("\n").includes(`\nGOT${round}<`), "a new line behind it does not run it"); });
  await gets("a correction and Enter in one go", "the", async () => { await commit("teh"); await sleep(80); await atOnce("the", 3); await sleep(200); check(lines(await output(id)).join("\n").includes(`\nGOT${round}<the>`), "Enter counts behind a correction"); });
  // Lines are a question when the program would run each of them at once. The Enter behind them must not answer it.
  await gets("lines from the keyboard's clipboard", "", async () => {
    await atOnce("echo one\necho two");
    await waitFor("document.querySelector('.term-paste')", "the question");
    await sleep(200);
    check(await evaluate("!!document.querySelector('dialog[open]')"), "the question about them waits for an answer");
    await click("Cancel", "dialog button");
    await waitFor(`!document.querySelector("dialog[open]") && document.activeElement === ${FIELD}`, "the terminal");
  }, { flags: "-s" });

  // The phone wakes up and somebody types before the terminal is connected again. Those letters are gone, and nothing else is.
  await gets("typing while it reconnects", "echo keep the ", async () => {
    await commit("echo keep ");
    await sleep(200);
    await evaluate("sockets.at(-1).close()");
    await sleep(60);
    for (const text of ["t", "te", "teh"]) await compose(text);
    check(await evaluate("!!document.querySelector('.term-pill')"), "a terminal says at once that typing is paused");
    await waitFor("!document.querySelector('.term-pill')", "the connection", 15000);
    await sleep(300);
    await commit("the ");
  });

  // A message that is half written survives the end of its session.
  await click("Write a message", ".term-keys button");
  await waitFor(`document.activeElement?.closest(".term-compose") !== null`, "the text box");
  await type("a long message that somebody dictated");
  await ask(`/api/sessions/${id}`, { method: "DELETE" });
  await waitFor("document.querySelector('.term-ended')", "the end of the session");
  const written = () => evaluate(`document.querySelector(".term-compose textarea")?.value`);
  check(await written() === "a long message that somebody dictated", "a half written message stays when its session ends");
  await shot("1-ended");
  await click("New session", ".term button");
  await waitFor(`document.querySelector(".term-keys") && !document.querySelector(".term-ended")`, "the new session");
  check(await written() === "a long message that somebody dictated", "and goes along to the new one");

  const unexpected = problems.filter((text) => !/WebSocket connection to|status of 401|status of 404 .*(favicon|\/output)/.test(text));
  check(unexpected.length === 0, `no errors in the console${unexpected.length ? ": " + unexpected.join("\n") : ""}`);
  console.log("PASS: a phone keyboard types what people mean");
} catch (error) {
  await shot("failed");
  if (problems.length) console.error("console:", problems.join("\n"));
  throw error;
} finally {
  await portal.close();
}
