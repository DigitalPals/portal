import { request } from "./http";

// Event streams from the server. EventSource cannot send the session key, so they are read with fetch.

/** Takes a text/event-stream in pieces of any size and calls `emit` for each whole event. */
export function eventParser(emit: (type: string, data: string) => void): (text: string) => void {
  let rest = "", type = "", data: string[] = [];
  return (text) => {
    // A "\r" at the very end can be half of a "\r\n".
    const lines = (rest + text).split(/\r\n|\n|\r(?!$)/);
    rest = lines.pop()!;
    for (const line of lines) {
      if (!line) {
        if (data.length) emit(type || "message", data.join("\n"));
        [type, data] = ["", []];
        continue;
      }
      // A comment starts with a colon, so its field has no name.
      const [, field, value] = /^([^:]*):? ?(.*)$/s.exec(line)!;
      if (field === "event") type = value!;
      else if (field === "data") data.push(value!);
    }
  };
}

/** The server sends a comment every 15 seconds. A stream that is silent for longer lost its connection. */
const SILENCE = 45_000;

/** Ends when the server closes the stream, and throws when it breaks, cannot be opened or `signal` stops it. */
export async function readEvents(path: string, signal: AbortSignal, onEvent: (type: string, data: string) => void): Promise<void> {
  const stream = new AbortController();
  const stop = () => stream.abort();
  signal.addEventListener("abort", stop);
  let timer = setTimeout(stop, SILENCE);
  try {
    const { body } = await request("GET", path, undefined, stream.signal);
    const reader = body!.getReader();
    const decoder = new TextDecoder();
    const parse = eventParser((type, data) => { if (!signal.aborted) onEvent(type, data); });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      clearTimeout(timer);
      timer = setTimeout(stop, SILENCE);
      parse(decoder.decode(value, { stream: true }));
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    stop();
  }
}
