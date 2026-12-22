import { createEffect, createSignal, type JSX } from "solid-js";

/** The code Portal desktop shows next to a vault request (enrollment_public_key_fingerprint). */
export function DeviceCode(props: { publicKey: string }): JSX.Element {
  // Not a resource: that would suspend, and so remove, the open dialog around it.
  const [code, setCode] = createSignal("\u00a0");
  createEffect(() => {
    const der = props.publicKey;
    Promise.resolve().then(() => crypto.subtle.digest("SHA-256", Uint8Array.from(atob(der), (char) => char.charCodeAt(0)))).then(
      (digest) => { if (der === props.publicKey) setCode(`SHA256:${btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`); },
      () => setCode("unavailable"),
    );
  });
  return <code class="device-code">{code()}</code>;
}
