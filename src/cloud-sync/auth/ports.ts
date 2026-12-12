export type PasswordLogin = { email: string; password: string };
export type Tokens = { accessToken: string; refreshToken: string; expiresAtMs: number };
export type CodeExchange = { code: string; verifier: string; redirectUri: string };

/** The adapter verifies the access token with Supabase Auth; never trust a client-supplied user ID. */
export interface SupabaseAuthPort {
  signInWithPassword(login: PasswordLogin): Promise<Tokens>;
  exchangeCodeForSession(exchange: CodeExchange): Promise<Tokens>;
  getUser(accessToken: string): Promise<{ id: string } | null>;
}

export type StoredSession = Tokens & { deviceId: string };

/** Main process only. Replace atomically in OS-protected storage or fail without a plaintext fallback. */
export interface MacTokenStore {
  read(): Promise<StoredSession | null>;
  replace(session: StoredSession | null): Promise<void>;
}

export class MemoryTokenStore implements MacTokenStore {
  #session: StoredSession | null = null;

  async read() { return structuredClone(this.#session); }
  async replace(session: StoredSession | null) { this.#session = structuredClone(session); }
}

export type AuthFailure = "reauthenticate" | "device_revoked" | "forbidden" | "invalid_callback" |
  "invalid_request" | "storage_unavailable" | "busy" | "queue_quarantined";

export class CloudAuthError extends Error {
  constructor(readonly code: AuthFailure) { super(code); }
}

export function nonce() {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function base64Url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function challenge(verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}
