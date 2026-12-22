import { focusPage } from "./focus";

const STEPS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"] as const;
type Step = (typeof STEPS)[number];

/** Where an arrow key leads in a grid of `count` cards. -1 is above the first row. */
export function nextCard(at: number, count: number, columns: number, key: Step): number {
  switch (key) {
    case "ArrowLeft": return Math.max(0, at - 1);
    case "ArrowRight": return Math.min(count - 1, at + 1);
    case "ArrowUp": return at - columns < 0 ? -1 : at - columns;
    // From the last full row into a shorter one: its last card.
    case "ArrowDown": return at + columns < count ? at + columns : Math.floor(at / columns) < Math.floor((count - 1) / columns) ? count - 1 : at;
    case "Home": return 0;
    case "End": return count - 1;
  }
}

/** Arrow keys between the cards of a grid. `selector` finds the main button of each card. */
export function moveBetweenCards(event: KeyboardEvent & { currentTarget: HTMLElement }, selector: string, above?: () => void): void {
  const key = STEPS.find((item) => item === event.key);
  if (!key || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !(event.target as Element).matches(selector)) return;
  event.preventDefault();
  const cards = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)];
  const columns = getComputedStyle(event.currentTarget).gridTemplateColumns.split(" ").length;
  const next = nextCard(cards.indexOf(event.target as HTMLElement), cards.length, columns, key);
  if (next < 0) above?.();
  else cards[next]?.focus();
}

/** Call this before a card goes away and the result after it: the focus moves to the card beside it, else to the top of the page. */
export function focusBeside(card: HTMLElement, selector: string): () => void {
  const next = (card.nextElementSibling ?? card.previousElementSibling)?.querySelector<HTMLElement>(selector);
  return () => setTimeout(() => {
    if (document.activeElement !== document.body) return;
    if (next?.isConnected) next.focus({ preventScroll: true });
    else focusPage();
  });
}
