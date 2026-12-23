import { Show, type JSX } from "solid-js";

// What the groups of the settings page are made of.

export const Group = (props: { title: string; children: JSX.Element }): JSX.Element => (
  <section class="section"><h2 class="section-title">{props.title}</h2><div class="rows">{props.children}</div></section>
);

/** One setting: what it is on the left, the control on the right. */
export const Row = (props: { label: string; for?: string; note?: JSX.Element; children?: JSX.Element }): JSX.Element => (
  <div class="setting">
    <div class="setting-text"><Show when={props.for} fallback={<span class="setting-label">{props.label}</span>}>{(id) => <label class="setting-label" for={id()}>{props.label}</label>}</Show><Show when={props.note}><p>{props.note}</p></Show></div>
    {props.children}
  </div>
);
