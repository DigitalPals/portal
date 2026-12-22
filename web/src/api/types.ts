// Wire types. Schemas: hub/contracts/portal-hub/v2. Synced payloads mirror the
// desktop's Rust types (src/config/hosts.rs, snippets.rs, src/hub/vault.rs).
// Payload objects can carry fields this client does not know: always edit them in
// place and never rebuild them, or another device loses data.

export interface HubInfo {
  api_version: number;
  version: string;
  public_url: string;
  capabilities: Record<string, boolean>;
}

export type AuthMethod =
  | { type: "agent" }
  | { type: "password" }
  | { type: "keyboard_interactive" }
  | { type: "public_key"; key_path?: string | null; vault_key_id?: string };

export interface Host {
  id: string;
  name: string;
  hostname: string;
  port: number;
  username: string;
  protocol: "ssh" | "vnc";
  auth: AuthMethod;
  agent_forwarding: boolean;
  port_forwards: unknown[];
  jump_host_id?: string;
  group_id?: string;
  notes?: string;
  tags: string[];
  created_at: string;
  updated_at: string;
  detected_os?: string;
  last_connected?: string;
}

export interface HostGroup {
  id: string;
  name: string;
  parent_id?: string;
  collapsed: boolean;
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

/** The parts of the desktop's settings the web client reads. It never writes them. */
export interface SyncedSettings {
  theme?: string;
  terminal_font_size?: number;
  terminal_scroll_speed?: number;
  portal_hub?: { default_vault_key_id?: string };
}

export interface Payloads {
  hosts: { hosts: Host[]; groups: HostGroup[] };
  snippets: { snippets: Snippet[] };
  vault: { keys: VaultKey[]; secrets?: unknown[] };
  settings: SyncedSettings;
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

export interface HubSession {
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

export interface VaultEnrollment {
  id: string;
  device_name: string;
  public_key_algorithm: string;
  public_key_der_base64: string;
  status: "pending" | "approved" | "revoked";
  encrypted_secret_base64: string | null;
  created_at: string;
  updated_at: string;
  approved_at: string | null;
  revoked_at: string | null;
}

/** Text frames on the terminal WebSocket, Hub to browser. */
export type TerminalServerMessage =
  | { type: "started"; session_id: string }
  | { type: "closed" }
  | { type: "pong" }
  | { type: "error"; message: string }
  | { type: "os_detected"; uname: string; os_release?: string }
  | { type: "host_key_verification"; host: string; port: number; fingerprint: string; key_type: string; old_fingerprint?: string }
  | { type: "upload_file_result"; request_id: string; path?: string; error?: string };
