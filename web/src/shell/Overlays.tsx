import { createEffect, ErrorBoundary, onMount, Show, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { didNotOpen, whenIdle } from "../ui/late";
import { closeOverlay, overlay, type Overlay } from "./overlays";
import { createParts } from "./parts";

const views = createParts<Overlay["kind"]>({
  palette: () => import("./Palette").then((file) => file.Palette),
  host: () => import("./HostEditor").then((file) => file.HostEditor),
  group: () => import("./GroupEditor").then((file) => file.GroupEditor),
  ask: () => import("./Ask").then((file) => file.Ask),
  unlock: () => import("./Unlock").then((file) => file.Unlock),
  shortcuts: () => import("./Shortcuts").then((file) => file.Shortcuts),
  snippet: () => import("./SnippetEditor").then((file) => file.SnippetEditor),
  "vault-key": () => import("./VaultKeyEditor").then((file) => file.VaultKeyEditor),
});

export function Overlays(): JSX.Element {
  onMount(() => whenIdle(views.prefetch));
  createEffect(() => { const open = overlay(); if (open) views.load(open.kind).catch(broken); });
  return (
    <Show when={overlay()} keyed>
      {(open) => (
        <Show when={views.get(open.kind)}>
          {(view) => (
            <ErrorBoundary fallback={(error) => { queueMicrotask(() => broken(error)); return null; }}>
              <Dynamic component={view()} {...open} onClose={() => { if (overlay() === open) closeOverlay(); }} />
            </ErrorBoundary>
          )}
        </Show>
      )}
    </Show>
  );
}

function broken(error: unknown): void {
  closeOverlay();
  didNotOpen(error);
}
