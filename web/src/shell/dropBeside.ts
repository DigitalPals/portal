import { joinTab, mayJoin, splitOf, type Beside } from "../data/splits";
import { groupOf, tabs, tabsByUse, type Tab } from "../data/tabs";
import { currentTab, go } from "../lib/router";
import { boxes, cover, EVEN, half } from "../lib/split";
import type { Below } from "./dragTab";

/**
 * A tab that is dragged over the terminals goes beside the one under the pointer. Taking a tab
 * brings it to the front, so the terminal that was there before comes back to be the other half.
 */
export function dropBeside(tab: Tab): Below {
  const partner = tabsByUse().find((other) => other.id !== tab.id && (mayJoin(other) || (tab.group && other.group === tab.group)));
  let at: Beside | undefined;
  const preview = document.createElement("div");
  preview.className = "split-preview";
  const leave = () => { preview.remove(); if (at) go({ tab: tab.id }, true); at = undefined; };
  return {
    leave,
    over(x, y) {
      if (!partner) return false;
      if (!at && currentTab() === tab.id) go({ tab: partner.id }, true);
      // The tab itself is on screen too when it is dragged to another place among the same terminals.
      const pane = document.elementsFromPoint(x, y).find((node) => node.matches(".term") && node.id !== `panel-${tab.id}`);
      const target = tabs.find((other) => `panel-${other.id}` === pane?.id);
      if (!pane || !target) return at !== undefined;
      const { left, top, width, height } = pane.getBoundingClientRect(), side = half((x - left) / width, (y - top) / height);
      at = { tab: target.id, direction: side === "left" || side === "right" ? "row" : "column", before: side === "left" || side === "up" };
      const others = groupOf(target).filter((other) => other.id !== tab.id);
      const place = boxes(others.length + 1, target.group && others.length > 1 ? splitOf(target) : { ...EVEN, direction: at.direction })[others.indexOf(target) + (at.before ? 0 : 1)];
      Object.assign(preview.style, cover(place!));
      document.querySelector(".term-deck")!.append(preview);
      return true;
    },
    drop() {
      preview.remove();
      if (at) joinTab(tab.id, at);
      go({ tab: tab.id }, true);
    },
  };
}
