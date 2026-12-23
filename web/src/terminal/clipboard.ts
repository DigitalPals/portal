import { filesFrom } from "../files/drop";
import { errorText } from "../lib/util";

// Copying, pasting and turning images into something the server accepts.

/** In bytes. As base64 it has to fit in one WebSocket message, of which the server accepts 64 MiB. */
export const MAX_IMAGE = 48_000_000;

/** False when the browser refused, for example without a recent click or key press. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Pasted text cannot carry control sequences: "end of paste" inside it would let the rest run as commands. */
export const cleanPaste = (text: string): string => text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, "");

export type Pasted = { text: string } | { images: Blob[] } | { files: File[] } | undefined;

/** Text wins: a copied table brings its picture along. */
export function fromEvent(data: DataTransfer | null): Pasted {
  const text = data?.getData("text/plain");
  if (text) return { text };
  const files = filesFrom(data);
  if (!files.length) return undefined;
  // Pictures go to a program in the terminal, which gets their place. Other files go to a folder.
  return files.every((file) => file.type.startsWith("image/")) ? { images: files } : { files };
}

/** Ask the browser for the clipboard, which can show a question of its own. */
export async function readClipboard(): Promise<Pasted> {
  if (!navigator.clipboard) throw new Error("This page can only read the clipboard over HTTPS.");
  try {
    if (!navigator.clipboard.read) return { text: await navigator.clipboard.readText() };
    const images: Blob[] = [];
    for (const item of await navigator.clipboard.read()) {
      if (item.types.includes("text/plain")) {
        const text = await (await item.getType("text/plain")).text();
        if (text) return { text };
      }
      const image = item.types.find((type) => type.startsWith("image/"));
      if (image) images.push(await item.getType(image));
    }
    return images.length ? { images } : undefined;
  } catch (error) {
    throw new Error(error instanceof DOMException && error.name === "NotAllowedError"
      ? "Your browser does not let this page read the clipboard." : errorText(error));
  }
}

/** The server takes PNG only. */
export async function toPng(image: Blob): Promise<Blob> {
  if (image.type === "image/png") return image;
  const bitmap = await createImageBitmap(image).catch(() => { throw new Error("This image can't be read."); });
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
  bitmap.close();
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("This image is too large to convert.");
  return png;
}

export const toBase64 = (blob: Blob): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => { const url = reader.result as string; resolve(url.slice(url.indexOf(",") + 1)); };
  reader.onerror = () => reject(new Error("The image could not be read."));
  reader.readAsDataURL(blob);
});

/** portal-paste-20261221-214500-3fa9c1.png */
export function pasteName(at = new Date()): string {
  const two = (value: number) => String(value).padStart(2, "0");
  const random = crypto.getRandomValues(new Uint32Array(1))[0]!.toString(16).padStart(8, "0").slice(0, 6);
  return `portal-paste-${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}-${random}.png`;
}

/** What a program puts on the clipboard with OSC 52: "c;aGVsbG8=" to "hello". Undefined for a question ("c;?") and for nonsense. */
export function clipboardText(data: string): string | undefined {
  const base64 = data.slice(data.indexOf(";") + 1);
  if (!base64 || base64 === "?" || base64.length > 2_000_000) return undefined;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
  } catch {
    return undefined;
  }
}
