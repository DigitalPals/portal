import type { JSX } from "solid-js";

// OS marks and brand colours, as on the desktop (DetectedOs in src/config/hosts.rs).
const icons = import.meta.glob<string>("../../../assets/icons/os/*.svg", { eager: true, query: "?url", import: "default" });
const url = (file: string) => icons[`../../../assets/icons/os/${file}.svg`]!;

export const OS: Record<string, [label: string, color: string, file?: string]> = {
  freebsd: ["FreeBSD", "#ab2228"], openbsd: ["OpenBSD", "#c9a21a"], netbsd: ["NetBSD", "#d97300"],
  macos: ["macOS", "#7d7d84", "apple"], windows: ["Windows", "#0078d4"], ubuntu: ["Ubuntu", "#e95420"],
  debian: ["Debian", "#a80030"], fedora: ["Fedora", "#3c8ccb"], arch: ["Arch Linux", "#1793d1"],
  centos: ["CentOS", "#932e7d"], redhat: ["Red Hat", "#e00000"], opensuse: ["openSUSE", "#5e9c1c"],
  nixos: ["NixOS", "#5277c3"], manjaro: ["Manjaro", "#2ba24d"], mint: ["Linux Mint", "#6aa92f"],
  popos: ["Pop!_OS", "#3aa3b0"], gentoo: ["Gentoo", "#7a7aa8"], alpine: ["Alpine", "#0d597f"],
  kali: ["Kali Linux", "#557c94"], rocky: ["Rocky Linux", "#0f9d6e"], alma: ["AlmaLinux", "#0f4328"],
  linux: ["Linux", "#d9531c"],
};

export const osLabel = (os: string | undefined): string | undefined => (os ? (OS[os]?.[0] ?? os) : undefined);

/** The rounded brand tile of a host. */
export function OsTile(props: { os?: string; size?: number }): JSX.Element {
  const entry = () => (props.os ? OS[props.os] : undefined);
  return (
    <span class="os-tile" aria-hidden="true"
      style={{ "--os": entry()?.[1] ?? "#5d6478", "--os-size": `${props.size ?? 36}px`, "--os-icon": `url("${url(entry() ? (entry()![2] ?? props.os!) : "unknown")}")` }} />
  );
}

export { detectOs } from "./detectOs";
