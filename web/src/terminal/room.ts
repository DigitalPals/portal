import type { Room } from "../ui/toast";

/**
 * Where messages can stand while terminals are on screen. They come in the corner of the window, on
 * whatever is at the bottom of the terminal there: keys, the text box, uploads, a password that is
 * offered. A phone has no corner to spare. When somebody types at the bottom of it, they stand below the tabs.
 */
export function roomOverTerminals(): Room {
  const { clientWidth, clientHeight } = document.documentElement;
  const pane = document.querySelector("dialog:modal") ? undefined : [...document.querySelectorAll(".term:not([hidden])")].find((node) => {
    const { right, bottom } = node.getBoundingClientRect();
    return right > clientWidth - 40 && bottom > clientHeight - 40;
  });
  const screen = pane?.querySelector(".term-screen")?.getBoundingClientRect();
  if (!pane || !screen) return { floor: 0 };
  const top = (node: Element) => node.getBoundingClientRect().top;
  const above = [...pane.querySelectorAll(".term-corner > div > *, .fill-stack > *")].map(top);
  // xterm.js keeps its text field at the cursor.
  const cursor = pane.querySelector(".xterm-helper-textarea");
  return {
    floor: Math.round(clientHeight - Math.min(screen.bottom, ...above)),
    top: clientWidth <= 720 && cursor !== null && top(cursor) > screen.top + screen.height / 2,
  };
}
