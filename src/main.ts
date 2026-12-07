import { excludeFilter } from "./excludes";
import { Notice, type ObsidianProtocolData, Platform, Plugin } from "obsidian";
import { exchangeCode, isPendingValid, prepareSignIn, type PreparedSignIn, PROTOCOL_ACTION, refreshAccessToken, SCOPE, validRedirect } from "./auth";
import { Credentials } from "./credentials";
import { DriveClient, pathKey, safePathSegment, validDriveId } from "./drive";
import { DEFAULT_SETTINGS, type FolderPair, type GSyncSettings, GSyncSettingTab, safeSettings } from "./settings";
import { runSync, type SyncResult, type SyncState, underPrefix } from "./sync";
import { runConfigSync } from "./config-sync";
import { SyncProgress } from "./progress";
import { DriveIndex } from "./drive-index";
import { formatSyncError, isLogPath, writeSyncLog } from "./sync-log";

const DATA_VERSION = 1;
const PAIRS_FOLDER = ".gsync-papao-pairs";

interface PluginData {
  version: number;
  settings: GSyncSettings;
  historyKey: string;
  state: SyncState;
  pairStates: Record<string, SyncState>;
  localEvictions?: Record<string, SyncState>;
  configState: SyncState;
  syncInProgress: boolean;
  indexEpoch?: string;
}

function historyKey(settings: GSyncSettings): string {
  const folder = settings.folder;
  return folder ? JSON.stringify([folder.id, folder.clientId, folder.accountId, SCOPE]) : "";
}

export default class GSyncPlugin extends Plugin {
  settings = safeSettings(DEFAULT_SETTINGS);
  #state: SyncState = {};
  #pairStates: Record<string, SyncState> = {};
  #configState: SyncState = {};
  #localEvictions: Record<string, SyncState> = {};
  #credentials!: Credentials;
  #accessToken = "";
  #expiresAt = 0;
  #busy = false;
  #unloaded = false;
  #syncInProgress = false;
  #interruptedLastTime = false;
  #prepared: PreparedSignIn | null = null;
  #autoSyncId: number | null = null;
  #startupId: number | null = null;
  #statusEl!: HTMLElement;
  #activeProgress: SyncProgress | null = null;
  #progressNotice: Notice | null = null;
  #progressLastPaint = 0;
  #settingTab!: GSyncSettingTab;
  #saving: Promise<void> = Promise.resolve();
  #indexEpoch: string = crypto.randomUUID();
  #refreshing: Promise<string> | null = null;

  async onload() {
    this.#credentials = new Credentials(this.app.secretStorage);
    const data = (await this.loadData()) as Partial<PluginData> | null;
    this.settings = safeSettings(data?.version === DATA_VERSION ? data.settings : undefined);
    if (this.settings.folder && data?.historyKey === historyKey(this.settings)) {
      if (typeof data.indexEpoch === "string") this.#indexEpoch = data.indexEpoch;
      this.#state = data.state ?? {};
      this.#pairStates = data.pairStates ?? {};
      this.#localEvictions = data.localEvictions ?? {};
      this.#configState = data.configState ?? {};
      this.#interruptedLastTime = data.syncInProgress === true;
    }
    // Re-save through the allowlist to discard legacy or extra stored fields.
    if (data) await this.saveAll();

    this.#settingTab = new GSyncSettingTab(this.app, this);
    this.addSettingTab(this.#settingTab);
    this.#statusEl = this.addStatusBarItem();
    this.#setStatus("GSync Papão: idle");
    this.addRibbonIcon("refresh-cw", "Sync with Google Drive", () => void this.sync(false));
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.sync(false) });
    this.addCommand({ id: "show-sync-progress", name: "Show sync progress", callback: () => this.#showSyncProgress() });
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => { void this.#finishSignIn(params); });

    this.app.workspace.onLayoutReady(() => {
      if (this.#interruptedLastTime) {
        new Notice("GSync Papão: the last sync was interrupted. Tap Sync now to resume.", 15000);
      } else if (this.settings.syncOnStartup && this.isSignedIn() && this.settings.folder) {
        this.#startupId = window.setTimeout(() => {
          this.#startupId = null;
          if (this.settings.syncOnStartup) void this.sync(true);
        }, 5000);
      }
    });
    this.scheduleAutoSync();
  }

  onunload() {
    this.#unloaded = true;
    if (this.#autoSyncId !== null) window.clearInterval(this.#autoSyncId);
    if (this.#startupId !== null) window.clearTimeout(this.#startupId);
    this.#progressNotice?.hide();
    this.#forgetAccess();
  }

  saveAll(): Promise<void> {
    const save = this.#saving.catch(() => undefined).then(() =>
      this.saveData({
        version: DATA_VERSION,
        settings: safeSettings(this.settings),
        historyKey: historyKey(this.settings),
        indexEpoch: this.#indexEpoch,
        state: this.#state,
        pairStates: this.#pairStates,
        localEvictions: this.#localEvictions,
        configState: this.#configState,
        syncInProgress: this.#interruptedLastTime || this.#syncInProgress,
      } satisfies PluginData));
    this.#saving = save;
    return save;
  }

  get clientSecret(): string {
    return this.#credentials.clientSecret;
  }

  isSignedIn(): boolean {
    return !!(this.clientSecret && this.#credentials.grant(this.settings.clientId));
  }

  #requireIdle() {
    if (this.#busy) throw new Error("Wait for the active Google Drive operation to finish.");
  }

  #forgetAccess() {
    this.#accessToken = "";
    this.#expiresAt = 0;
  }

  signOut() {
    this.#requireIdle();
    this.#forgetAccess();
    this.#prepared = null;
    this.#credentials.clearSession();
  }

  setClientSecret(value: string) {
    if (value === this.clientSecret) return;
    this.signOut();
    this.#credentials.clientSecret = value;
    void this.prepareSignInLink();
  }

  async setOAuthSetting(key: "clientId" | "redirectUri", value: string) {
    if (this.settings[key] === value) return;
    this.signOut();
    this.settings[key] = value;
    await this.saveAll();
    void this.prepareSignInLink();
  }

  async prepareSignInLink(): Promise<void> {
    const { clientId, redirectUri } = this.settings;
    if (!clientId || !validRedirect(redirectUri)) return;
    const existing = this.#prepared?.pending;
    if (isPendingValid(existing) && existing.clientId === clientId && existing.redirectUri === redirectUri) return;
    try {
      const prepared = await prepareSignIn(clientId, redirectUri);
      if (this.settings.clientId === clientId && this.settings.redirectUri === redirectUri) this.#prepared = prepared;
    } catch {
      this.#prepared = null;
    }
  }

  /** Open the browser synchronously inside the user's tap on mobile. */
  startSignIn(): void {
    this.#requireIdle();
    const { clientId, redirectUri } = this.settings;
    if (!clientId || !this.clientSecret || !validRedirect(redirectUri)) {
      throw new Error("Enter the Google OAuth client ID, client secret and HTTPS callback URL first.");
    }
    const prepared = this.#prepared;
    if (!prepared || !isPendingValid(prepared.pending) || prepared.pending.clientId !== clientId ||
      prepared.pending.redirectUri !== redirectUri) {
      void this.prepareSignInLink();
      new Notice("Preparing sign-in. Tap Sign in with Google again in a moment.");
      return;
    }

    this.#credentials.pending = prepared.pending;
    this.#prepared = null;
    const browser = window.open(prepared.url);
    if (browser === null) {
      void navigator.clipboard.writeText(prepared.url).then(
        () => new Notice("Open the copied Google consent URL in your browser.", 12000),
        () => new Notice("Could not open the browser. Try signing in again.", 12000),
      );
    } else {
      new Notice("Finish in your browser. Keep this vault active when returning to Obsidian.", 10000);
    }
    void this.prepareSignInLink();
  }

  async #finishSignIn(params: ObsidianProtocolData) {
    const pending = this.#credentials.pending;
    if (!isPendingValid(pending) || pending.state !== params.state ||
      pending.clientId !== this.settings.clientId || pending.redirectUri !== this.settings.redirectUri) return;
    if (this.#busy) {
      new Notice("Wait for the active sync to finish, then start a new sign-in.");
      return;
    }

    this.#busy = true;
    try {
      this.#credentials.pending = null;
      if (params.error || !params.code) throw new Error("Google sign-in was cancelled or no code was received.");
      const tokens = await exchangeCode(pending.clientId, this.clientSecret, params.code, pending);
      if (this.#unloaded) return;
      const accountId = await new DriveClient(async () => tokens.accessToken).accountId();
      if (this.#unloaded) return;
      const folder = this.settings.folder;
      if (folder && (folder.accountId !== accountId || folder.clientId !== pending.clientId)) {
        throw new Error("This vault is linked to another Google account or client. Disconnect the folder before switching.");
      }
      this.#credentials.setGrant(pending.clientId, accountId, tokens.refreshToken);
      this.#accessToken = tokens.accessToken;
      this.#expiresAt = tokens.expiresAt;
      new Notice("GSync Papão: signed in to Google Drive.");
    } catch (error) {
      new Notice("GSync Papão: " + (error as Error).message, 15000);
    } finally {
      this.#busy = false;
      this.#settingTab.refresh();
    }
  }

  async #getAccessToken(): Promise<string> {
    if (this.#unloaded) throw new Error("The plugin was unloaded.");
    if (this.#accessToken && Date.now() < this.#expiresAt) return this.#accessToken;
    this.#refreshing ??= this.#refreshAccess().finally(() => { this.#refreshing = null; });
    return this.#refreshing;
  }

  async #refreshAccess(): Promise<string> {
    const { clientId } = this.settings;
    const grant = this.#credentials.grant(clientId);
    const clientSecret = this.clientSecret;
    if (!grant || !clientSecret) throw new Error("Sign in to Google Drive first.");
    const fresh = await refreshAccessToken(clientId, clientSecret, grant.refreshToken);
    if (this.#unloaded) throw new Error("The plugin was unloaded.");
    this.#accessToken = fresh.accessToken;
    this.#expiresAt = fresh.expiresAt;
    return fresh.accessToken;
  }

  async connectFolder(value: string, create: boolean) {
    this.#requireIdle();
    if (this.settings.folder) throw new Error("Disconnect the current folder before choosing another.");
    const { clientId } = this.settings;
    const grant = this.#credentials.grant(clientId);
    if (!grant) throw new Error("Sign in to Google Drive first.");
    this.#busy = true;
    try {
      const drive = new DriveClient(() => this.#getAccessToken());
      if (await drive.accountId() !== grant.accountId) throw new Error("The Google account changed. Sign in again.");
      const id = create ? await drive.createVaultFolder(value) : value;
      await drive.openVaultFolder(id);
      this.settings.folder = { id, clientId, accountId: grant.accountId };
      this.#clearHistory();
      await this.saveAll();
      new Notice("GSync Papão: Drive folder connected.");
    } finally {
      this.#busy = false;
    }
  }

  async disconnectFolder() {
    this.#requireIdle();
    this.settings.folder = null;
    this.#clearHistory();
    await this.saveAll();
  }

  #clearHistory() {
    this.#indexEpoch = crypto.randomUUID();
    this.#state = {};
    this.#pairStates = {};
    this.#localEvictions = {};
    this.#configState = {};
    this.#interruptedLastTime = false;
  }

  async resetHistory() {
    this.#requireIdle();
    this.#clearHistory();
    await this.saveAll();
    new Notice("GSync Papão: sync history reset.");
  }

  #clearPairHistory(id: string, ...localPaths: string[]) {
    delete this.#pairStates[id];
    delete this.#localEvictions[id];
    const prefixes = localPaths.filter(Boolean).map(pathKey);
    for (const records of [this.#state, this.#localEvictions.main ?? {}]) {
      for (const path of Object.keys(records)) {
        if (prefixes.some((prefix) => underPrefix(pathKey(path), prefix))) delete records[path];
      }
    }
  }

  async editPair(pair: FolderPair, changes: Partial<Pick<FolderPair, "local" | "remote" | "remoteById">>) {
    this.#requireIdle();
    const next = { ...pair, ...changes };
    if (Boolean(next.remoteById) !== Boolean(pair.remoteById)) next.remote = "";
    if (pair.local === next.local && pair.remote === next.remote && pair.remoteById === next.remoteById) return;
    this.#clearPairHistory(pair.id, pair.local, next.local);
    Object.assign(pair, next);
    await this.saveAll();
  }

  async addPair() {
    this.#requireIdle();
    this.settings.pairs.push({ id: crypto.randomUUID(), local: "", remote: "", remoteById: true });
    await this.saveAll();
  }

  async removePair(pair: FolderPair) {
    this.#requireIdle();
    this.#clearPairHistory(pair.id, pair.local);
    this.settings.pairs = this.settings.pairs.filter((entry) => entry !== pair);
    await this.saveAll();
  }

  scheduleAutoSync() {
    if (this.#autoSyncId !== null) window.clearInterval(this.#autoSyncId);
    this.#autoSyncId = null;
    const minutes = this.settings.autoSyncMinutes;
    if (minutes > 0) this.#autoSyncId = window.setInterval(() => void this.sync(true), Math.min(2147483647, minutes * 60000));
  }

  #setStatus(text: string) {
    this.#statusEl.setText(text);
  }

  #showSyncProgress() {
    if (!this.#activeProgress) { new Notice("No sync in progress."); return; }
    this.#progressNotice?.hide();
    this.#progressNotice = new Notice(this.#activeProgress.text(), 0);
  }

  #renderProgress(force = false, showNotice = false) {
    if (!this.#activeProgress) return;
    const now = performance.now();
    if (!force && now - this.#progressLastPaint < 250) return;
    this.#progressLastPaint = now;
    const message = this.#activeProgress.text();
    this.#setStatus(message.replace(/\n/g, " · "));
    if (this.#progressNotice) this.#progressNotice.setMessage(message);
    else if (showNotice && Platform.isMobile) this.#showSyncProgress();
  }

  async #openExternalPairs(drive: DriveClient, rootId: string, pairs: FolderPair[], errors: string[], newClient: () => DriveClient) {
    const clients = new Map<string, DriveClient>();
    const externalPairs = pairs.filter((pair) => pair.remoteById);
    if (!externalPairs.length) return clients;

    let mainAncestry: Set<string>;
    try {
      mainAncestry = await drive.rootAncestry();
    } catch (error) {
      errors.push("Could not verify the linked folder for extra pairs. " + (error as Error).message);
      return clients;
    }

    const candidates: { pair: FolderPair; client: DriveClient; ancestry: Set<string> }[] = [];
    for (const pair of externalPairs) {
      try {
        const client = newClient();
        await client.openVaultFolder(pair.remote);
        const ancestry = await client.rootAncestry();
        if (ancestry.has(rootId) || mainAncestry.has(pair.remote)) {
          throw new Error("The Drive destination overlaps the main vault folder.");
        }
        candidates.push({ pair, client, ancestry });
      } catch (error) {
        errors.push(pair.local + ": " + (error as Error).message);
      }
    }
    for (const candidate of candidates) {
      const overlap = candidates.some((other) => other !== candidate &&
        (candidate.ancestry.has(other.pair.remote) || other.ancestry.has(candidate.pair.remote)));
      if (overlap) errors.push(candidate.pair.local + ": The Drive destination overlaps another extra pair.");
      else clients.set(candidate.pair.id, candidate.client);
    }
    return clients;
  }

  async #syncFolders(drive: DriveClient, rootId: string, s: GSyncSettings, quiet: boolean, errors: string[], newClient: () => DriveClient): Promise<SyncResult & { needsRestart: boolean }> {
    const total: SyncResult & { needsRestart: boolean } = {
      uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0,
      conflicts: [], errors, warnings: [], skipped: [], readOnlyKept: [], needsRestart: false,
    };
    const add = (result: SyncResult) => {
      for (const key of ["uploaded", "downloaded", "deletedLocal", "deletedRemote"] as const) total[key] += result[key];
      for (const key of ["conflicts", "errors", "warnings", "skipped", "readOnlyKept"] as const) total[key].push(...result[key]);
    };
    const hooks = {
      checkpoint: () => this.saveAll(),
      mayEvict: (path: string) => !this.#unloaded &&
        historyKey(s) === historyKey(this.settings) &&
        JSON.stringify(s.pairs) === JSON.stringify(this.settings.pairs) &&
        excludeFilter(this.settings.excludes, this.app.vault.configDir).path(path),
      progress: (done: number, count: number, transferred: number) => {
        this.#activeProgress?.files(done, count);
        this.#renderProgress(done === count, transferred > 0 || !quiet);
      },
      transfer: (progress: Parameters<NonNullable<Parameters<typeof runSync>[4]["transfer"]>>[0]) => {
        const changed = this.#activeProgress?.transfer(progress);
        this.#renderProgress(changed, true);
      },
    };

    const configuredPairs = s.pairs.filter((p) => p.local || p.remote);
    const safeLocal = (path: string) => !!path && !isLogPath(path) && path.split("/").every(safePathSegment);
    const exclusivePrefixes = configuredPairs.map((p) => p.local).filter(safeLocal);
    const overlaps = (path: string, other: string) =>
      !!path && !!other && (underPrefix(pathKey(path), pathKey(other)) || underPrefix(pathKey(other), pathKey(path)));
    const exclude = excludeFilter(s.excludes, this.app.vault.configDir);
    const pairs = configuredPairs.filter((p) => {
      const valid = safeLocal(p.local) && (p.remoteById ? validDriveId(p.remote) : p.remote.split("/").every(safePathSegment)) &&
        !configuredPairs.some((q) => q.id !== p.id &&
          (overlaps(p.local, q.local) || (!p.remoteById && !q.remoteById && overlaps(p.remote, q.remote))));
      if (!valid) total.errors.push("Invalid or overlapping extra folder pair: " + (p.local || p.remote));
      return valid;
    });
    add(await runSync(this.app, drive, s, this.#state, hooks, {
      localPrefix: "", remoteRootId: rootId, otherPrefixes: exclusivePrefixes, readOnly: false,
      localEvictions: this.#localEvictions.main ??= {},
    }));
    const externalClients = await this.#openExternalPairs(drive, rootId, pairs, total.errors, newClient);
    let pairsRoot: string | undefined;
    for (const pair of pairs) {
      const excluded = exclude.subtree(pair.local);
      if (excluded && !Platform.isAndroidApp) continue;
      const pairDrive = pair.remoteById ? externalClients.get(pair.id) : drive;
      if (!pairDrive) continue;
      try {
        if ((await this.app.vault.adapter.stat(pair.local))?.type === "file") {
          throw new Error("The local folder pair path is a file.");
        }
        let pairFolder = pair.remote;
        let evictionRemotePrefix: string | undefined;
        if (excluded && !pair.remoteById) {
          pairFolder = rootId;
          evictionRemotePrefix = PAIRS_FOLDER + "/" + pair.remote;
        } else if (!pair.remoteById) {
          pairsRoot ??= await drive.ensureChildFolder(rootId, PAIRS_FOLDER);
          pairFolder = pairsRoot;
          for (const name of pair.remote.split("/")) pairFolder = await drive.ensureChildFolder(pairFolder, name);
        }
        add(await runSync(this.app, pairDrive, s, this.#pairStates[pair.id] ??= {}, hooks, {
          localPrefix: pair.local, remoteRootId: pairFolder, otherPrefixes: [], readOnly: false, evictionRemotePrefix,
          localEvictions: this.#localEvictions[pair.id] ??= {},
        }));
      } catch (error) {
        total.errors.push(pair.local + ": " + (error as Error).message);
      }
    }
    if (s.configSync.enabled) {
      const config = await runConfigSync(this.app, drive, s.configSync, rootId, this.#configState, {
        propagateDeletes: s.propagateDeletes,
        maxBytes: s.maxFileSizeMB * 1024 * 1024,
      });
      total.uploaded += config.uploaded;
      total.downloaded += config.downloaded;
      total.deletedRemote += config.deleted;
      total.errors.push(...config.errors);
      total.needsRestart = config.needsRestart;
    }
    return total;
  }

  async sync(quiet: boolean) {
    if (this.#busy) {
      if (!quiet) new Notice("A Google Drive operation is already running.");
      return;
    }
    const settings = safeSettings(this.settings);
    const folder = settings.folder;
    const grant = this.#credentials.grant(settings.clientId);
    const clientSecret = this.clientSecret;
    if (!folder || !grant || !clientSecret || folder.clientId !== settings.clientId || folder.accountId !== grant.accountId) {
      if (!quiet) new Notice("Sign in with the linked Google account and connect this vault's Drive folder first.");
      return;
    }

    this.#busy = true;
    this.#syncInProgress = true;
    this.#interruptedLastTime = false;
    const errors: string[] = [];
    try {
      await this.saveAll();
      const binding = JSON.stringify([historyKey(settings), this.#indexEpoch, settings.fileTypes]);
      const index = this.manifest?.dir
        ? new DriveIndex(this.app.vault.adapter, this.manifest.dir, binding, grant.refreshToken)
        : undefined;
      const newClient = () => new DriveClient(() => this.#getAccessToken(), index, progress => {
        const changed = this.#activeProgress?.preparing(progress);
        this.#renderProgress(changed || (progress.phase === "folders" && progress.checked === progress.discovered), !quiet);
      });
      const drive = newClient();
      this.#activeProgress = new SyncProgress();
      this.#renderProgress(true, !quiet);
      if (await drive.accountId() !== folder.accountId) throw new Error("The Google account changed. Sign in again.");
      await drive.openVaultFolder(folder.id);
      const result = await this.#syncFolders(drive, folder.id, settings, quiet, errors, newClient);
      this.#syncInProgress = false;
      await this.saveAll();

      const parts: string[] = [];
      if (result.uploaded) parts.push("↑" + result.uploaded);
      if (result.downloaded) parts.push("↓" + result.downloaded);
      if (result.deletedLocal + result.deletedRemote) parts.push("🗑" + (result.deletedLocal + result.deletedRemote));
      if (result.conflicts.length) parts.push("⚠ " + result.conflicts.length + " conflict(s)");
      this.#setStatus("GSync Papão: " + (result.errors.length ? "⚠" : "✓"));
      if (parts.length || (!quiet && !errors.length)) new Notice("GSync Papão: " + (parts.join(" ") || "up to date"));
      if (result.conflicts.length) new Notice("Both sides changed. Drive copies were preserved:\n" + result.conflicts.slice(0, 5).join("\n"), 15000);
      if (result.skipped.length) new Notice("Files skipped over the size limit:\n" + result.skipped.slice(0, 5).join("\n"), 15000);
      if (result.needsRestart) new Notice("Settings arrived from Drive. Restart Obsidian to apply them.", 0);
      if (result.warnings.length) new Notice(result.warnings[0], 15000);
    } catch (error) {
      this.#setStatus("GSync Papão: error");
      errors.push(error instanceof Error ? error.message : "Unexpected sync failure.");
    } finally {
      this.#progressNotice?.hide();
      this.#progressNotice = null;
      this.#activeProgress = null;
      try {
        if (this.#syncInProgress) {
          this.#syncInProgress = false;
          await this.saveAll();
        }
      } catch {
        errors.push("GSync Papão could not save the sync history.");
      } finally {
        this.#busy = false;
      }
      if (errors.length) {
        const secrets = [clientSecret, grant.refreshToken, this.#accessToken];
        const messages = errors.map(message => formatSyncError(message, secrets));
        let report: string;
        try {
          const path = await writeSyncLog(this.app.vault, messages);
          report = "Report saved to " + path;
        } catch {
          report = "Could not save the error report in gsync-log/.";
        }
        new Notice(`GSync Papão: ${messages.length} sync error(s). ${messages[0]}\n${report}`, 15000);
      }
    }
  }
}
