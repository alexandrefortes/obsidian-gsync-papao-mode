import { SCOPE, type PendingAuth } from "./auth";

type SecretStore = {
  getSecret(id: string): string | null;
  setSecret(id: string, value: string): void;
};

interface Grant {
  clientId: string;
  accountId: string;
  scope: string;
  refreshToken: string;
}

const CLIENT_SECRET = "gsync-papao-client-secret";
const GRANT = "gsync-papao-drive-grant";
const PENDING = "gsync-papao-pending-auth";

export class Credentials {
  constructor(private storage: SecretStore) {}

  get clientSecret(): string {
    return this.storage.getSecret(CLIENT_SECRET) ?? "";
  }

  set clientSecret(value: string) {
    this.write(CLIENT_SECRET, value);
  }

  grant(clientId: string): Grant | null {
    const data = this.read<Grant>(GRANT);
    return data?.clientId === clientId && data.scope === SCOPE &&
      typeof data.accountId === "string" && data.accountId &&
      typeof data.refreshToken === "string" && data.refreshToken ? data : null;
  }

  setGrant(clientId: string, accountId: string, refreshToken: string) {
    this.write(GRANT, JSON.stringify({ clientId, accountId, refreshToken, scope: SCOPE } satisfies Grant));
  }

  get pending(): PendingAuth | null {
    const p = this.read<PendingAuth>(PENDING);
    if (!p || typeof p.clientId !== "string" || typeof p.verifier !== "string" ||
      typeof p.state !== "string" || typeof p.redirectUri !== "string" || !Number.isFinite(p.createdAt)) return null;
    return p;
  }

  set pending(value: PendingAuth | null) {
    this.write(PENDING, value ? JSON.stringify(value) : "");
  }

  clearSession() {
    this.write(GRANT, "");
    this.pending = null;
  }

  private read<T>(id: string): T | null {
    try { return JSON.parse(this.storage.getSecret(id) || "null") as T | null; }
    catch { return null; }
  }

  private write(id: string, value: string) {
    this.storage.setSecret(id, value);
    if ((this.storage.getSecret(id) ?? "") !== value) throw new Error("Obsidian could not save the local credential.");
  }
}
