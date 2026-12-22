import { createResource, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { api } from "../api/http";
import { session, signOut, signOutEverywhere } from "../api/session";
import type { HubInfo } from "../api/types";
import { FONT_SIZE, fontSize, prefs, scrollSpeed, setPref, theme, type Prefs } from "../data/prefs";
import { canInstall, install, isInstalled } from "../lib/install";
import { THEMES, type PortalTheme } from "../lib/themes";
import { report } from "../shell/actions";
import { openOverlay } from "../shell/overlays";
import { ShortcutList } from "../shell/Shortcuts";
import { Button, Icon, PageHeader, Switch } from "../ui";
import "../styles/settings.css";

export default function Settings(): JSX.Element {
  const [info] = createResource(() => api<HubInfo>("GET", "/api/info"));
  const hub = () => (info.error ? undefined : info());
  const user = () => { const now = session(); return now.state === "signed-in" ? now.user.username : ""; };
  return (
    <div class="page">
      <div class="page-inner narrow">
        <PageHeader title="Settings" />
        <Appearance />
        <Terminal />

        <Group title="This browser">
          <Row label="Signed in" note={`As ${user()}, with a passkey.`}><Button icon="log-out" onClick={() => report(signOut())}>Sign out</Button></Row>
          <Row label="All browsers" note="For a lost laptop or a shared computer. This browser signs out too."><Button onClick={askSignOut}>Sign out all browsers</Button></Row>
          <Row label="App window" note={isInstalled() ? "Portal is installed. This window belongs to it."
            : canInstall() ? "Install Portal to give it a window of its own, without browser bars."
            : "To install Portal, use your browser's menu: Install, or Add to Home Screen."}>
            <Show when={canInstall() && !isInstalled()}><Button onClick={() => report(install())}>Install</Button></Show>
          </Row>
          <div class="fine-only setting"><FullScreen /></div>
        </Group>

        <Group title="Portal Hub">
          <Row label="Address"><span class="setting-value mono">{hub()?.public_url ?? (info.error ? "Can't reach your Hub" : "\u00a0")}</span></Row>
          <Row label="Version"><span class="setting-value">{hub()?.version ?? "\u00a0"}</span></Row>
          <Row label="Android phone" note="Shows a code to scan with Portal on your phone."><a class="btn" href="/pair/android" target="_blank" rel="noopener">Pair a phone</a></Row>
        </Group>

        <section class="section fine-only">
          <h2 class="section-title">Keyboard shortcuts</h2>
          <div class="card settings-keys"><ShortcutList /></div>
        </section>

        <Group title="About">
          <Row label={`Portal ${hub()?.version ?? ""}`} note="Made by Digital Pals. Free software under the MIT licence."><a class="btn" href="https://github.com/digitalpals/portal" target="_blank" rel="noopener noreferrer">Source code</a></Row>
          <Row label="Only in the desktop app" note="File transfer, remote desktops, port forwarding, jump hosts and shells on your own computer." />
        </Group>
      </div>
    </div>
  );
}

const askSignOut = () => openOverlay({
  kind: "ask", title: "Sign out all browsers?", text: "Every browser, this one too, then needs your passkey again. Your sessions keep running, and the desktop and Android apps stay signed in.",
  no: "Stay signed in", yes: "Sign out all browsers", icon: "log-out", run: signOutEverywhere,
});

const Group = (props: { title: string; children: JSX.Element }): JSX.Element => (
  <section class="section"><h2 class="section-title">{props.title}</h2><div class="rows">{props.children}</div></section>
);

/** One setting: what it is on the left, the control on the right. */
const Row = (props: { label: string; for?: string; note?: JSX.Element; children?: JSX.Element }): JSX.Element => (
  <div class="setting">
    <div class="setting-text"><Show when={props.for} fallback={<span class="setting-label">{props.label}</span>}>{(id) => <label class="setting-label" for={id()}>{props.label}</label>}</Show><Show when={props.note}><p>{props.note}</p></Show></div>
    {props.children}
  </div>
);

/** Says where a value comes from, and lets go of the one set here. */
function Source(props: { of: "theme" | "fontSize" | "scrollSpeed" }): JSX.Element {
  return (
    <Show when={prefs[props.of] !== undefined} fallback="Follows Portal desktop.">
      Set for this browser. <button type="button" class="link" onClick={() => setPref(props.of as keyof Prefs, undefined as never)}>Follow Portal desktop</button>
    </Show>
  );
}

function Appearance(): JSX.Element {
  return (
    <section class="section first">
      <h2 class="section-title">Appearance</h2>
      <div class="rows">
        <div class="setting-block">
          <div class="setting-text"><span class="setting-label" id="theme-label">Theme</span><p><Source of="theme" /></p></div>
          <div class="themes" role="radiogroup" aria-labelledby="theme-label">
            <For each={THEMES}>
              {(item) => (
                <label class="theme">
                  <input type="radio" name="theme" checked={theme().id === item.id} onChange={() => setPref("theme", item.id)} />
                  <ThemePreview theme={item} />
                  <span class="theme-name">{item.name}<Show when={theme().id === item.id}><Icon name="check" size={14} /></Show></span>
                </label>
              )}
            </For>
          </div>
        </div>
      </div>
    </section>
  );
}

function Terminal(): JSX.Element {
  return (
    <section class="section">
      <h2 class="section-title">Terminal</h2>
      <div class="rows">
        <Row label="Text size" for="font-size" note={<Source of="fontSize" />}>
          <Slider id="font-size" min={FONT_SIZE.min} max={FONT_SIZE.max} step={1} value={fontSize()} text={`${fontSize()} px`} onInput={(value) => setPref("fontSize", value)} />
        </Row>
        <div class="setting-block sample-block"><Sample /></div>
        <Row label="Scroll speed" for="scroll-speed" note={<Source of="scrollSpeed" />}>
          <Slider id="scroll-speed" min={0.25} max={3} step={0.25} value={scrollSpeed()} text={`${Math.round(scrollSpeed() * 100)}%`} onInput={(value) => setPref("scrollSpeed", value)} />
        </Row>
        <Row label="Blinking cursor"><Switch label="Blinking cursor" checked={prefs.cursorBlink} onChange={(on) => setPref("cursorBlink", on)} /></Row>
        <Row label="Copy on select" note="Selected terminal text goes to the clipboard at once."><Switch label="Copy on select" checked={prefs.copyOnSelect} onChange={(on) => setPref("copyOnSelect", on)} /></Row>
        <Row label="Screen reader support" note="Lets a screen reader read the terminal. It makes fast output a little slower."><Switch label="Screen reader support" checked={prefs.screenReader} onChange={(on) => setPref("screenReader", on)} /></Row>
      </div>
    </section>
  );
}

const Slider = (props: { id: string; min: number; max: number; step: number; value: number; text: string; onInput: (value: number) => void }): JSX.Element => (
  <span class="slider">
    <input type="range" id={props.id} min={props.min} max={props.max} step={props.step} value={props.value} aria-valuetext={props.text}
      style={{ "--at": `${((props.value - props.min) / (props.max - props.min)) * 100}%` }} onInput={(event) => props.onInput(event.currentTarget.valueAsNumber)} />
    <output for={props.id}>{props.text}</output>
  </span>
);

/** The app in small, drawn with the theme's own colours. */
function ThemePreview(props: { theme: PortalTheme }): JSX.Element {
  const ansi = (at: number) => props.theme.ansi.split(" ")[at];
  return (
    <svg class="theme-preview" viewBox="0 0 208 118" aria-hidden="true">
      <rect width="208" height="118" fill={props.theme.frame} />
      <rect x="8" y="6" width="38" height="9" rx="3" fill={props.theme.hover} />
      <rect x="6" y="24" width="36" height="11" rx="3" fill={props.theme.selected} />
      <rect x="11" y="28" width="4" height="4" rx="1" fill={props.theme.accent} />
      <rect x="18" y="28.5" width="18" height="3" rx="1.5" fill={props.theme.text} />
      <rect x="18" y="42.5" width="15" height="3" rx="1.5" fill={props.theme.text2} />
      <rect x="18" y="55.5" width="19" height="3" rx="1.5" fill={props.theme.text2} />
      <path d="M48 118V26a6 6 0 0 1 6-6h154v98Z" fill={props.theme.panel} />
      <rect x="57" y="29" width="66" height="18" rx="4" fill={props.theme.surface} />
      <rect x="61" y="33" width="10" height="10" rx="3" fill={props.theme.accent} />
      <rect x="76" y="34" width="30" height="3" rx="1.5" fill={props.theme.text} />
      <rect x="76" y="40" width="22" height="2.5" rx="1.25" fill={props.theme.text2} />
      <rect x="131" y="29" width="66" height="18" rx="4" fill={props.theme.surface} />
      <rect x="135" y="33" width="10" height="10" rx="3" fill={ansi(5)} />
      <rect x="150" y="34" width="24" height="3" rx="1.5" fill={props.theme.text} />
      <rect x="150" y="40" width="30" height="2.5" rx="1.25" fill={props.theme.text2} />
      <rect x="57" y="55" width="140" height="70" rx="4" fill={props.theme.bg} stroke={props.theme.border} stroke-width=".75" />
      <g font-family="var(--mono)" font-size="7.5">
        <text x="64" y="69" fill={ansi(2)}>john@web-1<tspan fill={props.theme.fg}>:</tspan><tspan fill={ansi(4)}>~</tspan><tspan fill={props.theme.fg}>$ ls</tspan></text>
        <text x="64" y="81" fill={ansi(4)}>src/ <tspan fill={ansi(3)}>build </tspan><tspan fill={ansi(1)}>core </tspan><tspan fill={props.theme.fg}>notes.md</tspan></text>
        <text x="64" y="93" fill={ansi(2)}>john@web-1<tspan fill={props.theme.fg}>:</tspan><tspan fill={ansi(4)}>~</tspan><tspan fill={props.theme.fg}>$ </tspan></text>
      </g>
      <rect x="126.500" y="86.500" width="4.500" height="8" fill={props.theme.cursor} />
    </svg>
  );
}

/** A terminal line or three at the chosen size, colours and cursor. */
function Sample(): JSX.Element {
  const ansi = (at: number) => ({ color: theme().ansi.split(" ")[at] });
  return (
    <pre class="sample" style={{ "font-size": `${fontSize()}px` }} aria-label="Sample of terminal text"><code><span style={ansi(2)}>john@web-1</span>:<span style={ansi(4)}>~</span>$ uptime{"\n"} 20:14 up 41 days, load 0.42{"\n"}<span style={ansi(2)}>john@web-1</span>:<span style={ansi(4)}>~</span>$ <span class="sample-cursor" data-blink={prefs.cursorBlink ? "" : undefined} style={{ background: theme().cursor }}> </span></code></pre>
  );
}

function FullScreen(): JSX.Element {
  const [full, setFull] = createSignal(document.fullscreenElement !== null);
  const update = () => setFull(document.fullscreenElement !== null);
  onMount(() => document.addEventListener("fullscreenchange", update));
  onCleanup(() => document.removeEventListener("fullscreenchange", update));
  return (
    <>
      <div class="setting-text">
        <span class="setting-label">Ctrl+W, Ctrl+T and Ctrl+N</span>
        <p>Browsers keep these for their own tabs. In the installed app and in full screen, Chrome and Edge give them to the terminal.</p>
      </div>
      <Button icon="expand" onClick={() => report(full() ? document.exitFullscreen() : document.documentElement.requestFullscreen())}>{full() ? "Leave full screen" : "Full screen"}</Button>
    </>
  );
}
