/** Where the focus goes when the thing that had it is gone. */
export const focusPage = (): void => document.querySelector<HTMLElement>(".page h1")?.focus({ preventScroll: true });
