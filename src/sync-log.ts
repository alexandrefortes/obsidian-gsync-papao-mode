import type { Vault } from "obsidian";

export const LOG_FOLDER = "gsync-log";

export function isLogPath(path: string): boolean {
  return path.split("/", 1)[0].toLowerCase() === LOG_FOLDER;
}

// Keep untrusted file names and error messages in plain text, even in Markdown.
export function formatSyncError(message: string, secrets: string[]): string {
  let text = message || "Unknown sync error.";
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join("[redacted]");
  }
  return text
    .replace(/(?:https?|obsidian):\/\/\S+/gi, "[URL]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(access_token|refresh_token|client_secret|code_verifier|code|state)["']?\s*[:=]\s*["']?[^\s&"',}]+/gi, "$1=[redacted]")
    .replace(/[\r\n\u2028\u2029]+/g, " ");
}

export async function writeSyncLog(vault: Vault, errors: string[]): Promise<string> {
  const timestamp = new Date().toISOString();
  const path = `${LOG_FOLDER}/sync-${timestamp.replace(/[:.]/g, "-")}.md`;
  const lines = errors.map((message, i) => `    ${i + 1}. ${message}`);
  if (!vault.getAbstractFileByPath(LOG_FOLDER)) await vault.createFolder(LOG_FOLDER);
  await vault.create(path, [`# GSync errors (${errors.length})`, "", timestamp, "", ...lines, ""].join("\n"));
  return path;
}
