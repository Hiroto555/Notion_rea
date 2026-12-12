import {
  challenge, CloudAuthError, nonce, type CodeExchange, type PasswordLogin, type SupabaseAuthPort, type Tokens,
} from "./ports";

type Account = PasswordLogin & { id: string };
type Grant = { userId: string; codeChallenge: string; redirectUri: string; expiresAtMs: number };

/** Synthetic accounts only. The code issuer stands in for the provider's consent step. */
export class MemorySupabaseAuth implements SupabaseAuthPort {
  readonly #accounts: Account[];
  readonly #codes = new Map<string, Grant>();
  readonly #sessions = new Map<string, { id: string; expiresAtMs: number }>();

  constructor(accounts: Account[]) {
    this.#accounts = structuredClone(accounts);
  }

  #issue(id: string): Tokens {
    const accessToken = nonce(), expiresAtMs = Date.now() + 3_600_000;
    this.#sessions.set(accessToken, { id, expiresAtMs });
    return { accessToken, refreshToken: nonce(), expiresAtMs };
  }

  async signInWithPassword({ email, password }: PasswordLogin) {
    const account = this.#accounts.find(a => a.email === email && a.password === password);
    if (!account) throw new CloudAuthError("reauthenticate");
    return this.#issue(account.id);
  }

  issueCode(userId: string, { codeChallenge, redirectUri }: Pick<Grant, "codeChallenge" | "redirectUri">) {
    if (!this.#accounts.some(a => a.id === userId)) throw new CloudAuthError("forbidden");
    const code = nonce();
    this.#codes.set(code, { userId, codeChallenge, redirectUri, expiresAtMs: Date.now() + 300_000 });
    return code;
  }

  async exchangeCodeForSession({ code, verifier, redirectUri }: CodeExchange) {
    const grant = this.#codes.get(code);
    this.#codes.delete(code);
    if (!grant || grant.redirectUri !== redirectUri || grant.codeChallenge !== await challenge(verifier) ||
        grant.expiresAtMs <= Date.now()) throw new CloudAuthError("invalid_callback");
    return this.#issue(grant.userId);
  }

  async getUser(accessToken: string) {
    const session = this.#sessions.get(accessToken);
    return session && session.expiresAtMs > Date.now() ? { id: session.id } : null;
  }
}
