import { createEffect, createMemo, createSignal, createUniqueId, For, Show, untrack, type JSX } from "solid-js";
import type { Host } from "../api/types";
import { hostOs } from "../data/hosts";
import { sync } from "../data/sync";
import { matches } from "../lib/details";
import { byName } from "../lib/text";
import { address } from "../lib/util";
import { Icon, OsTile, SearchField } from "../ui";

/** Hosts a command can run on. */
export const sshHosts = (): Host[] => sync.services.hosts.payload.hosts.filter((host) => host.protocol === "ssh").sort(byName);

/**
 * Choose any number of hosts. One tab stop, so it stays usable with a hundred of
 * them: type to filter, arrow keys to move, Enter to tick.
 */
export function HostPicker(props: { selected: string[]; onChange: (ids: string[]) => void; label: string; autofocus?: boolean }): JSX.Element {
  const id = createUniqueId();
  const [query, setQuery] = createSignal("");
  const [cursor, setCursor] = createSignal(-1);
  let list!: HTMLDivElement;
  // Hosts that were chosen at the start come first. Ticking one does not move it.
  const first = new Set(untrack(() => props.selected));
  const hosts = createMemo(() => sshHosts().sort((a, b) => Number(first.has(b.id)) - Number(first.has(a.id))));
  const shown = createMemo(() => hosts().filter((host) => matches(query(), host.name, host.hostname, host.username, ...host.tags)));
  const chosen = createMemo(() => new Set(props.selected));
  const count = () => hosts().filter((host) => chosen().has(host.id)).length;
  const allShown = () => shown().length > 0 && shown().every((host) => chosen().has(host.id));

  const toggle = (host: Host) => props.onChange(chosen().has(host.id) ? props.selected.filter((item) => item !== host.id) : [...props.selected, host.id]);
  const toggleShown = () => {
    const ids = new Set(shown().map((host) => host.id));
    const others = props.selected.filter((item) => !ids.has(item));
    props.onChange(allShown() ? others : [...others, ...ids]);
  };
  const move = (to: number) => {
    setCursor(Math.max(0, Math.min(to, shown().length - 1)));
    list.children[cursor()]?.scrollIntoView({ block: "nearest" });
  };
  const optionId = (at: number) => `${id}-${at}`;

  return (
    <div class="picker" role="group" aria-label={props.label}>
      <SearchField value={query()} placeholder="Filter hosts"
        ref={(node) => {
          node.setAttribute("role", "combobox");
          node.setAttribute("aria-expanded", "true");
          node.setAttribute("aria-controls", id);
          if (props.autofocus) node.autofocus = true;
          createEffect(() => { if (cursor() >= 0) node.setAttribute("aria-activedescendant", optionId(cursor())); else node.removeAttribute("aria-activedescendant"); });
          node.addEventListener("blur", () => setCursor(-1));
        }}
        onInput={(text) => { setQuery(text); setCursor(text.trim() ? 0 : -1); list.scrollTop = 0; }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") move(cursor() + 1);
          else if (event.key === "ArrowUp") move(cursor() - 1);
          else if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && shown()[cursor()]) toggle(shown()[cursor()]!);
          else return;
          event.preventDefault();
        }} />
      <div class="picker-list" id={id} role="listbox" aria-multiselectable="true" aria-label={props.label} ref={list} tabindex={-1}>
        <For each={shown()} fallback={<p class="picker-none">{hosts().length ? "No host matches." : "You have no SSH hosts yet."}</p>}>
          {(host, at) => (
            <div class="picker-item" role="option" id={optionId(at())} aria-selected={chosen().has(host.id)} data-cursor={cursor() === at() ? "" : undefined}
              onPointerDown={(event) => event.preventDefault()} onClick={() => toggle(host)}>
              <span class="check"><Icon name="check" size={12} /></span>
              <OsTile os={hostOs(host)} size={20} />
              <span class="picker-name">{host.name}</span>
              <span class="picker-address mono">{address(host)}</span>
            </div>
          )}
        </For>
      </div>
      <div class="picker-foot">
        <span aria-live="polite">{count()} of {hosts().length} chosen</span>
        <Show when={shown().length > 0}>
          <button type="button" class="link" onClick={toggleShown}>{allShown() ? "Clear" : "Choose"} {query().trim() ? `these ${shown().length}` : "all"}</button>
        </Show>
      </div>
    </div>
  );
}
