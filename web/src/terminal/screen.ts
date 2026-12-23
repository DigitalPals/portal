import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { PortalTheme } from "../lib/themes";
import { readStorage, writeStorage } from "../lib/util";
import { clipboardText } from "./clipboard";
import type { Screen, Size } from "./connection";

// One xterm.js terminal: size, renderer, fonts, colours and the order of old and new output.

export const FONT = '"Portal Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';
/** The scrollbar lies over the space right of the text. */
const PADDING = { left: 12, top: 8, right: 14, bottom: 6 };
/** How long a terminal keeps its GPU context while a page is in front. */
const GPU_GRACE = 20_000;

const NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
export function xtermTheme(theme: PortalTheme): ITheme {
  const ansi = theme.ansi.split(" ");
  const colours = NAMES.flatMap((name, at) => [[name, ansi[at]!], ["bright" + name[0]!.toUpperCase() + name.slice(1), ansi[at + 8]!]]);
  return {
    ...Object.fromEntries(colours),
    foreground: theme.fg, background: theme.bg, cursor: theme.cursor, cursorAccent: theme.bg,
    selectionBackground: theme.accent + "59", selectionInactiveBackground: theme.accent + "38",
    scrollbarSliderBackground: theme.text3 + "40", scrollbarSliderHoverBackground: theme.text3 + "70", scrollbarSliderActiveBackground: theme.text3 + "90",
  };
}

/** Resolves when text can be measured in the terminal font, or when waiting longer makes no sense. */
export const fontReady: Promise<unknown> = Promise.race([
  document.fonts.load(`14px "Portal Mono"`).catch(() => undefined),
  new Promise((resolve) => setTimeout(resolve, 2000)),
]);

/** Parts of xterm.js without a public door. Every use works, less smoothly, when they are missing. */
interface Internals {
  _renderService?: {
    dimensions: { css: { cell: { width: number; height: number } } };
    onDimensionsChange?(listener: () => void): unknown;
    _handleIntersectionChange?(entry: { isIntersecting: boolean; intersectionRatio: number }): void;
    _renderDebouncer?: { _innerRefresh?(): void };
  };
  _writeBuffer?: { handleUserInput?(): void };
}

export interface ScreenEvents {
  input(data: string | Uint8Array<ArrayBuffer>): void;
  resized(): void;
  /** New output arrived; not called for output from the past. */
  output(): void;
  title(title: string): void;
  bell(): void;
  /** The program puts text on the clipboard (OSC 52). */
  copy(text: string): void;
}

// Only terminals on screen have a GPU context: browsers allow a handful per page.
const all = new Set<TerminalScreen>();
const onScreen = () => [...all].filter((screen) => screen.isVisible);
let gpuFailures = 0;

// Terminals that fill the window all get the size of the one in front, so that a switch needs
// no resize. The size is kept for a reload: a program must not be squeezed into 80 columns
// until its tab is opened. One that shares the window keeps the size of its own place.
const SIZE = "portal.size";
let size = readStorage<Size>(sessionStorage, SIZE, { cols: 80, rows: 24 });
let follow: ReturnType<typeof setTimeout> | undefined;
function setSize(next: Size): void {
  size = next;
  clearTimeout(follow);
  follow = setTimeout(() => {
    writeStorage(sessionStorage, SIZE, size);
    for (const screen of all) if (!screen.isVisible && !screen.shares) screen.resize(size);
  }, 400);
}

/** Browser zoom, or a window that moved to another monitor. */
function watchPixels(): void {
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener("change", () => {
    watchPixels();
    requestAnimationFrame(() => { for (const screen of onScreen()) { screen.align(); screen.fit(); } });
  }, { once: true });
}
watchPixels();

document.fonts.addEventListener("loadingdone", (event) => {
  // Symbols and accented letters load when they first appear, and were drawn in another font until then.
  if (event.fontfaces.some((face) => face.family.includes("Portal Mono"))) for (const screen of onScreen()) screen.drawGlyphsAgain();
});

export class TerminalScreen implements Screen {
  readonly term: Terminal;
  private gpu?: WebglAddon;
  private release?: ReturnType<typeof setTimeout>;
  private visible = false;
  /** Other terminals are on screen beside it. */
  shares = false;
  /** Old output is being shown: nothing in it may be answered or acted on. */
  private past = false;
  /** Nothing was printed yet, and the cursor is hidden: there is nobody to type to. */
  private blank = true;

  constructor(private readonly host: HTMLElement, look: { theme: PortalTheme; fontSize: number; label: string }, private readonly events: ScreenEvents) {
    const term = this.term = new Terminal({
      allowProposedApi: true, ...size, fontFamily: FONT, fontSize: look.fontSize, fontWeightBold: 700,
      scrollback: 10_000, macOptionClickForcesSelection: true, rightClickSelectsWord: false,
      cursorInactiveStyle: "outline", drawBoldTextInBrightColors: false, rescaleOverlappingGlyphs: true, ...this.colours(look.theme),
    });
    term.loadAddon(new UnicodeGraphemesAddon());
    term.open(host);
    term.textarea!.setAttribute("aria-label", look.label);
    term.textarea!.autocomplete = "off";

    all.add(this);
    term.write("\x1b[?25l");
    // The letters got another size: by a setting, by zoom or with another renderer.
    this.inner?._renderService?.onDimensionsChange?.(() => this.fit());

    term.onData((data) => { if (!this.past) events.input(data); });
    term.onBinary((data) => { if (!this.past) events.input(Uint8Array.from(data, (char) => char.charCodeAt(0))); });
    term.onTitleChange((title) => events.title(title));
    term.onBell(() => { if (!this.past) events.bell(); });
    // Programs may write the clipboard, never read it. A question gets no answer.
    term.parser.registerOscHandler(52, (data) => {
      const text = this.past ? undefined : clipboardText(data);
      if (text) events.copy(text);
      return true;
    });
  }

  /** What is written now happened before, so programs in it get no answer. */
  get showsPast(): boolean { return this.past; }

  get isVisible(): boolean { return this.visible; }

  private get inner(): Internals | undefined { return (this.term as unknown as { _core?: Internals })._core; }

  private colours(theme: PortalTheme) {
    // Many programs print pale text for dark screens, which a light theme has to darken.
    return { theme: xtermTheme(theme), minimumContrastRatio: theme.dark ? 1 : 3 };
  }
  setTheme(theme: PortalTheme): void { Object.assign(this.term.options, this.colours(theme)); }
  setFontSize(size: number): void { this.term.options.fontSize = size; }
  /** Keeps a readable copy of the text in the page, which costs speed. */
  setScreenReader(on: boolean): void { this.term.options.screenReaderMode = on; }

  // Output

  size(): Size { return { cols: this.term.cols, rows: this.term.rows }; }
  fullScreen(): boolean { return this.term.buffer.active.type === "alternate"; }

  write(data: Uint8Array, done: () => void): void {
    // xterm.js parses in a timer unless the user just typed. Straight away is better for all output:
    // frames are small, and browsers slow the timers of a tab in the background down to a crawl.
    this.inner?._writeBuffer?.handleUserInput?.();
    this.begin();
    this.term.write(data, done);
    this.events.output();
  }

  private begin(): void {
    if (this.blank) this.term.write("\x1b[?25h");
    this.blank = false;
  }

  restore(data: Uint8Array, fresh: boolean): Promise<void> {
    const { term } = this;
    this.begin();
    return new Promise((resolve) => {
      // Everything goes through the write queue, so it keeps its place between live output.
      term.write("", () => { this.past = true; });
      // The screen stays as it is (mode 2026) until the new content is complete.
      if (fresh) term.write("\x1bc\x1b[?2026h");
      term.write(data);
      term.write(fresh ? "\x1b[?2026l" : "", () => { this.past = false; resolve(); });
    });
  }

  /** The program is gone: undo the modes it left behind, so that selecting and scrolling work. `done`: all its output is there. */
  finish(done: () => void): void { this.term.write("\x1b[?9;1000;1002;1003;1004;2004;2026l\x1b[?25l", done); }

  // Size and visibility

  show(): void {
    clearTimeout(this.release);
    this.visible = true;
    this.align();
    this.takeGpu();
    this.fit();
    this.paint();
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    clearTimeout(this.release);
    // Another terminal took its place, or a page did, and then it is often back in a moment.
    if (onScreen().length) this.dropGpu();
    else this.release = setTimeout(() => this.dropGpu(), GPU_GRACE);
  }

  /** Put the text on whole device pixels, also at 110% or 150% zoom. */
  align(): void {
    const { left, top } = this.host.getBoundingClientRect(), dpr = devicePixelRatio;
    const snap = (from: number, padding: number) => Math.ceil((from + padding) * dpr - 0.01) / dpr - from;
    this.term.element!.style.padding = `${snap(top, PADDING.top)}px 0 0 ${snap(left, PADDING.left)}px`;
  }

  /** Fill the space. The new size is on screen in the same frame. */
  fit(width = this.host.clientWidth, height = this.host.clientHeight): void {
    const cell = this.inner?._renderService?.dimensions.css.cell;
    if (!this.visible || !width || !height || !cell?.width) return;
    const cols = Math.max(2, Math.floor((width - PADDING.left - PADDING.right) / cell.width));
    const rows = Math.max(2, Math.floor((height - PADDING.top - PADDING.bottom) / cell.height));
    if (this.resize({ cols, rows })) this.paint();
    if (!this.shares && (cols !== size.cols || rows !== size.rows)) setSize({ cols, rows });
  }

  resize({ cols, rows }: Size): boolean {
    if (cols === this.term.cols && rows === this.term.rows) return false;
    this.term.resize(cols, rows);
    this.events.resized();
    return true;
  }

  /** Draw now. Left to itself xterm.js draws a frame later, which shows as a flash. */
  private paint(): void {
    const renderer = this.inner?._renderService;
    renderer?._handleIntersectionChange?.({ isIntersecting: true, intersectionRatio: 1 });
    renderer?._renderDebouncer?._innerRefresh?.();
  }

  drawGlyphsAgain(): void { this.gpu?.clearTextureAtlas(); }

  private takeGpu(): void {
    if (!this.gpu && gpuFailures < 3) {
      const gpu = new WebglAddon();
      try {
        gpu.onContextLoss(() => {
          gpuFailures++;
          this.dropGpu();
          if (this.visible) { this.takeGpu(); this.fit(); }
        });
        this.term.loadAddon(gpu);
        this.gpu = gpu;
      } catch {
        // No WebGL 2: xterm.js keeps drawing with HTML elements.
        gpuFailures = Infinity;
        gpu.dispose();
      }
    }
    // Last, because terminals share the glyphs that are drawn already.
    for (const screen of all) if (!screen.visible) screen.dropGpu();
  }

  private dropGpu(): void {
    clearTimeout(this.release);
    this.gpu?.dispose();
    this.gpu = undefined;
  }

  dispose(): void {
    all.delete(this);
    this.dropGpu();
    this.term.dispose();
  }
}
