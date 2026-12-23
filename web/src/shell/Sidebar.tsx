import { createSignal, For, Show, type JSX } from "solid-js";
import { prefs, setPref } from "../data/prefs";
import { activeSessions, needing } from "../data/sessions";
import { currentPage, currentTab, go, hrefOf, titleOf, type Page } from "../lib/router";
import { Icon, type IconName } from "../ui/Icon";

/** `count` shows a number, which is read out with the name. `needs`: how many of those need the owner. */
const NAV: { page: Page; icon: IconName; count?: () => number; needs?: () => number }[] = [
  { page: "hosts", icon: "server" },
  { page: "sessions", icon: "stack", count: () => activeSessions().length, needs: () => needing().length },
  { page: "snippets", icon: "code" },
  { page: "vault", icon: "key" },
  { page: "settings", icon: "settings" },
];

const NavItem = (props: { item: (typeof NAV)[number]; collapsed?: boolean }): JSX.Element => {
  const { page, icon, count, needs } = props.item;
  const title = titleOf(page);
  const label = () => [title, count?.() && `${count()} running`, needs?.() && `${needs()} waiting for you`].filter(Boolean).join(", ");
  return (
    <a class="nav-item" href={hrefOf({ page })} aria-current={currentPage() === page ? "page" : undefined} title={props.collapsed ? label() : undefined} aria-label={label()}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        go({ page });
      }}>
      <Icon name={icon} />
      <span class="nav-label">{title}</span>
      <Show when={needs?.()}><span class="dot" data-tone="warn" data-sign="!" /></Show>
      <Show when={count?.()}>{(running) => <span class="count">{running()}</span>}</Show>
    </a>
  );
};

// In a small window only the icons, whatever the preference is.
const small = matchMedia("(max-width: 860px)");
const [tight, setTight] = createSignal(small.matches);
small.addEventListener("change", () => setTight(small.matches));

export function Sidebar(): JSX.Element {
  const place = () => (currentTab() ? "terminal" : "pages");
  const collapsed = () => tight() || !prefs.sidebar[place()];
  return (
    <nav class="sidebar" aria-label="Main" data-collapsed={collapsed() ? "" : undefined}>
      <For each={NAV}>{(item) => <NavItem item={item} collapsed={collapsed()} />}</For>
      <Show when={!tight()}>
        <button type="button" class="nav-item sidebar-foot" title={collapsed() ? "Expand sidebar" : undefined} aria-label={collapsed() ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!collapsed()}
          onClick={() => setPref("sidebar", { ...prefs.sidebar, [place()]: collapsed() })}>
          <Icon name="panel" /><span class="nav-label">Collapse</span>
        </button>
      </Show>
    </nav>
  );
}

export const BottomNav = (): JSX.Element => (
  <nav class="bottom-nav" aria-label="Main"><For each={NAV}>{(item) => <NavItem item={item} />}</For></nav>
);
