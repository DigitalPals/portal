import { createMemo, createSignal, createUniqueId, For, Show, untrack, type JSX } from "solid-js";
import { unwrap } from "solid-js/store";
import type { Host, Session, Snippet, VaultKey } from "../api/types";
import { signOut } from "../api/session";
import { connect, connectAll, parseTarget, quickConnect, readAddress } from "../data/connect";
import { hostOs, lastConnected } from "../data/hosts";
import { joinTab } from "../data/splits";
import { openSession, sessionName, tabName, tabTitle } from "../data/names";
import { FONT_SIZE, fontSize, prefs, setPref, theme } from "../data/prefs";
import { activeSessions, allSessions, clock, markOf, type Mark } from "../data/sessions";
import { sync } from "../data/sync";
import { activeTab, hostOf, sessionHost, sessionTarget, tabs, tabsByUse, type Tab } from "../data/tabs";
import { appName } from "../lib/activity";
import { hostFields, sortHosts } from "../lib/hostlist";
import { pieces, rank, words, type Field, type Range } from "../lib/match";
import { go, titleOf, type Page } from "../lib/router";
import { byName, plural } from "../lib/text";
import { THEMES } from "../lib/themes";
import { address, ago, isMac } from "../lib/util";
import { terminal } from "../terminal/registry";
import { putOnHost } from "../vault/putKey";
import { Icon, Kbd, Modal, osLabel, OsTile, type IconName } from "../ui";
import { report } from "./actions";
import { closeOverlay, openOverlay, type PaletteScope } from "./overlays";
import { tabKey } from "./Shortcuts";
import { duplicateTab, sessionMenu } from "./tabMenus";
import "../styles/overlays.css";

interface Item {
  id: string;
  group: string;
  title: string;
  /** Second text, in the font of an address or a command. */
  detail?: string;
  /** Found, but not shown: tags, groups, other words for the same thing. */
  also?: Field[];
  icon?: IconName;
  /** The host whose system mark to show instead of an icon. */
  host?: Host | null;
  /** The shell is running: a dot on the mark, as in the tab bar. */
  dot?: Mark;
  /** Text at the right end. A function, so only the rows on screen format a time. */
  hint?: () => string | undefined;
  /** Left out until something is typed. */
  quiet?: boolean;
  /** What Enter does, shown at the bottom. */
  verb: string;
  run: () => void;
  /** Ctrl+Enter, or ⌘Enter on a Mac. */
  other?: { verb: string; run: () => void };
  /** Stay open: `run` asks the next question or can be repeated. */
  stay?: boolean;
  /** Extra points, so that an open tab goes before its host when both match equally well. */
  bonus?: number;
}

interface Row extends Item { titleHits: Range[]; detailHits: Range[] }

const PAGES: [page: Page, icon: IconName, also: string][] = [
  ["hosts", "server", "servers"], ["sessions", "stack", "running shells"], ["snippets", "code", "commands"], ["vault", "key", "keys passwords"], ["settings", "settings", "preferences options appearance cursor screen reader alerts notifications passkeys browsers devices lock sign out"],
];
/** Other words for the same thing. */
const also = (text: string): Field[] => [{ text, weight: 0.6 }];
/** Rows per group while typing. More is quicker to find by typing on. */
const LIMIT = 8;

export function Palette(props: { scope?: PaletteScope; onClose: () => void }): JSX.Element {
  const list = createUniqueId();
  const [query, setQuery] = createSignal("");
  const [cursor, setCursor] = createSignal(0);
  const [inner, setInner] = createSignal<PaletteScope>();
  const scope = () => inner() ?? props.scope;
  let input!: HTMLInputElement;
  let results!: HTMLDivElement;

  /** The shell a snippet can go into right now. */
  const shell = () => { const tab = activeTab(); return tab?.status === "connected" ? terminal(tab.id) : undefined; };
  // A snapshot of the plain objects. It is open for seconds, and following every
  // field of 500 hosts would double the time it takes to open.
  const { hosts: allHosts, groups: allGroups } = unwrap(sync.services.hosts.payload);
  const recentHosts = createMemo(() => untrack(() => sortHosts(allHosts, "recent", lastConnected)));
  const groupNames = new Map(allGroups.map((group) => [group.id, group.name]));
  const byId = createMemo(() => new Map(recentHosts().map((host) => [host.id, host])));
  const homes = (snippet: Snippet) => snippet.host_ids.map((id) => byId().get(id)).filter((host) => host !== undefined);

  const hostItem = (host: Host, group: string, verb: string, run: () => void): Item => ({
    id: host.id, group, title: host.name, detail: address(host), host, verb, run,
    hint: () => lastConnected(host) && ago(lastConnected(host), clock()),
    also: hostFields(host, groupNames.get(host.group_id ?? ""), osLabel(hostOs(host))).slice(3),
  });
  const snippetItem = (snippet: Snippet, act: Pick<Item, "verb" | "run" | "other" | "stay">): Item => ({
    id: snippet.id, group: "Snippets", title: snippet.name, detail: snippet.command.split("\n")[0], icon: "code",
    also: [{ text: snippet.description, weight: 0.6 }, { text: snippet.tags.join(" "), weight: 0.6 }], ...act,
  });
  const snippets = createMemo(() => unwrap(sync.services.snippets.payload).snippets.toSorted(byName));
  const insert = (snippet: Snippet): Pick<Item, "verb" | "run" | "other"> => ({
    verb: "Insert", run: () => shell()?.put(snippet.command),
    other: { verb: "Insert and run", run: () => { const handle = shell(); handle?.paste(snippet.command, { run: true }); handle?.focus(); } },
  });
  const editHost = (host: Host) => openOverlay({ kind: "host", host });
  const connectItem = (host: Host, group: string): Item => ({ ...hostItem(host, group, "Connect", () => connect(host)), other: { verb: "Edit", run: () => editHost(host) } });
  const addHost = (draft?: Partial<Host>) => openOverlay({ kind: "host", draft });
  /** The first time the owner signs in there with a password, and the key follows. */
  const putOnNewHost = (key: VaultKey, draft?: Partial<Host>, left?: string) => openOverlay({ kind: "host", draft: { ...draft, auth: { type: "password" } }, left, then: (host) => void putOnHost(key, host) });
  const resize = (by: number) => setPref("fontSize", Math.max(FONT_SIZE.min, Math.min(FONT_SIZE.max, fontSize() + by)));
  const elsewhere = (snippet: Snippet): Pick<Item, "verb" | "run" | "stay"> => {
    const [only, ...more] = homes(snippet);
    return only && !more.length
      ? { verb: `Run on ${only.name}`, run: () => connect(only, snippet.command) }
      : { verb: "Choose a host", stay: true, run: () => ask({ ask: "host", snippet }) };
  };

  /** The dot of a running session, and what is found besides its name. */
  const live = (session: Session | undefined): Pick<Item, "dot" | "also"> & { says?: string } => {
    const mark = markOf(session), { app, message } = session?.activity ?? {};
    return { dot: mark ?? ["ok", ""], says: mark?.[1], also: [{ text: [mark?.[1], app && appName(app), message].filter(Boolean).join(" "), weight: 0.6 }] };
  };
  const sessionOf = (tab: Tab) => allSessions.list.find((session) => session.session_id === tab.id);

  const everything = (): Item[] => {
    const tab = activeTab(), own = tab && hostOf(tab);
    const open = new Set(tabs.map((item) => item.id));
    const hosts = recentHosts();
    const known = hosts.some(lastConnected);
    const inShell = shell() !== undefined;
    return [
      // What is already open comes first: going back to it is the most common move.
      ...tabsByUse().flatMap((item): Item[] => {
        const at = tabs.indexOf(item), { dot, says, also = [] } = live(sessionOf(item));
        return item.id === tab?.id ? [] : [{
          id: item.id, group: "Open tabs", title: tabTitle(item), detail: address(item.target), host: hostOf(item) ?? null, dot: item.status === "connected" ? dot : undefined, hint: () => says ?? (at < 9 ? `${tabKey}${at + 1}` : undefined),
          verb: "Go to tab", run: () => go({ tab: item.id }), also: [{ text: item.name, weight: 1 }, ...also], bonus: 5,
        }];
      }),
      ...activeSessions().filter((session) => !open.has(session.session_id)).map((session, at): Item => {
        const { says, ...rest } = live(session);
        return {
          id: session.session_id, group: "Running sessions", title: sessionName(session), detail: address(sessionTarget(session)), host: sessionHost(session) ?? null, bonus: 3, ...rest,
          hint: () => says ?? `Started ${ago(session.created_at, clock())}`, quiet: at >= 4 && !session.activity?.needs_you, verb: "Open session", run: () => openSession(session),
        };
      }),
      ...hosts.map((host, at): Item => ({ ...connectItem(host, "Hosts"), quiet: at >= 6 || (known && !lastConnected(host)) })),
      ...snippets().map((snippet, at): Item => ({ ...snippetItem(snippet, inShell ? insert(snippet) : elsewhere(snippet)), quiet: !inShell || at >= 5 })),
      ...(tab ? sessionMenu(tab) : []).flatMap((item): Item[] => (item === "separator" || item.disabled ? [] : [{
        id: `tab:${item.label}`, group: "This session", title: item.label, icon: item.icon, quiet: true, verb: item.label, run: item.onSelect, ...(item.also && { also: also(item.also) }),
      }])),
      ...(own ? [{ id: "edit-own", group: "This session", title: `Edit ${own.name}`, icon: "pencil" as const, quiet: true, verb: "Edit", run: () => editHost(own) }] : []),
      { id: "new-host", group: "Actions", title: "New host", icon: "plus", also: also("add create server"), verb: "Open", run: () => addHost() },
      ...(hosts.length ? [{ id: "edit-host", group: "Actions", title: "Edit a host", icon: "pencil" as const, quiet: true, also: also("change rename server"), verb: "Choose a host", stay: true, run: () => ask({ ask: "edit" }) }] : []),
      { id: "new-snippet", group: "Actions", title: "New snippet", icon: "plus", also: also("add create command"), verb: "Open", run: () => openOverlay({ kind: "snippet" }) },
      { id: "new-group", group: "Actions", title: "New group", icon: "folder", quiet: true, also: also("add create folder"), verb: "Open", run: () => openOverlay({ kind: "group" }) },
      { id: "add-key", group: "Actions", title: "Add key to the vault", icon: "key", quiet: true, also: also("new make generate import private ssh"), verb: "Open", run: () => openOverlay({ kind: "vault-key" }) },
      { id: "add-password", group: "Actions", title: "Add password to the vault", icon: "password", quiet: true, also: also("new save sudo"), verb: "Open", run: () => openOverlay({ kind: "vault-password" }) },
      ...(matchMedia("(hover: none)").matches ? [] : [{ id: "shortcuts", group: "Actions", title: "Keyboard shortcuts", icon: "keyboard" as const, also: also("keys help"), verb: "Show", run: () => openOverlay({ kind: "shortcuts" }) }]),
      ...([["Larger", 1], ["Smaller", -1]] as const).map(([word, by]): Item => ({
        id: word, group: "Actions", title: `${word} terminal text`, icon: "text", quiet: true, also: also("font size zoom"), hint: () => `${fontSize()} px`, verb: `Make it ${word.toLowerCase()}`, stay: true, run: () => resize(by),
      })),
      { id: "full", group: "Actions", title: document.fullscreenElement ? "Leave full screen" : "Full screen", icon: "expand", quiet: true, verb: "Switch", run: () => report(document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen({ navigationUI: "hide" })) },
      { id: "sign-out", group: "Actions", title: "Sign out", icon: "log-out", quiet: true, also: also("log out exit"), verb: "Sign out", run: () => report(signOut()) },
      ...PAGES.map(([page, icon, words]): Item => ({ id: page, group: "Go to", title: titleOf(page), icon, quiet: true, also: also(words), verb: "Go to page", run: () => go({ page }) })),
      ...THEMES.map((item): Item => ({
        id: item.id, group: "Theme", title: item.name, icon: theme().id === item.id ? "check" : "palette", quiet: true, hint: () => (item.dark ? "Dark" : "Light"),
        also: [{ text: "theme appearance colours colors", weight: 0.7 }, { text: item.dark ? "dark" : "light", weight: 0.6 }], verb: "Use theme",
        // A light one is only for the light while Portal follows the device, so choosing it ends that.
        run: () => { setPref("theme", item.id); if (!item.dark && prefs.followDevice) setPref("followDevice", false); },
      })),
      { id: "follow", group: "Theme", title: "Follow this device", icon: prefs.followDevice ? "check" : "palette", quiet: true, hint: () => "Light or dark", also: also("theme appearance colours colors light dark system auto same"), verb: prefs.followDevice ? "Stop following" : "Follow", run: () => setPref("followDevice", !prefs.followDevice) },
      ...(prefs.theme ? [{ id: "theme", group: "Theme", title: "Default theme", icon: "palette" as const, quiet: true, also: also("theme appearance colours colors same"), verb: "Use theme", run: () => setPref("theme", undefined) }] : []),
    ];
  };

  const items = createMemo((): Item[] => {
    const at = scope();
    if (at?.ask === "connect") return recentHosts().map((host) => connectItem(host, "Hosts"));
    if (at?.ask === "beside") {
      const { tab } = at, place = (id: string) => joinTab(id, at.at), here = tabs.filter((item) => item.id === tab.id || (tab.group && item.group === tab.group)), taken = new Set(tabs.map((item) => item.id));
      return [
        { id: "again", group: "This host", title: `New session on ${hostOf(tab)?.name ?? address(tab.target)}`, icon: "plus", verb: "Open beside it", run: () => duplicateTab(tab, place) },
        ...tabsByUse().filter((item) => !here.includes(item)).map((item): Item => {
          const { dot, says, also = [] } = live(sessionOf(item));
          return {
            id: item.id, group: "Open tabs", title: tabTitle(item), detail: address(item.target), host: hostOf(item) ?? null, dot: item.status === "connected" ? dot : undefined, hint: () => says, verb: "Put beside it", bonus: 5, also: [{ text: item.name, weight: 1 }, ...also],
            run: () => { place(item.id); go({ tab: item.id }); },
          };
        }),
        ...activeSessions().filter((session) => !taken.has(session.session_id)).map((session): Item => {
          const { says, ...rest } = live(session);
          return { id: session.session_id, group: "Running sessions", title: sessionName(session), detail: address(sessionTarget(session)), host: sessionHost(session) ?? null, bonus: 3, ...rest, hint: () => says, verb: "Open beside it", run: () => openSession(session, place) };
        }),
        ...recentHosts().map((host) => hostItem(host, "Hosts", "Open beside it", () => connect(host, undefined, place))),
      ];
    }
    if (at?.ask === "edit") return recentHosts().map((host) => hostItem(host, "Hosts", "Edit", () => editHost(host)));
    if (at?.ask === "put") return [
      ...recentHosts().map((host) => (host.username.trim() ? hostItem(host, "Hosts", "Put the key there", () => void putOnHost(at.key, host))
        : { ...hostItem(host, "Hosts", "Add a username", () => openOverlay({ kind: "host", host, focus: "username", then: (saved) => void putOnHost(at.key, saved) })), hint: () => "Needs a username" })),
      { id: "new-host", group: "Hosts", title: "New host", icon: "plus", also: also("add create server"), verb: "Open", run: () => putOnNewHost(at.key) },
    ];
    if (at?.ask === "insert") return snippets().map((snippet) => snippetItem(snippet, shell() ? insert(snippet) : elsewhere(snippet)));
    if (at?.ask === "snippet") return snippets().map((snippet) => snippetItem(snippet, { verb: `Run on ${at.host.name}`, run: () => connect(at.host, snippet.command) }));
    if (at?.ask === "host") {
      const { command } = at.snippet;
      const own = homes(at.snippet);
      return [
        ...(own.length > 1 ? [{ id: "all", group: "Target hosts", title: `All ${plural(own.length, "target host")}`, detail: own.map((host) => host.name).join(", "), icon: "server" as const, verb: "Run on all", run: () => connectAll(own, command) }] : []),
        ...own.map((host) => hostItem(host, "Target hosts", "Run", () => connect(host, command))),
        ...recentHosts().filter((host) => !own.includes(host)).map((host) => hostItem(host, own.length ? "Other hosts" : "Hosts", "Run", () => connect(host, command))),
      ];
    }
    return everything();
  });

  /** Groups in order of their best row; without a query in their own order. */
  const groups = createMemo(() => {
    // "edit web-1" in one go.
    const edits = scope() ? null : /^edit\s+(?!a(?:\s|$))(\S.*)/i.exec(query());
    const parts = words(edits ? edits[1]! : query());
    const list = edits ? recentHosts().map((host) => hostItem(host, "Edit host", "Edit", () => editHost(host))) : items();
    const found = new Map<string, { best: number; rows: { row: Row; score: number }[] }>();
    const add = (row: Row, score: number) => {
      const group = found.get(row.group) ?? found.set(row.group, { best: score, rows: [] }).get(row.group)!;
      group.best = Math.max(group.best, score);
      group.rows.push({ row, score });
    };
    const plain = (item: Item): Row => ({ ...item, titleHits: [], detailHits: [] });
    const at0 = scope(), mayConnect = !at0 || at0.ask === "connect" || at0.ask === "beside";
    const target = mayConnect ? parseTarget(query()) : undefined;
    if (target) add(plain({ id: "target", group: "Connect", title: `Connect to ${address(target)}`, detail: target.left && `Left out: ${target.left}`, icon: "terminal", verb: "Connect", run: () => quickConnect(target, at0?.ask === "beside" ? (id) => joinTab(id, at0.at) : undefined) }), 1000);
    if (!parts.length) for (const item of list) if (!item.quiet || scope()) add(plain(item), 0);
    // Loose letters only count when nothing really matches; next to a real match they are noise.
    for (const fuzzy of parts.length ? [false, true] : []) {
      if (found.size) break;
      for (const item of list) {
        const hit = rank(parts, [{ text: item.title, weight: 1 }, { text: item.detail, weight: 0.8 }, ...(item.also ?? [])], fuzzy);
        if (hit) add({ ...item, titleHits: hit.ranges[0]!, detailHits: hit.ranges[1]! }, hit.score + (item.bonus ?? 0));
      }
    }
    // A server that is not in the list yet.
    const puts = at0?.ask === "put" ? at0.key : undefined;
    const unknown = found.size || !(mayConnect || puts) || edits ? undefined : readAddress(query());
    if (unknown) add(plain({ id: "add", group: "Hosts", title: `New host ${unknown.hostname}`, icon: "plus", verb: "Open", run: () => { const { left, ...draft } = unknown; if (puts) putOnNewHost(puts, draft, left); else openOverlay({ kind: "host", draft, left }); } }), 0);
    let at = 0;
    return [...found].sort((a, b) => b[1].best - a[1].best).map(([name, group]) => ({
      name: name === "Hosts" && !parts.length && !scope() && recentHosts().some(lastConnected) ? "Recent hosts" : name,
      rows: group.rows.sort((a, b) => b.score - a.score).slice(0, parts.length ? LIMIT : 60).map(({ row }) => ({ row, at: at++ })),
    }));
  });
  const rows = createMemo(() => groups().flatMap((group) => group.rows.map(({ row }) => row)));
  const picked = () => rows()[cursor()];

  function ask(next: PaletteScope | undefined): void {
    setInner(next);
    type("");
    input.focus();
  }
  function type(text: string): void {
    setQuery(text);
    setCursor(0);
    results.scrollTop = 0;
  }
  function choose(item: Item | undefined, other = false): void {
    if (!item) return;
    if (item.stay) return item.run();
    // Closing first gives the focus back, so an action can move it on.
    closeOverlay();
    (other && item.other ? item.other.run : item.run)();
  }
  const move = (to: number) => {
    const count = rows().length;
    if (!count) return;
    setCursor((to + count) % count);
    // The first row brings its heading along.
    if (cursor() === 0) results.scrollTop = 0;
    else results.querySelector(`[data-at="${cursor()}"]`)?.scrollIntoView({ block: "nearest" });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown") move(cursor() + 1);
    else if (event.key === "ArrowUp") move(cursor() - 1);
    else if (event.key === "PageDown") move(Math.min(cursor() + 8, rows().length - 1));
    else if (event.key === "PageUp") move(Math.max(cursor() - 8, 0));
    else if (event.key === "Enter") choose(picked(), event.ctrlKey || event.metaKey);
    else if (event.key === "Backspace" && !query() && inner()) ask(undefined);
    else if (event.key !== "Tab") return;
    event.preventDefault();
  };
  // Rows that scroll under a resting pointer also fire pointer events. Only a
  // pointer that really moved may take the highlight from the arrow keys.
  let pointer = "";
  const onPointerMove = (event: PointerEvent) => {
    const at = `${event.clientX},${event.clientY}`;
    const moved = pointer !== "" && pointer !== at;
    pointer = at;
    const row = moved && (event.target as Element).closest<HTMLElement>("[data-at]");
    if (row) setCursor(Number(row.dataset.at));
  };

  const label = () => {
    const at = scope();
    return !at ? "Find a host, session or command" : at.ask === "beside" ? "What goes beside it?" : at.ask === "connect" ? "Connect to a host or user@hostname" : at.ask === "edit" ? "Edit which host?" : at.ask === "insert" ? "Find a snippet to insert" : at.ask === "snippet" ? "Run a snippet on this host" : at.ask === "put" ? "Put it on which host?" : "Run it on which host?";
  };
  const chip = () => { const at = scope(); return at?.ask === "snippet" ? at.host.name : at?.ask === "host" ? at.snippet.name : at?.ask === "beside" ? tabName(at.tab) : at?.ask === "put" ? at.key.name : undefined; };

  return (
    <Modal class="palette" label="Command palette" onClose={props.onClose}>
      <div class="palette-top">
        <Icon name="search" size={18} />
        <Show when={chip()}>{(text) => <span class="badge" data-tone="accent"><span class="truncate">{text()}</span></span>}</Show>
        <input ref={input} type="text" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={list} aria-activedescendant={picked() ? `${list}-${cursor()}` : undefined}
          autofocus autocomplete="off" autocapitalize="off" spellcheck={false} enterkeyhint="go" placeholder={label()} aria-label={label()}
          value={query()} onInput={(event) => type(event.currentTarget.value)} onKeyDown={onKeyDown} />
        <button type="button" class="palette-close" onClick={closeOverlay}>Cancel</button>
      </div>
      <div class="palette-list" id={list} role="listbox" aria-label="Results" ref={results} onPointerMove={onPointerMove}>
        <For each={groups()} fallback={<p class="palette-none" role="status">{query().trim() ? <>Nothing matches “{query().trim()}”.</> : scope()?.ask === "connect" ? "You have no hosts yet. Type user@hostname." : "Nothing here yet."}</p>}>
          {(group) => (
            <div role="group" aria-label={group.name}>
              <div class="palette-group" aria-hidden="true">{group.name}</div>
              <For each={group.rows}>
                {({ row, at }) => (
                  <div class="palette-item" role="option" id={`${list}-${at}`} data-at={at} aria-selected={cursor() === at}
                    onPointerDown={(event) => event.preventDefault()} onClick={(event) => choose(row, event.ctrlKey || event.metaKey)}>
                    <Show when={row.host !== undefined} fallback={<span class="palette-icon"><Icon name={row.icon!} /></span>}><span class="palette-mark"><OsTile os={hostOs(row.host ?? undefined)} size={24} /><Show when={row.dot}>{(dot) => <span class="dot" data-tone={dot()[0]} data-sign={dot()[2]} aria-hidden="true" />}</Show></span></Show>
                    <span class="palette-title"><Marked text={row.title} hits={row.titleHits} /></span>
                    <Show when={row.detail}>{(detail) => <span class="palette-detail mono"><Marked text={detail()} hits={row.detailHits} /></span>}</Show>
                    <Show when={row.hint?.()}>{(hint) => <span class="palette-hint">{hint()}</span>}</Show>
                  </div>
                )}
              </For>
            </div>
          )}
        </For>
      </div>
      <footer class="palette-foot" aria-hidden="true">
        <span><Kbd keys="↑" /><Kbd keys="↓" />Move</span>
        <Show when={inner()}><span><Kbd keys="Backspace" />Back</span></Show>
        <span class="grow" />
        <Show when={picked()?.other}>{(other) => <span><Kbd keys={isMac ? "⌘" : "Ctrl"} /><Kbd keys="↵" />{other().verb}</span>}</Show>
        <Show when={picked()}>{(item) => <span class="palette-verb"><Kbd keys="↵" />{item().verb}</span>}</Show>
      </footer>
    </Modal>
  );
}

const Marked = (props: { text: string; hits: Range[] }): JSX.Element => (
  <Show when={props.hits.length} fallback={props.text}>
    <For each={pieces(props.text, props.hits)}>{(piece) => (piece.hit ? <mark>{piece.text}</mark> : piece.text)}</For>
  </Show>
);
