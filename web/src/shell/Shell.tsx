import { createEffect, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { openSession, tabTitle } from "../data/names";
import { allSessions, needing, refreshSessions } from "../data/sessions";
import { activeTab, tabs } from "../data/tabs";
import { currentPage, currentTab, go, titleOf } from "../lib/router";
import { Spinner } from "../ui/controls";
import { whenIdle } from "../ui/late";
import { toast, Toasts } from "../ui/toast";
import { Hosts } from "../pages/Hosts";
import { createParts, Loaded } from "./parts";
import { BottomNav, Sidebar } from "./Sidebar";
import { installShortcuts } from "./shortcuts";
import { TabBar } from "./TabBar";

const terminals = createParts({ deck: () => Promise.all([import("../terminal/TerminalDeck"), import("../ui/MenuPopup")]).then(([file]) => file.default) });
const pages = createParts({
  hosts: async () => Hosts,
  sessions: () => import("../pages/Sessions").then((file) => file.default),
  snippets: () => import("../pages/Snippets").then((file) => file.default),
  vault: () => import("../pages/Vault").then((file) => file.default),
  settings: () => import("../pages/Settings").then((file) => file.default),
});

export function Shell(): JSX.Element {
  onCleanup(installShortcuts());
  // Fetch the terminal while the user is still choosing a host, then the other pages.
  onMount(() => whenIdle(() => { void terminals.load("deck").catch(() => {}).then(pages.prefetch); }));
  const inTerminal = () => currentTab() !== undefined;
  /** A link, a bookmark or the Back button leads to a session without a tab. */
  const missing = () => (activeTab() ? undefined : currentTab());
  createEffect(on([missing, () => allSessions.error], ([id]) => { if (id) void attach(id); }));

  createEffect(() => {
    const tab = activeTab(), page = currentPage(), many = needing().length;
    document.title = `${many ? `(${many}) ` : ""}${tab ? tabTitle(tab) : page ? titleOf(page) : "Session"} · Portal`;
  });
  onCleanup(() => { document.title = "Portal"; });
  // Also later: messages, alerts to this device and the number on the app's icon.
  let stopAlerts: (() => void) | undefined, gone = false;
  onMount(() => whenIdle(() => void import("./more").then((more) => { if (!gone) stopAlerts = more.startAlerts(); }).catch(() => {})));
  onCleanup(() => { gone = true; stopAlerts?.(); });

  return (
    <div class="app" data-terminal={inTerminal() ? "" : undefined} data-tabs={tabs.length ? "" : undefined}>
      <TabBar />
      <Sidebar />
      <main class="main">
        {/* Terminals stay mounted behind the pages, so switching back is instant. */}
        <Show when={tabs.length > 0}><div class="terminals" hidden={!inTerminal()}><Loaded from={terminals} name="deck" /></div></Show>
        <Show when={currentPage()} keyed>{(page) => <Loaded from={pages} name={page} />}</Show>
        <Show when={missing()}><p class="finding loading" role="status"><Spinner />Looking for this session</p></Show>
      </main>
      <BottomNav />
      <Toasts />
    </div>
  );
}

async function attach(id: string): Promise<void> {
  await refreshSessions();
  if (allSessions.error || currentTab() !== id || activeTab()) return;
  const session = allSessions.list.find((item) => item.session_id === id);
  if (session) return openSession(session);
  go({ page: "hosts" }, true);
  toast("Portal no longer has this session.");
}
