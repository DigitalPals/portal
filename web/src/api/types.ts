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
  | { type: "password" }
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

export interface Payloads {
  hosts: { hosts: Host[]; groups: HostGroup[] };
  snippets: { snippets: Snippet[] };
  vault: { keys: VaultKey[] };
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
}

/** Text frames on the terminal WebSocket, server to browser. */
export type TerminalServerMessage =
  | { type: "started"; session_id: string }
  | { type: "closed" }
  | { type: "pong" }
  | { type: "error"; message: string }
  | { type: "os_detected"; uname: string; os_release?: string }
  | { type: "host_key_verification"; host: string; port: number; fingerprint: string; key_type: string; old_fingerprint?: string }
  | { type: "upload_file_result"; request_id: string; path?: string; error?: string };
