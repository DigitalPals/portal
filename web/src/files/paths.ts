import type { FileItem } from "../api/types";
import { byName } from "../lib/text";

// Paths and lists of files, as text. No DOM, no state.

export const join = (folder: string, name: string): string => `${folder.replace(/\/$/, "")}/${name}`;

/** Every folder on the way from the root, with its own path. */
export function crumbs(path: string): { name: string; path: string }[] {
  const names = path.split("/").filter(Boolean);
  return [{ name: "/", path: "/" }, ...names.map((name, at) => ({ name, path: "/" + names.slice(0, at + 1).join("/") }))];
}

/** The path in "file://web-1/srv/my%20app", as programs write it for a link or for the folder they are in. */
export function fileAddress(url: string): string | undefined {
  try {
    const { protocol, pathname } = new URL(url);
    return protocol === "file:" ? decodeURIComponent(pathname) : undefined;
  } catch {
    return undefined;
  }
}

/** For a command line. A backslash before every special character is what sh, bash, zsh and fish all read the same way. */
export const quote = (path: string): string => path.replace(/[ -~]/g, (char) => (/[\w@%+=:,./-]/.test(char) ? char : "\\" + char));
/** A name can hold a new line, on which a terminal would act. */
export const canType = (path: string): boolean => !/[\x00-\x1f\x7f-\x9f]/.test(path);
/**
 * Characters that can't be seen, or that turn the text around them, would let a name look like another one. The same list as `is_hidden`
 * in server/src/main.rs, and a blank sign of braille. Those that emoji and some languages are made with stay.
 */
export const visible = (name: string): string => name.replace(/[\x00-\x1f\x7f-\x9f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff0-\ufffb\u{e0000}-\u{e0fff}]/gu, "\ufffd");

/** The name for the host: "é" as one character, like everywhere on Linux, and never a path. */
export const hostName = (name: string): string => name.normalize("NFC").replaceAll("/", "_");
/** "notes-2.md" for the second "notes.md". */
export function numbered(name: string, number: number): string {
  const [, stem, end = ""] = /^(.+?)((?:\.tar)?\.[^.]+)?$/s.exec(name)!;
  return `${stem}-${number}${end}`;
}

const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];
/** "712 B", "2.1 KB", "48 MB". */
export function fileSize(bytes: number): string {
  let unit = 0;
  while (bytes >= 999.5 && unit < UNITS.length - 1) { bytes /= 1000; unit++; }
  return `${bytes.toLocaleString(undefined, { maximumFractionDigits: unit && bytes < 9.95 ? 1 : 0 })} ${UNITS[unit]}`;
}

export const isFolder = (item: FileItem): boolean => item.kind === "folder" || item.folder === true;
/** Something that can be downloaded, or replaced by an upload. */
export const isFile = (item: FileItem): boolean => item.kind === "file" || (item.kind === "link" && item.size !== undefined);

/** Folders first. */
export const sorted = (items: FileItem[]): FileItem[] => items.toSorted((a, b) => Number(isFolder(b)) - Number(isFolder(a)) || byName(a, b));

/** Every word has to be in the name. A filter that starts with a dot asks for a hidden file. */
export function filtered(items: FileItem[], query: string, hidden: boolean): FileItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const all = hidden || query.trimStart().startsWith(".");
  return items.filter(({ name }) => (all || !name.startsWith(".")) && words.every((word) => name.toLowerCase().includes(word)));
}
