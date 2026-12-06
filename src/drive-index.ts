import type { DataAdapter } from "obsidian";
import type { DriveItem } from "./drive";

export interface FolderIndex {
  token: string;
  children: Map<string, DriveItem[]>;
}

// The index is a disposable snapshot, never a source of credentials or permission.
// Keep it separate from data.json, which is rewritten every few transfers.
export class DriveIndex {
  private key: Promise<CryptoKey>;

  constructor(private adapter: DataAdapter, private dir: string, private binding: string, grant: string) {
    this.key = crypto.subtle.importKey("raw", new TextEncoder().encode("gsync-index-v1:" + grant),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }

  private async signature(root: string, mode: string, payload: string): Promise<string> {
    const data = new TextEncoder().encode(JSON.stringify([this.binding, root, mode]) + "\n" + payload);
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", await this.key, data));
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  }

  private path(root: string): string {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(root)) throw new Error("Invalid index root.");
    return `${this.dir}/drive-index-${root}.cache`;
  }

  async load(root: string, mode: string): Promise<FolderIndex | null> {
    try {
      const path = this.path(root);
      if (!await this.adapter.exists(path)) return null;
      const data = await this.adapter.read(path);
      const payload = data.slice(65);
      if (data[64] !== "\n" || data.slice(0, 64) !== await this.signature(root, mode, payload)) return null;
      const parsed = JSON.parse(payload) as { token: string; children: [string, DriveItem[]][] };
      const children = new Map(parsed.children);
      if (!parsed.token || !children.has(root)) return null;
      return { token: parsed.token, children };
    } catch {
      return null;
    }
  }

  async save(root: string, mode: string, index: FolderIndex): Promise<void> {
    const payload = JSON.stringify({ token: index.token, children: [...index.children] });
    const signature = await this.signature(root, mode, payload);
    await this.adapter.write(this.path(root), signature + "\n" + payload);
  }
}
