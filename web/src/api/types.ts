// Wire types. Schemas: server/contracts/v2. Synced payloads can carry
// fields that this version does not know, from a newer one in another browser: always
// edit them in place and never rebuild them, or data gets lost.

export interface ServerInfo {
  api_version: number;
  version: string;
  public_url: string;
  capabilities: Record<string, boolean>;
}

export type AuthMethod =
  /** The default key, when there is one. */
  | { type: "agent" }
  /** `vault_password_id`: the password in the vault that signs in. Without it the owner types it. */
  | { type: "password"; vault_password_id?: string }
  | { type: "public_key"; vault_key_id: string };

export interface Host {
  id: string;
  name: string;
  hostname: string;
  port: number;
  username: string;
  auth: AuthMethod;
  group_id?: string;
  notes?: string;
  tags: string[];
  created_at: string;
  updated_at: string;
}

/** What the server learned about an address by connecting to it. */
export interface HostFact {
  target_user: string;
  target_host: string;
  target_port: number;
  uname?: string;
  /** What the machine calls itself. */
  node?: string;
  /** The lines of /etc/os-release that name the system. */
  os_release?: string;
  connected_at?: string;
}

export interface HostGroup {
  id: string;
  name: string;
  parent_id?: string;
  created_at: string;
}

export interface Snippet {
  id: string;
  name: string;
  command: string;
  description?: string;
  tags: string[];
  host_ids: string[];
  created_at: string;
  updated_at: string;
}

export interface VaultEncryption {
  kdf: { algorithm: string; memory_kib: number; iterations: number; parallelism: number };
  salt_base64: string;
  cipher: string;
  nonce_base64: string;
  ciphertext_base64: string;
}

export interface VaultKey {
  id: string;
  name: string;
  public_key?: string;
  fingerprint?: string;
  algorithm?: string;
  created_at: string;
  updated_at: string;
  encryption: VaultEncryption;
}

/** A password for hosts or for sudo. Only its name and dates are readable. */
export interface VaultPassword {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  encryption: VaultEncryption;
}

export interface Payloads {
  hosts: { hosts: Host[]; groups: HostGroup[] };
  snippets: { snippets: Snippet[] };
  /** `passwords` is missing in a vault that never had one. */
  vault: { keys: VaultKey[]; passwords?: VaultPassword[] };
}
export type ServiceName = keyof Payloads;

export interface ServiceState<K extends ServiceName = ServiceName> {
  revision: string;
  payload: Payloads[K];
  tombstones: unknown;
}

export interface SyncResponse {
  api_version: number;
  services: { [K in ServiceName]: ServiceState<K> };
}

/** What the program in a running session said about itself. Every field can be missing. */
export interface Activity {
  /** blocked: it waits for the owner. done and error stay until the owner has looked. */
  state?: "idle" | "working" | "blocked" | "done" | "error";
  /** What a blocked program waits for. */
  kind?: "permission" | "question" | "auth";
  /** Short name of the program, such as "claude-code". */
  app?: string;
  /** What the program works on, in its own words. */
  title?: string;
  message?: string;
  /** 0 to 100. */
  progress?: number;
  /** When this state began. */
  since?: string;
  /** Something happened that the owner has not looked at yet. */
  needs_you?: boolean;
  /** The window title that the program set. */
  window_title?: string;
}

export interface Session {
  session_id: string;
  session_name: string;
  display_name?: string;
  target_host: string;
  target_port: number;
  target_user: string;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
  active: boolean;
  last_output_at?: string | null;
  activity?: Activity;
}

/** Something in a folder on a host. */
export interface FileItem {
  name: string;
  /** other: a device or a socket, or a name that is no text, so nobody can ask for it. */
  kind: "folder" | "file" | "link" | "other";
  /** Of a file, and of the file that a link leads to. */
  size?: number;
  /** Missing for a link that leads nowhere. */
  modified?: string;
  /** A link that leads to a folder. */
  folder?: boolean;
}

/** What is at a path on a host. The root has no parent. */
export interface Place { path: string; parent?: string; home: string }
export interface FolderPlace extends Place { entries: FileItem[]; /** There is more than the server lists. */ truncated: boolean }
export interface FilePlace extends Place { file: FileItem }

/** Text frames on the terminal WebSocket, server to browser. */
export type TerminalServerMessage =
  | { type: "started"; session_id: string }
  | { type: "closed" }
  | { type: "pong" }
  | { type: "error"; message: string }
  | { type: "host_key_verification"; host: string; port: number; fingerprint: string; key_type: string; old_fingerprint?: string }
  | { type: "upload_file_result"; request_id: string; path?: string; error?: string }
  | { type: "install_key_result"; request_id: string; error?: string };
