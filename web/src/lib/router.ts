import { createSignal } from "solid-js";

// A handful of flat routes; the server serves index.html for each of them.
// `/t/<session id>` is an open terminal tab.
export type Page = "hosts" | "sessions" | "snippets" | "vault" | "settings";
export type Route = { page: Page } | { tab: string };

const PATHS: Record<Page, string> = { hosts: "/", sessions: "/sessions", snippets: "/snippets", vault: "/vault", settings: "/settings" };

function parse(path: string): Route {
  const tab = /^\/t\/([0-9a-f-]{36})$/.exec(path);
  if (tab) return { tab: tab[1]! };
  const page = (Object.keys(PATHS) as Page[]).find((key) => PATHS[key] === path);
  return { page: page ?? "hosts" };
}

const [route, setRoute] = createSignal<Route>(parse(location.pathname));
export { route };
export const titleOf = (page: Page): string => page[0]!.toUpperCase() + page.slice(1);
export const hrefOf = (to: Route): string => ("tab" in to ? `/t/${to.tab}` : PATHS[to.page]);
export const currentPage = (): Page | undefined => { const at = route(); return "page" in at ? at.page : undefined; };
export const currentTab = (): string | undefined => { const at = route(); return "tab" in at ? at.tab : undefined; };

export function go(to: Route, replace = false): void {
  const path = hrefOf(to);
  if (path !== location.pathname) history[replace ? "replaceState" : "pushState"](null, "", path);
  setRoute(to);
}
addEventListener("popstate", () => setRoute(parse(location.pathname)));
