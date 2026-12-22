import { OS } from "./os";

/** Parse the Hub's OS detection the way the desktop does. */
export function detectOs(uname: string, osRelease?: string): string {
  const family = uname.trim().toLowerCase();
  if (family === "darwin") return "macos";
  if (/mingw|cygwin|msys/.test(family)) return "windows";
  if (family !== "linux") return family;
  const value = (key: string) => new RegExp(`^${key}=["']?([^"'\\n#]*)`, "m").exec(osRelease ?? "")?.[1]?.trim().toLowerCase() ?? "";
  const alias: Record<string, string> = {
    archlinux: "arch", rhel: "redhat", linuxmint: "mint", pop: "popos", almalinux: "alma",
    "opensuse-leap": "opensuse", "opensuse-tumbleweed": "opensuse",
  };
  for (const id of [value("ID"), ...value("ID_LIKE").split(/\s+/)]) {
    const os = alias[id] ?? id;
    if (os !== "linux" && os in OS) return os;
  }
  return "linux";
}
