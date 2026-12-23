import type { Host } from "../../api/types";

export const names = (hosts: Host[], most = 6): string => hosts.slice(0, most).map((host) => host.name).join(", ") + (hosts.length > most ? ` and ${hosts.length - most} more` : "");
