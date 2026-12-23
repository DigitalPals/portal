import { createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { confirmed, readAccount, type Account as AccountData, type Browser, type Passkey } from "../../api/account";
import { api, request } from "../../api/http";
import { checkSession, session, signOutEverywhere } from "../../api/session";
import { clock } from "../../data/sessions";
import { focusBeside } from "../../lib/arrows";
import { day } from "../../lib/text";
import { ago, errorText } from "../../lib/util";
import { openOverlay } from "../../shell/overlays";
import { Button, createMenu, Icon, IconButton, RenameInput, toast, type MenuItem } from "../../ui";
import { vaultKeys } from "../../vault/entries";
import { shareVaultWith } from "../../vault/spare";
import { AddPasskey } from "./AddPasskey";
import { arrive } from "./jump";
import { Group, Row } from "./parts";

export type AccountState = ReturnType<typeof createAccount>;
/** What the server knows about passkeys, browsers and the lock, kept up to date for as long as the page is open. */
export function createAccount() {
  const [state, setState] = createStore<{ account?: AccountData; error?: string }>({});
  // What is there stays when a later look fails. Rows that did not change stay too, with a name that is being typed.
  const refresh = (): Promise<void> => readAccount().then(
    (account) => { setState("account", reconcile(account, { key: "id", merge: true })); setState("error", undefined); },
    (error) => setState("error", errorText(error)));
  // Another browser can have changed something in the meantime.
  const back = () => { if (document.visibilityState === "visible") void refresh(); };
  onMount(() => { void refresh(); document.addEventListener("visibilitychange", back); });
  onCleanup(() => document.removeEventListener("visibilitychange", back));
  return { state, refresh };
}

/** Passkeys and signed-in browsers. */
export function Account(props: { of: AccountState }): JSX.Element {
  const { state, refresh } = props.of;
  return (
    <Show when={state.account} fallback={
      <Show when={state.error} fallback={
        // As high as the lists mostly are, or a click on something below them could end up in them.
        <For each={[["Passkeys", 116], ["Browsers", 174]] as const}>
          {([title, height]) => <section class="section loading" aria-busy="true"><h2 class="section-title">{title}</h2><div class="skeleton" style={{ height: `${height}px` }} /></section>}
        </For>
      }>
        {(error) => <Group title="Passkeys and browsers"><Row label="Can't load your passkeys and browsers" note={error()}><Button icon="refresh" onClick={() => void refresh()}>Try again</Button></Row></Group>}
      </Show>
    }>
      {(data) => (
        <>
          <Passkeys all={data().passkeys} refresh={refresh} />
          <Browsers all={data().browsers} refresh={refresh} />
        </>
      )}
    </Show>
  );
}

/** Says what went wrong. A question that was closed is no news to who closed it. */
const failed = (what: string, error: unknown) => {
  if (!(error instanceof DOMException && error.name === "NotAllowedError")) toast(`${what} ${errorText(error)}`, { kind: "error" });
};

/** "today", "yesterday", or a date. */
function when(date: string, now: number, format = day): string {
  const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : format(date);
}
/** A sign-in lasts three months at most, so the year says nothing. */
const shortDay = (date: string) => new Date(date).toLocaleDateString(undefined, { day: "numeric", month: "short" });

/** `refresh` resolves when the list is up to date, or could not be. */
type Refresh = () => Promise<void>;

function Passkeys(props: { all: Passkey[]; refresh: Refresh }): JSX.Element {
  const [adding, setAdding] = createSignal(false);
  const openers = () => props.all.filter((passkey) => passkey.opens_vault).length;
  return (
    <section class="section" id="passkeys" ref={(node) => onMount(() => arrive(node))}>
      <h2 class="section-title" tabindex={-1}>Passkeys</h2>
      <ul class="rows">
        <For each={props.all}>{(passkey) => <PasskeyRow passkey={passkey} others={props.all.filter((other) => other.id !== passkey.id)} openers={openers()} refresh={props.refresh} />}</For>
        <li class="account-add">
          <p class="setting-text">{props.all.length > 1 && openers() === props.all.length ? "Each of them opens your vault, so losing one loses nothing." : props.all.length > 1 ? "Losing one loses nothing, as long as another one opens your vault." : "Save a second one somewhere else, so that losing one loses nothing."}</p>
          <Button icon="plus" variant={props.all.length < 2 ? "primary" : undefined} onClick={() => setAdding(true)}>Add passkey</Button>
        </li>
      </ul>
      <Show when={openers() === 1 && vaultKeys().length > 0}>
        <p class="callout account-warning" data-tone="warn"><Icon name="alert" /><span>Only one passkey opens your vault. When you lose it, everything in your vault is lost too.</span></p>
      </Show>
      <Show when={adding()}><AddPasskey onAdded={() => void props.refresh()} onClose={() => setAdding(false)} /></Show>
    </section>
  );
}

function PasskeyRow(props: { passkey: Passkey; others: Passkey[]; openers: number; refresh: Refresh }): JSX.Element {
  const menu = createMenu();
  const [renaming, setRenaming] = createSignal(false);
  const [newName, setNewName] = createSignal<string>();
  const [sharing, setSharing] = createSignal(false);
  let row!: HTMLLIElement;
  let more!: HTMLButtonElement;
  const name = () => newName() ?? props.passkey.name;
  const rename = async (next: string, byKey: boolean) => {
    setRenaming(false);
    if (byKey) more.focus({ preventScroll: true });
    if (!next || next === props.passkey.name) return;
    setNewName(next);
    try { await api("PATCH", `/api/account/passkeys/${props.passkey.id}`, { name: next }); await props.refresh(); } catch (error) { failed("Not renamed.", error); }
    setNewName(undefined);
  };
  const share = async () => {
    setSharing(true);
    try {
      await shareVaultWith(props.passkey.credential_id);
      toast(`${name()} opens your vault now`, { kind: "ok" });
      await props.refresh();
    } catch (error) { failed(`${name()} can't open your vault yet.`, error); }
    setSharing(false);
  };
  const remove = () => openOverlay({
    kind: "ask", title: `Remove ${name()}?`, icon: "trash", no: "Keep it", yes: "Remove passkey",
    text: [
      `It can't sign in or open your vault any more. Browsers that signed in with it are signed out${props.passkey.this ? ", and this is one of them" : ""}.`,
      // Who removes the one that works is locked out when the other one does not.
      props.others.every((other) => !other.last_used_at) && `Nobody has signed in with ${props.others.length > 1 ? "the others" : props.others[0]!.name} yet, so try that first in another browser.`,
      "Delete it from where you saved it as well.",
    ].filter(Boolean).join(" "),
    run: async () => {
      const moveOn = focusBeside(row, "[aria-expanded]");
      await confirmed(() => request("DELETE", `/api/account/passkeys/${props.passkey.id}`));
      toast(`Removed ${name()}`);
      // This browser may have gone with it.
      await checkSession();
      if (session().state === "signed-in") void props.refresh().then(moveOn);
    },
  });
  const items = (): MenuItem[] => [
    { label: "Rename", icon: "pencil", onSelect: () => setRenaming(true) },
    ...(props.passkey.opens_vault ? [] : [{ label: "Let it open the vault", icon: "key" as const, onSelect: () => void share() }]),
    "separator",
    { label: "Remove", icon: "trash", danger: true, disabled: !props.others.length, onSelect: remove },
  ];
  return (
    <li class="account-row" ref={row} onContextMenu={(event) => { if (!renaming()) menu.open(event, items()); }}>
      <span class="account-icon"><Icon name="passkey" size={16} /></span>
      <div class="lines">
        <Show when={renaming()} fallback={<span class="account-name"><strong title={name()}>{name()}</strong><Show when={props.passkey.this}><span class="badge">Signed in here</span></Show></span>}>
          <RenameInput label="Name of the passkey" value={name()} maxLength={60} onSave={rename} onCancel={() => { setRenaming(false); more.focus({ preventScroll: true }); }} />
        </Show>
        <span>{props.passkey.last_used_at ? `Used ${when(props.passkey.last_used_at, clock())}` : "Not used yet"} · <Show when={props.passkey.opens_vault} fallback={<span class="account-weak">Can't open the vault yet</span>}>Opens the vault</Show></span>
      </div>
      <Show when={!props.passkey.opens_vault && props.openers > 0}><Button class="account-share" busy={sharing()} onClick={share}>Let it open the vault</Button></Show>
      <IconButton ref={more} icon="more" label={`More for ${name()}`} aria-expanded={menu.isOpen()} onClick={(event) => menu.open(event, items())} />
      {menu.view()}
    </li>
  );
}

function Browsers(props: { all: Browser[]; refresh: Refresh }): JSX.Element {
  return (
    <section class="section">
      <h2 class="section-title">Browsers<span class="muted">{props.all.length}</span></h2>
      <ul class="rows">
        <For each={props.all}>{(browser) => <BrowserRow browser={browser} refresh={props.refresh} />}</For>
        <li class="account-add">
          <p class="setting-text">For a lost phone, sign out that one. Your sessions keep running.</p>
          <Button onClick={askSignOut}>Sign out all browsers</Button>
        </li>
      </ul>
    </section>
  );
}

const askSignOut = () => openOverlay({
  kind: "ask", title: "Sign out all browsers?", text: "Every browser, this one too, then needs your passkey again. Your sessions keep running.",
  no: "Stay signed in", yes: "Sign out all browsers", icon: "log-out", run: signOutEverywhere,
});

function BrowserRow(props: { browser: Browser; refresh: Refresh }): JSX.Element {
  const [busy, setBusy] = createSignal(false);
  let row!: HTMLLIElement;
  const signOut = async () => {
    const moveOn = focusBeside(row, "button");
    setBusy(true);
    try {
      await request("DELETE", `/api/account/browsers/${props.browser.id}`);
      toast(`Signed out ${props.browser.name}`, { kind: "ok" });
    } catch (error) { failed("Not signed out.", error); }
    await props.refresh();
    setBusy(false);
    moveOn();
  };
  const since = () => when(props.browser.created_at, clock(), shortDay);
  return (
    <li class="account-row" ref={row}>
      <span class="account-icon"><Icon name={/Android|iPhone|iPad/.test(props.browser.name) ? "phone" : "monitor"} size={16} /></span>
      <div class="lines">
        <span class="account-name"><strong title={props.browser.name}>{props.browser.name}</strong><Show when={props.browser.this}><span class="badge" data-tone="accent">This browser</span></Show><Show when={props.browser.locked}><span class="badge">Locked</span></Show></span>
        <span>{props.browser.this ? `Signed in ${since()}` : `Used ${ago(props.browser.last_seen_at, clock())} · signed in ${since()}`}</span>
      </div>
      <Show when={!props.browser.this}><Button busy={busy()} aria-label={`Sign out ${props.browser.name}`} onClick={signOut}>Sign out</Button></Show>
    </li>
  );
}

const LOCKS: { after: number | null; label: string; time: string }[] = [
  { after: null, label: "Never", time: "" },
  { after: 15, label: "After 15 minutes away", time: "15 minutes" },
  { after: 60, label: "After 1 hour away", time: "an hour" },
  { after: 480, label: "After 8 hours away", time: "8 hours" },
  { after: 1440, label: "After 1 day away", time: "a day" },
];
const handheld = matchMedia("(pointer: coarse)").matches;

/** When this browser asks for the passkey again. */
export function Lock(props: { of: AccountState }): JSX.Element {
  const { state, refresh } = props.of;
  const [busy, setBusy] = createSignal(false);
  /** What this page knows about it before the server has answered. */
  const after = () => { const now = session(); return state.account ? state.account.lock.after_minutes : now.state === "signed-in" ? now.user.lock_after_minutes ?? null : null; };
  const chosen = createMemo(() => LOCKS.find((item) => item.after === after()));
  const note = () => (chosen()?.after
    ? `This browser locks when nobody has used it for ${chosen()!.time}. Whoever picks it up then can't open your servers. Your sessions keep running.`
    : handheld ? "This browser never locks. Whoever picks up this device unlocked can open all your servers, so an hour is wiser."
    : "This browser never locks. That is fine on a computer that only you use and that locks its own screen.");
  const choose = async (select: HTMLSelectElement) => {
    const after_minutes = select.value ? Number(select.value) : null;
    setBusy(true);
    try {
      await confirmed(() => api("PUT", "/api/account/lock", { after_minutes }));
      await refresh();
      // This page keeps an eye on the time too.
      await checkSession();
    } catch (error) {
      select.value = String(after() ?? "");
      failed("The lock is as it was.", error);
    }
    setBusy(false);
  };
  return (
    <Row label="Ask for the passkey again" for="lock-after" note={note()}>
      <select id="lock-after" class="select account-lock" disabled={!state.account} aria-busy={busy() || undefined} value={String(after() ?? "")} onChange={(event) => void choose(event.currentTarget)}>
        <For each={LOCKS}>{(item) => <option value={item.after ?? ""}>{item.label}</option>}</For>
      </select>
    </Row>
  );
}
