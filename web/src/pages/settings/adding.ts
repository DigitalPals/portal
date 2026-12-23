import { createSignal } from "solid-js";
import { confirm, confirmed } from "../../api/account";
import { api } from "../../api/http";
import { errorText } from "../../lib/util";
import { fromBase64Url, toBase64Url } from "../../vault/bytes";
import { askPasskey, keyOf, PRF, type PasskeyKey } from "../../vault/passkey";
import { shareVault } from "../../vault/spare";
import { unlockVault, vaultAccess } from "../../vault/vault";

// Adding a passkey, one step after the other: a passkey that works, the new one, and then the
// vault for it. Browsers can want a click before each question, and people can close
// one. So a step that fails can be done again, and what was done before it stays.

export type Step = "confirm" | "make" | "vault" | "done";

interface CreationStart {
  flow_id: string;
  public_key: { publicKey: Record<string, unknown> & { challenge: string; user: { id: string; name: string; displayName: string }; excludeCredentials?: { id: string; type: "public-key" }[]; extensions?: object } };
}

const makeText = (error: unknown): string => (error instanceof DOMException && error.name === "InvalidStateError"
  ? "There is a passkey for Portal in this place already. Choose another one." : errorText(error));

/** `signal`: the owner closed the dialog. Then no question stays open, and nothing is saved any more. */
export function createAdding(onAdded: () => void, signal?: AbortSignal) {
  const [step, setStep] = createSignal<Step>("confirm");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  /** The new passkey was made, and can sign in only. The server does not know it yet. */
  const [weak, setWeak] = createSignal(false);
  const [added, setAdded] = createSignal<{ id: string; name: string }>();
  /** Whether it opens the vault, once it is there. */
  const [opens, setOpens] = createSignal(false);
  let made: { flow_id: string; credential: PublicKeyCredential } | undefined;
  let answer: PasskeyKey | undefined;

  async function make(): Promise<void> {
    const { flow_id, public_key: { publicKey } } = await confirmed(() => api<CreationStart>("POST", "/api/account/passkeys/start", {}), signal);
    const credential = await navigator.credentials.create({ signal, publicKey: {
      ...publicKey,
      challenge: fromBase64Url(publicKey.challenge),
      user: { ...publicKey.user, id: fromBase64Url(publicKey.user.id) },
      excludeCredentials: publicKey.excludeCredentials?.map((item) => ({ ...item, id: fromBase64Url(item.id) })),
      extensions: { ...publicKey.extensions, ...PRF },
    } as unknown as PublicKeyCredentialCreationOptions }) as PublicKeyCredential;
    made = { flow_id, credential };
    // Some browsers let it answer right away, others only say that it can.
    answer = await keyOf(credential);
    if (answer || credential.getClientExtensionResults().prf?.enabled) await save();
    else setWeak(true);
  }

  async function save(): Promise<void> {
    signal?.throwIfAborted();
    const { flow_id, credential } = made!;
    const response = credential.response as AuthenticatorAttestationResponse;
    setAdded(await confirmed(() => api<{ id: string; name: string }>("POST", "/api/account/passkeys/finish", {
      flow_id,
      credential: {
        id: credential.id,
        rawId: toBase64Url(credential.rawId),
        type: credential.type,
        // What it opens the vault with stays here: the server must never have it.
        extensions: {},
        response: {
          clientDataJSON: toBase64Url(response.clientDataJSON),
          attestationObject: toBase64Url(response.attestationObject),
          transports: response.getTransports?.() ?? [],
        },
      },
    }), signal));
    onAdded();
    setStep(weak() ? "done" : "vault");
    setWeak(false);
  }

  const steps: Record<Exclude<Step, "done">, () => Promise<void>> = {
    async confirm() {
      const key = await confirm(signal);
      // The same answer opens the vault here, which is needed for the last step.
      if (key && vaultAccess() !== "unlocked") await unlockVault(key).catch(() => {});
      setStep("make");
    },
    make,
    async vault() {
      answer ??= await askPasskey([made!.credential.id]);
      await shareVault(answer);
      setOpens(true);
      onAdded();
      setStep("done");
    },
  };

  /** Goes on from where it is, for as long as nothing stands in the way. */
  async function go(action?: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await action?.();
      for (let now = step(); now !== "done" && !weak(); now = step()) await steps[now]();
    } catch (cause) {
      setError(step() === "make" ? makeText(cause) : errorText(cause));
    }
    setBusy(false);
  }

  return {
    step, busy, error, weak, added, opens,
    go: () => go(),
    /** Another place for the new passkey. Nothing was saved of this one. */
    again: () => { setWeak(false); return go(); },
    /** The new passkey signs in and does no more. */
    keep: () => go(save),
    /** The passkey is there, and gets the vault another time. */
    finish: () => { setError(""); setStep("done"); },
  };
}
