import type { MemoryCloudAuth } from "./devices";
import { CloudAuthError, nonce, type PasswordLogin, type StoredSession } from "./ports";

const name = "__Host-folio-cloud";
const attributes = "; Path=/; Secure; HttpOnly; SameSite=Strict";
type Headers = { origin?: string; cookie?: string; csrf?: string };
type Entry = { csrf: string; expiresAtMs: number; session?: StoredSession };

function cookieValue(cookie = "") {
  const values = cookie.split(";").map(pair => pair.trim()).filter(pair => pair.split("=", 1)[0] === name);
  if (!values.length) return null;
  const value = values[0].slice(name.length + 1);
  if (values.length !== 1 || !/^[a-zA-Z0-9_-]{43}$/.test(value)) throw new CloudAuthError("forbidden");
  return value;
}

/** Same-origin POST boundary. Deliver setCookie as an HTTP header and csrf only in a no-store response. */
export class WebSessions {
  readonly #auth: MemoryCloudAuth;
  readonly #origin: string;
  readonly #entries = new Map<string, Entry>();

  constructor(auth: MemoryCloudAuth, origin: string) {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin) throw new CloudAuthError("invalid_request");
    this.#auth = auth;
    this.#origin = origin;
  }

  #key({ origin, cookie }: Headers) {
    if (origin !== this.#origin) throw new CloudAuthError("forbidden");
    return cookieValue(cookie);
  }

  #issue(session?: StoredSession) {
    const key = nonce(), csrf = nonce();
    const expiresAtMs = session?.expiresAtMs ?? Date.now() + 300_000;
    this.#entries.set(key, { csrf, expiresAtMs, session });
    return { setCookie: name + "=" + key + attributes, csrf };
  }

  #drop(key: string, entry: Entry) {
    this.#entries.delete(key);
    if (entry.session) this.#auth.retire(entry.session);
  }

  // Bootstrap login CSRF or resume with a new in-memory copy of the current cookie's CSRF token.
  begin(headers: Headers) {
    const key = this.#key(headers);
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAtMs <= Date.now()) this.#drop(id, entry);
    }
    const current = key && this.#entries.get(key);
    if (current) return { setCookie: name + "=" + key + attributes, csrf: current.csrf };
    return this.#issue();
  }

  #check(headers: Headers) {
    const key = this.#key(headers);
    const entry = key && this.#entries.get(key);
    if (!key || !entry || entry.csrf !== headers.csrf) throw new CloudAuthError("forbidden");
    if (entry.expiresAtMs <= Date.now()) {
      this.#drop(key, entry);
      throw new CloudAuthError("reauthenticate");
    }
    return { key, entry };
  }

  async signIn(headers: Headers, workspaceId: string, { email, password }: PasswordLogin) {
    const { key, entry } = this.#check(headers);
    const next = await this.#auth.register(workspaceId, { email, password });
    if (this.#entries.get(key) !== entry || entry.expiresAtMs <= Date.now()) {
      this.#auth.retire(next);
      throw new CloudAuthError("reauthenticate");
    }
    this.#drop(key, entry);
    return this.#issue(next);
  }

  session(headers: Headers) {
    const { entry } = this.#check(headers);
    if (!entry.session) throw new CloudAuthError("reauthenticate");
    return this.#auth.session(entry.session);
  }

  signOut(headers: Headers) {
    const { key, entry } = this.#check(headers);
    this.#drop(key, entry);
    return { setCookie: name + "=" + attributes + "; Max-Age=0" };
  }
}
