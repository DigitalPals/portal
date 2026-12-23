// The terminal itself, in a real Chromium against a real Portal and a real shell: terminals
// beside each other, Shift+Enter, links to "localhost", and a phone with an Android
// keyboard, its extra keys and the text box.
//
//   npm ci --prefix web && npm run build --prefix web && cargo build -p portal
//   nix develop --command node scripts/test-terminal.mjs target/debug/portal
//
// SHOTS=folder saves screenshots.
import { writeFileSync } from "node:fs";
import { sleep } from "./chromium.mjs";
import { check, js, lines, openPortal } from "./fixture.mjs";

const portal = await openPortal(process.argv[2] || "target/debug/portal");
const { page, evaluate, waitFor, click, field, see, type, press, enter, sessions, printed, output, connected, shot, problems } = portal;
/** End the program with Ctrl+C. What is typed before the shell is back gets lost. */
const quit = async () => { await press("c", "KeyC", 67, 2); await sleep(400); };
/** Typed at a prompt of the terminal in use. */
/** On a phone an Enter that comes faster than a finger belongs to a paste, see terminal/typing.ts. */
const run = async (command) => { await type(command); await sleep(50); await enter(); };
/** The shell waits for a command. What is typed earlier it takes as plain text. */
const prompt = async (id) => { for (let i = 0; i < 100 && !(await output(id)).endsWith("$ "); i++) await sleep(50); };

try {
  // 1. Two shells beside each other.
  await click("test server", ".host-main");
  await click("Trust and connect");
  const left = await connected();
  await run("echo left-$((6 * 7)); stty size");
  await printed(left, "left-42");
  const columns = async (id) => Number(lines(await output(id)).findLast((line) => /^\d+ \d+$/.test(line)).split(" ")[1]);
  await sleep(300);
  const wide = await columns(left);
  await press("|", "Backslash", 220, 2 | 8);
  await see("New session on test server");
  await enter();
  const right = await waitFor(`(() => { const at = document.activeElement?.closest(".term")?.id.slice(6); return at && at !== ${js(left)} && at; })()`, "the second terminal", 20000).then(connected);
  await run("echo right-$((6 * 7)); stty size");
  await printed(right, "right-42");
  await sleep(300);
  check(left !== right && (await sessions()).length === 2, "a second shell opens beside the first");
  check(Math.abs(await columns(right) - wide / 2) < 6, `each gets half of the width (${wide} became ${await columns(right)})`);
  await shot("1-beside");
  await press("ArrowLeft", "ArrowLeft", 37, 2 | 8);
  check(await waitFor(`document.activeElement?.closest(".term")?.id === ${js(`panel-${left}`)} && ${js(left)}`, "the focus on the left") === left, "Ctrl+Shift+Left goes to the terminal on that side");
  await run("echo again; stty size");
  await printed(left, "again");
  await sleep(300);
  check(Math.abs(await columns(left) - wide / 2) < 6, "the first shell knows its new size");
  await page("Page.reload");
  await sleep(300);
  await connected();
  check(await evaluate("document.querySelectorAll('.term:not([hidden])').length") === 2, "both are there after a reload");

  // In a text field the same keys select words. Typing must not end up in another shell.
  await click("Session menu", "button");
  await click("Write a message", ".menu-item");
  await waitFor(`document.activeElement?.closest(".term-compose") !== null`, "the text box");
  await type("two words");
  await press("ArrowLeft", "ArrowLeft", 37, 2 | 8);
  await press("ArrowRight", "ArrowRight", 39, 2 | 8);
  await press("ArrowLeft", "ArrowLeft", 37, 2 | 8);
  check(await evaluate(`document.activeElement?.closest(".term-compose") !== null && document.querySelector(".term-compose textarea").value === "two words"`), "but in a text field the same keys stay in the field");
  await press("Escape", "Escape", 27);
  await connected();

  // Closing another terminal does not move the typing. Four fit, and a fifth hides none of them.
  const more = async () => { const known = await evaluate("[...document.querySelectorAll('.term')].map((node) => node.id)"); await press("|", "Backslash", 220, 2 | 8); await see("New session on test server"); await enter(); const id = await waitFor(`(() => { const at = document.activeElement?.closest(".term")?.id; return at && !${js(known)}.includes(at) && at.slice(6); })()`, "one more terminal", 20000); return connected(id); };
  const third = await more();
  await evaluate(`document.querySelector(${js(`#panel-${left} .xterm-helper-textarea`)}).focus()`);
  await sleep(100);
  const at = await evaluate(`(() => { const box = document.querySelector(${js(`#panel-${third} .term-head [aria-label^="Close"]`)}).getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await page("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
  await waitFor(`!document.getElementById(${js(`panel-${third}`)})`, "the third one to go");
  await sleep(200);
  check(await evaluate(`document.activeElement?.closest(".term")?.id`) === `panel-${left}`, "closing another terminal leaves the typing where it was");
  await more();
  await more();
  await press("|", "Backslash", 220, 2 | 8);
  await see("There is no room for a fifth terminal.");
  check(await evaluate("document.querySelectorAll('.term:not([hidden])').length") === 4, "four terminals fit, and a fifth does not hide them");
  for (let n = 0; n < 2; n++) { await press("e", "KeyE", 69, 2 | 8); await sleep(300); }
  // A message over a form can lead to a question. The form goes in its own way, and offers its text back.
  await click("Hosts");
  await click("New host");
  await field("Address", "half.example");
  await sleep(450);
  await click("End session", ".toast button");
  await see("Your changes are not saved.");
  await click("Keep running", "dialog button");
  await sleep(450);
  await click("Continue editing", ".toast button");
  await waitFor("[...document.querySelectorAll('dialog[open] input')].some((input) => input.value === 'half.example')", "the form with its text");
  check(await evaluate("document.querySelectorAll('dialog[open]').length") === 1, "a message that leads away loses nothing of a form");
  await click("Cancel", "dialog button");
  await click("test server", `#tab-${left}, #tab-${left} *`);
  await evaluate(`document.querySelector(${js(`#panel-${left} .xterm-helper-textarea`)}).focus()`);
  await connected();

  // 2. Shift+Enter: plain for bash, long for a program that asks.
  await run("cat -v");
  await press("Enter", "Enter", 13, 8, "\r");
  await run("bash-gets-enter");
  await printed(left, "bash-gets-enter");
  check(!/\^\[|13;2u/.test(await output(left)), "Shift+Enter is a plain Enter for a program that did not ask");
  await quit();
  await run("printf '\\033[>1u'; cat -v");
  await sleep(300);
  await press("Enter", "Enter", 13, 8, "\r");
  await enter();
  await printed(left, "^[[13;2u");
  check(true, "and has its own code for one that does");
  await quit();

  // 3. "localhost" in a terminal is the host, not this computer.
  await run("printf '\\033[<u'; clear; echo http://localhost:3000/app");
  await printed(left, "\nhttp://localhost:3000/app");
  await sleep(300);
  const link = await evaluate(`(() => { const box = document.querySelector(".term[data-in-use] .xterm-screen").getBoundingClientRect(); return { x: box.x + 60, y: box.y + 9 }; })()`);
  await page("Input.dispatchMouseEvent", { type: "mouseMoved", ...link });
  await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: link.x + 3, y: link.y });
  // Here the host is Portal's own computer, whose name in the browser is portal.localhost.
  check((await waitFor("document.querySelector('.term-link span')?.innerText", "the address under the pointer")) === "http://portal.localhost:3000/app", "a link to localhost leads to the host");

  // 4. A phone: one terminal at a time, and a keyboard that changes text instead of pressing keys.
  await page("Emulation.setDeviceMetricsOverride", { width: 412, height: 860, deviceScaleFactor: 1, mobile: true });
  await page("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await page("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] });
  await page("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36" });
  await page("Page.reload");
  await waitFor(`document.querySelector(".term-keys") && document.querySelector(".term[data-in-use] .xterm-helper-textarea")`, "the extra keys");
  check(await evaluate("document.querySelectorAll('.term:not([hidden])').length") === 1, "a phone shows one terminal");
  await waitFor(`!document.querySelector(".term[data-in-use]").matches(":has(.term-pill, .term-wait)")`, "the connection");
  await sleep(500);
  await evaluate(`document.querySelector(".term[data-in-use] .xterm-helper-textarea").focus()`);
  const compose = async (text) => page("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  await run("clear");
  await prompt(left);
  // "echo ph" is typed, and a suggestion makes "echo phone-ok" of it.
  for (const text of ["e", "ec", "ech", "echo"]) await compose(text);
  await type("echo ");
  for (const text of ["p", "ph", "phn", "phno"]) await compose(text);
  await type("phone-ok");
  await sleep(50);
  await enter();
  await printed(left, "\nphone-ok\n");
  check(lines(await output(left)).filter((line) => line.includes("echo ph")).length === 1, "a suggestion of the keyboard replaces only its word");
  // Tab completes the word that the keyboard still thinks about.
  await run(`mkdir -p ${portal.state}/unique-folder; cd ${portal.state}`);
  await prompt(left);
  for (const text of ["l", "ls"]) await compose(text);
  await type("ls ");
  for (const text of ["u", "un", "uni"]) await compose(text);
  await click("Tab", ".term-keys button");
  await sleep(300);
  check(lines(await output(left)).at(-1).trimEnd().endsWith("$ ls unique-folder/"), "Tab completes a word that is still being typed");
  await click("ctrl", ".term-keys button");
  await compose("c");
  await sleep(300);
  check(lines(await output(left)).at(-1).trimEnd() === "$", "Ctrl of the key bar works with the next letter");
  await click("More keys", ".term-keys button");
  await run("cat -v");
  for (const key of ["Shift Tab", "Page Up", "Home", "F5"]) await click(key, ".term-keys button");
  await enter();
  await printed(left, "^[[Z^[[5~^[[H^[[15~");
  check(true, "the extra keys send what a keyboard sends");
  await click("Control C", ".term-keys button");
  await sleep(400);
  await click("Write a message", ".term-keys button");
  await waitFor(`document.activeElement?.closest(".term-compose") !== null`, "the text box");
  await type("printf '%s-' one two\necho; echo box-$((6 * 7))");
  await shot("2-phone");
  await click("Send", ".term-compose button");
  await printed(left, "one-two-");
  await printed(left, "box-42");
  check(await evaluate(`document.querySelector(".term-compose textarea").value`) === "", "the text box sends several lines at once and is empty then");

  // While the text box is open, signs and paths go into it. A message over a dialog can be tapped.
  const written = () => evaluate(`document.querySelector(".term-compose textarea").value`);
  const before = (await output(left)).length;
  await type("look at ");
  await click("More keys", ".term-keys button");
  await click("~", ".term-keys button");
  await click("/", ".term-keys button");
  check(await written() === "look at ~/", "the signs of the key bar go into the text box");
  await evaluate(`(() => { const field = document.querySelector(".term-compose textarea"); field.value = "look at "; field.dispatchEvent(new Event("input", { bubbles: true })); field.setSelectionRange(8, 8); })()`);
  await click("Files", ".term-compose button");
  await waitFor(`document.querySelector(".files-path")?.innerText.includes("ph-")`, "the folder of the shell");
  const { root } = await page("DOM.getDocument");
  const { nodeId } = await page("DOM.querySelector", { nodeId: root.nodeId, selector: ".dialog input[type=file]" });
  writeFileSync(`${portal.state}/note.txt`, "a note");
  await page("DOM.setFileInputFiles", { files: [`${portal.state}/note.txt`], nodeId });
  await see("note.txt is on test server.");
  await shot("3-message-over-files");
  // A tap that comes with the message itself was meant for something else.
  await sleep(450);
  await click("Insert its path");
  await waitFor(`!document.querySelector("dialog[open]") && document.querySelector(".term-compose textarea").value.endsWith("/note.txt ")`, "the path in the text box, and the end of the dialog");
  check(/^look at \/\S+\/note\.txt $/.test(await written()), "a message over a dialog can be tapped, and the path goes into the text");
  check(!/~|note|look/.test((await output(left)).slice(before)), "and nothing of that went to the program behind it");

  // The page before the sign-in, and this script asking for output that is not there yet.
  const unexpected = problems.filter((text) => !/WebSocket connection to|status of 401|status of 404 .*(favicon|\/output)/.test(text));
  check(unexpected.length === 0, `no errors in the console${unexpected.length ? ": " + unexpected.join("\n") : ""}`);
  console.log("PASS: terminals beside each other, keys and a phone keyboard");
} catch (error) {
  await shot("failed");
  if (problems.length) console.error("console:", problems.join("\n"));
  throw error;
} finally {
  await portal.close();
}
