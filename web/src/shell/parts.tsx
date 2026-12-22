import { createSignal, ErrorBoundary, onMount, Show, untrack, type Component, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { Button, EmptyState } from "../ui/controls";
import { isUpdate, reload } from "../ui/late";

type Part = Component<any>;

/**
 * Parts of the app that load on first use. Not lazy(): that remembers a failed load for
 * good and needs a Suspense, which takes an open <dialog> out of the page and so ends its
 * modal state.
 */
export function createParts<K extends string>(files: Record<K, () => Promise<Part>>) {
  const [parts, setParts] = createSignal<Partial<Record<K, Part>>>({});
  const load = async (name: K): Promise<void> => {
    if (untrack(parts)[name]) return;
    const part = await files[name]();
    setParts((all) => ({ ...all, [name]: part }));
  };
  return {
    get: (name: K): Part | undefined => parts()[name],
    load,
    /** Not part of the first load, but there before anyone needs them, and before a server update takes the files away. */
    prefetch: () => { for (const name in files) load(name).catch(() => {}); },
  };
}

/** Takes the place of a page that did not load or that broke. Terminals next to it go on. */
const Broken = (props: { error: unknown }): JSX.Element => (
  <div class="page">
    <EmptyState icon="refresh" title={isUpdate(props.error) ? "Portal was updated" : "Something went wrong here"}
      actions={<Button variant="primary" onClick={reload.run}>{reload.label}</Button>}>
      {isUpdate(props.error) ? "Reload to go on. Your sessions keep running." : `${String(props.error)}. Your sessions keep running.`}
    </EmptyState>
  </div>
);

/** One loaded part with everything that can go wrong. Mount it again to try again. */
export function Loaded<K extends string>(props: { from: ReturnType<typeof createParts<K>>; name: K }): JSX.Element {
  const [error, setError] = createSignal<unknown>();
  onMount(() => { props.from.load(props.name).catch(setError); });
  return (
    <ErrorBoundary fallback={(cause) => { console.error(cause); return <Broken error={cause} />; }}>
      <Show when={error()} fallback={<Show when={props.from.get(props.name)}>{(part) => <Dynamic component={part()} />}</Show>}>{(cause) => <Broken error={cause()} />}</Show>
    </ErrorBoundary>
  );
}
