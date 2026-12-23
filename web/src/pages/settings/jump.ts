import { go } from "../../lib/router";

/** A part of the settings page that a link on another page leads to. */
let part: string | undefined;

export function goToSetting(id: string): void {
  part = id;
  go({ page: "settings" });
}

/** For the part itself, once it is on the page. */
export function arrive(node: HTMLElement): void {
  if (part !== node.id) return;
  part = undefined;
  node.scrollIntoView({ block: "start" });
  node.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
}
