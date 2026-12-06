import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type GSyncPlugin from "./main";
import { validDriveId } from "./drive";
import { DEFAULT_TRANSFER_CHUNK_MIB, normalizeTransferChunkSizeMiB, TRANSFER_CHUNK_OPTIONS_MIB } from "./transfer-settings";
import { type ConfigSyncSettings, DEFAULT_CONFIG_SYNC } from "./config-sync";
import { FILE_TYPES, fileTypeSettings, type FileTypes } from "./file-types";

export interface FolderBinding {
  id: string;
  clientId: string;
  accountId: string;
}

export interface FolderPair {
  id: string;
  local: string;
  remote: string;
  remoteById?: boolean;
}

export interface GSyncSettings {
  clientId: string;
  redirectUri: string;
  folder: FolderBinding | null;
  autoSyncMinutes: number;
  syncOnStartup: boolean;
  propagateDeletes: boolean;
  excludes: string;
  fileTypes: FileTypes;
  maxFileSizeMB: number;
  transferChunkSizeMiB: number;
  pairs: FolderPair[];
  configSync: ConfigSyncSettings;
}

export const DEFAULT_SETTINGS: GSyncSettings = {
  clientId: "",
  redirectUri: "",
  folder: null,
  autoSyncMinutes: 0,
  syncOnStartup: false,
  propagateDeletes: false,
  excludes: "# One rule per line. Hidden files and folders are skipped.\ndesktop.ini\nThumbs.db\n",
  maxFileSizeMB: 25,
  fileTypes: fileTypeSettings(),
  transferChunkSizeMiB: DEFAULT_TRANSFER_CHUNK_MIB,
  pairs: [],
  configSync: DEFAULT_CONFIG_SYNC,
};

/** Explicit allowlist for both loading and writing vault data. */
export function safeSettings(input: Partial<GSyncSettings> = {}): GSyncSettings {
  const { folder } = input;
  const config = input.configSync;
  const whole = (n: unknown, fallback: number) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
  return {
    clientId: typeof input.clientId === "string" ? input.clientId : "",
    redirectUri: typeof input.redirectUri === "string" ? input.redirectUri : "",
    folder: folder && validDriveId(folder.id) && typeof folder.clientId === "string" && folder.clientId &&
      typeof folder.accountId === "string" && folder.accountId ?
      { id: folder.id, clientId: folder.clientId, accountId: folder.accountId } : null,
    autoSyncMinutes: whole(input.autoSyncMinutes, DEFAULT_SETTINGS.autoSyncMinutes),
    syncOnStartup: input.syncOnStartup === true,
    propagateDeletes: input.propagateDeletes === true,
    excludes: typeof input.excludes === "string" ? input.excludes : DEFAULT_SETTINGS.excludes,
    fileTypes: fileTypeSettings(input.fileTypes),
    maxFileSizeMB: whole(input.maxFileSizeMB, DEFAULT_SETTINGS.maxFileSizeMB),
    transferChunkSizeMiB: normalizeTransferChunkSizeMiB(input.transferChunkSizeMiB),
    pairs: Array.isArray(input.pairs) ? input.pairs.filter((p) =>
      p && /^[a-f\d-]{36}$/i.test(p.id) && typeof p.local === "string" && typeof p.remote === "string")
      .map(({ id, local, remote, remoteById }) => ({ id, local, remote, remoteById: remoteById === true })) : [],
    configSync: {
      enabled: config?.enabled === true,
      core: config?.core !== false,
      appearance: config?.appearance !== false,
      pluginList: config?.pluginList !== false,
      plugins: config?.plugins !== false,
      excludedPlugins: typeof config?.excludedPlugins === "string" ? config.excludedPlugins : "",
    },
  };
}

export class GSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: GSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    this.refresh();
  }

  refresh(): void {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    void this.plugin.prepareSignInLink();

    const perform = async (act: () => void | Promise<void>, rebuild = false) => {
      try {
        await act();
        if (rebuild) this.refresh();
      } catch (error) {
        new Notice((error as Error).message, 12000);
      }
    };

    new Setting(containerEl).setName("Google account").setHeading();
    new Setting(containerEl).setName("OAuth client ID").addText((field) =>
      field.setValue(s.clientId).onChange((value) =>
        perform(() => this.plugin.setOAuthSetting("clientId", value.trim()))));

    new Setting(containerEl).setName("OAuth client secret")
      .setDesc("Saved in Obsidian SecretStorage on this device.")
      .addText((field) => {
        field.inputEl.type = "password";
        field.setValue(this.plugin.clientSecret).onChange((value) =>
          perform(() => this.plugin.setClientSecret(value.trim())));
      });

    new Setting(containerEl).setName("HTTPS callback URL")
      .setDesc("Your hosted copy of callback.html. Register the exact URL in Google Cloud.")
      .addText((field) => field.setValue(s.redirectUri).onChange((value) =>
        perform(() => this.plugin.setOAuthSetting("redirectUri", value.trim()))));

    const login = new Setting(containerEl);
    const signedIn = this.plugin.isSignedIn();
    login.setName(signedIn ? "Signed in to Google Drive" : "Sign in to Google Drive")
      .setDesc("Google grants access to your Drive. GSync operates within the folder you link below.");
    login.addButton((button) =>
      button.setButtonText(signedIn ? "Sign in again" : "Sign in with Google")
        .setCta().onClick(() => { void perform(() => this.plugin.startSignIn()); }));
    if (signedIn) {
      login.addButton((button) =>
        button.setButtonText("Sign out on this device").onClick(() =>
          perform(() => this.plugin.signOut(), true)));
    }

    new Setting(containerEl).setName("Vault folder").setHeading();
    const folder = s.folder;
    if (folder) {
      new Setting(containerEl).setName("Connected Drive folder")
        .setDesc(folder.id)
        .addButton((button) => button.setButtonText("Copy folder ID").onClick(() =>
          perform(async () => {
            await navigator.clipboard.writeText(folder.id);
            new Notice("Drive folder ID copied.");
          })))
        .addButton((button) => button.setButtonText("Disconnect folder").onClick(() =>
          perform(() => this.plugin.disconnectFolder(), true)));
    } else {
      let folderName = this.app.vault.getName();
      new Setting(containerEl).setName("Create a Drive folder")
        .setDesc("Create a folder in My Drive on the first device.")
        .addText((field) => field.setValue(folderName).onChange((value) => { folderName = value; }))
        .addButton((button) => button.setButtonText("Create").onClick(() =>
          perform(() => this.plugin.connectFolder(folderName.trim(), true), true)));

      let folderId = "";
      new Setting(containerEl).setName("Connect an existing Drive folder")
        .setDesc("Paste the ID from the folder URL in My Drive. Use the same Google account and OAuth client on each device.")
        .addText((field) => field.setPlaceholder("Drive folder ID").onChange((value) => { folderId = value; }))
        .addButton((button) => button.setButtonText("Connect").onClick(() =>
          perform(() => this.plugin.connectFolder(folderId.trim(), false), true)));
    }

    new Setting(containerEl).setName("Synchronization").setHeading();
    new Setting(containerEl).setName("Sync now")
      .addButton((button) => button.setButtonText("Sync now").setCta().onClick(async () => {
        button.setDisabled(true).setButtonText("Syncing…");
        try { await this.plugin.sync(false); }
        finally { button.setDisabled(false).setButtonText("Sync now"); }
      }));

    new Setting(containerEl).setName("Auto-sync every (minutes)").setDesc("0 turns auto-sync off.")
      .addText((field) => field.setValue(String(s.autoSyncMinutes)).onChange((value) =>
        perform(async () => {
          s.autoSyncMinutes = Math.max(0, parseInt(value, 10) || 0);
          this.plugin.scheduleAutoSync();
          await this.plugin.saveAll();
        })));

    new Setting(containerEl).setName("Sync when Obsidian starts")
      .addToggle((toggle) => toggle.setValue(s.syncOnStartup).onChange((value) =>
        perform(async () => { s.syncOnStartup = value; await this.plugin.saveAll(); })));

    new Setting(containerEl).setName("Sync deletions")
      .setDesc("Use a verified backup before enabling. Removals on one device can propagate to the other.")
      .addToggle((toggle) => toggle.setValue(s.propagateDeletes).onChange((value) =>
        perform(async () => { s.propagateDeletes = value; await this.plugin.saveAll(); })));

    new Setting(containerEl).setName("Max file size (MB)").setDesc("0 removes the configured size limit.")
      .addText((field) => field.setValue(String(s.maxFileSizeMB)).onChange((value) =>
        perform(async () => { s.maxFileSizeMB = Math.max(0, parseInt(value, 10) || 0); await this.plugin.saveAll(); })));

    new Setting(containerEl).setName("Transfer chunk size (MiB)").setDesc("Applies to Android file transfers.")
      .addDropdown((dropdown) => {
        for (const size of TRANSFER_CHUNK_OPTIONS_MIB) dropdown.addOption(String(size), String(size));
        dropdown.setValue(String(s.transferChunkSizeMiB)).onChange((value) =>
          perform(async () => {
            s.transferChunkSizeMiB = normalizeTransferChunkSizeMiB(Number(value));
            await this.plugin.saveAll();
          }));
      });

    new Setting(containerEl).setName("File types to sync").setHeading()
      .setDesc("Only selected file types sync in either direction. Other files stay in place.");
    for (const { key, label, extensions } of FILE_TYPES) {
      new Setting(containerEl).setName(label).setDesc(extensions.split(" ").map(ext => "." + ext).join(", "))
        .addToggle(toggle => toggle.setValue(s.fileTypes[key]).onChange(value =>
          perform(async () => { s.fileTypes[key] = value; await this.plugin.saveAll(); })));
    }

    new Setting(containerEl).setName("Exclude").setDesc("Folder prefixes, *.ext patterns, or exact file names.")
      .addTextArea((field) => {
        field.inputEl.rows = 6;
        field.setValue(s.excludes).onChange((value) =>
          perform(async () => { s.excludes = value; await this.plugin.saveAll(); }));
      });

    new Setting(containerEl).setName("Reset sync history")
      .setDesc("Compares files again on the next sync.")
      .addButton((button) => button.setButtonText("Reset").onClick(() =>
        perform(() => this.plugin.resetHistory())));

    new Setting(containerEl).setName("Extra folder pairs").setHeading()
      .setDesc("Map vault subfolders to their own destinations in My Drive.");
    for (const pair of s.pairs) {
      new Setting(containerEl).setName("Extra folder pair")
        .addText((field) => field.setPlaceholder("Vault folder").setValue(pair.local).onChange((value) =>
          perform(() => this.plugin.editPair(pair, { local: value.trim() }))))
        .addDropdown((field) => field.addOption("id", "Separate folder by ID")
          .addOption("relative", "Inside linked folder")
          .setValue(pair.remoteById ? "id" : "relative")
          .onChange((value) => perform(() => this.plugin.editPair(pair, { remoteById: value === "id" }), true)))
        .addText((field) => field.setPlaceholder(pair.remoteById ? "Drive folder ID" : "Relative folder path")
          .setValue(pair.remote).onChange((value) => perform(() => this.plugin.editPair(pair, { remote: value.trim() }))))
        .addButton((button) => button.setButtonText("Remove").onClick(() =>
          perform(() => this.plugin.removePair(pair), true)));
    }
    new Setting(containerEl).addButton((button) => button.setButtonText("Add folder pair").onClick(() =>
      perform(() => this.plugin.addPair(), true)));

    const config = s.configSync;
    new Setting(containerEl).setName("Sync settings and plugins")
      .setDesc("Optional. The Drive copy may include plugin code and settings containing keys. Enable only if you trust everyone who can write to this folder.")
      .addToggle((toggle) => toggle.setValue(config.enabled).onChange((value) =>
        perform(async () => { config.enabled = value; await this.plugin.saveAll(); }, true)));
    if (config.enabled) {
      const category = (label: string, key: "core" | "appearance" | "pluginList" | "plugins") => {
        new Setting(containerEl).setName(label).addToggle((toggle) =>
          toggle.setValue(config[key]).onChange((value) =>
            perform(async () => { config[key] = value; await this.plugin.saveAll(); })));
      };
      category("Core settings and hotkeys", "core");
      category("Appearance", "appearance");
      category("Enabled plugins list", "pluginList");
      category("Installed plugins", "plugins");
      new Setting(containerEl).setName("Keep these plugins separate")
        .setDesc("One plugin directory name per line.")
        .addTextArea((field) => field.setValue(config.excludedPlugins).onChange((value) =>
          perform(async () => { config.excludedPlugins = value; await this.plugin.saveAll(); })));
    }

    new Setting(containerEl).setName("Original GSync")
      .setDesc("GSync Papão Mode builds on Dmitry Goncharenko's GSync.")
      .addButton((button) => button.setButtonText("Upstream project").onClick(() => {
        window.open("https://github.com/dg0988/ObsidianGSync");
      }));
  }
}
