import { createResource, createSignal, For, Show, type JSX } from "solid-js";
import { changeEvents, howToAllow, permission, readAlerts, removeDevice, sendTest, support, turnOff, turnOn, wanted, type AlertDevice, type AlertEvents } from "../../data/alerts";
import { day } from "../../lib/text";
import { openOverlay } from "../../shell/overlays";
import { Button, Switch, toast } from "../../ui";
import { Group, Row } from "./parts";

const MARKS = "https://github.com/digitalpals/portal/blob/main/docs/server.md#alerts";
const EVENTS: { key: keyof AlertEvents; label: string; note: JSX.Element }[] = [
  { key: "attention", label: "A program needs you", note: "It has a question, is done or has failed. Also notifications that programs send." },
  { key: "commands", label: "A long command has ended", note: <>After 30 seconds or more. fish tells Portal when one ends, <a class="link" href={MARKS} target="_blank" rel="noopener noreferrer">other shells need a setting</a>.</> },
  { key: "bell", label: "The bell rings", note: "Some programs ring it often." },
];
const failed = (error: unknown) => toast(error instanceof Error ? error.message : String(error), { kind: "error" });

/** Messages to this device when a terminal needs the owner. */
export function Alerts(): JSX.Element {
  const [data, { refetch, mutate }] = createResource(readAlerts);
  const alerts = () => (data.error ? undefined : data.latest);
  const mine = () => alerts()?.devices.find((device) => device.this);
  const others = () => alerts()?.devices.filter((device) => !device.this) ?? [];
  /** What was asked for, until the server has answered. */
  const [asked, setAsked] = createSignal<boolean>();
  const [testing, setTesting] = createSignal(false);
  // The last known answer while loading, so the switch does not move by itself.
  const isOn = () => asked() ?? (alerts() ? mine() !== undefined && permission() === "granted" : wanted());
  const possible = () => support() === "yes" && permission() !== "denied" && !data.error && alerts()?.available !== false;

  const note = () => {
    if (support() === "home-screen") return "On an iPhone or iPad only an app on the Home Screen gets alerts. Tap Share, then Add to Home Screen, and open Portal from there.";
    if (support() === "no") return "This browser can't show alerts. Current versions of Chrome, Edge, Firefox and Safari can.";
    if (permission() === "denied") return `Your browser blocks alerts from Portal. ${howToAllow()}`;
    if (data.error) return `Can't load your alerts. ${(data.error as Error).message}`;
    if (asked() && !mine()) return "Waiting for your browser.";
    return alerts()?.reason ?? "A message on this device when a terminal needs you, also when Portal is closed.";
  };

  // The browser only asks for permission in the click itself, so nothing may come before turnOn().
  async function change(on: boolean): Promise<void> {
    setAsked(on);
    try { await (on ? turnOn() : turnOff(mine()?.id)); } catch (error) { failed(error); }
    await refetch();
    setAsked(undefined);
  }
  async function choose(device: AlertDevice, key: keyof AlertEvents, on: boolean): Promise<void> {
    const events = { ...device.events, [key]: on };
    mutate((all) => all && { ...all, devices: all.devices.map((item) => (item.this ? { ...item, events } : item)) });
    try { await changeEvents(events); } catch (error) { failed(error); await refetch(); }
  }
  async function test(): Promise<void> {
    setTesting(true);
    try { await sendTest(); toast("Sent. It shows up in a moment.", { kind: "ok" }); } catch (error) { failed(error); await refetch(); }
    setTesting(false);
  }
  const askToStop = ({ id, name }: AlertDevice) => openOverlay({
    kind: "ask", title: `Stop alerts on ${name}?`, text: "To start them again, open these settings on that device.",
    no: "Keep them", yes: "Stop alerts", run: async () => { await removeDevice(id); await refetch(); },
  });

  return (
    <Group title="Alerts">
      <Row label="Alerts on this device" note={note()}>
        <Show when={possible()} fallback={<Show when={data.error && support() === "yes"}><Button icon="refresh" busy={data.loading} onClick={() => void refetch()}>Try again</Button></Show>}>
          <Switch label="Alerts on this device" checked={isOn()} onChange={(on) => void change(on)} />
        </Show>
      </Row>
      <Show when={possible() && isOn() && mine()}>
        {(device) => (
          <>
            <For each={EVENTS}>
              {({ key, label, note }) => <Row label={label} note={note}><Switch label={label} checked={device().events[key]} onChange={(on) => void choose(device(), key, on)} /></Row>}
            </For>
            <Row label="Try it" note="Sends one alert to this device."><Button busy={testing()} onClick={() => void test()}>Send a test</Button></Row>
          </>
        )}
      </Show>
      <For each={others()}>
        {(device) => <Row label={device.name} note={`Gets alerts since ${day(device.created_at)}.`}><Button aria-label={`Stop alerts on ${device.name}`} onClick={() => askToStop(device)}>Stop alerts</Button></Row>}
      </For>
    </Group>
  );
}
