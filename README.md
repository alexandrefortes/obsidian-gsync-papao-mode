# GSync Papão Mode

GSync Papão Mode synchronizes an Obsidian vault with a dedicated private Google Drive folder on desktop, Android, and iOS. It is a fork of **GSync by Dmitry Goncharenko (dg0988)**, based on upstream release 1.1.2. The original work and its contributors are credited under the MIT license.

[Original plugin in the Obsidian directory](https://community.obsidian.md/plugins/gsync) · [Original GitHub repository and upstream](https://github.com/dg0988/ObsidianGSync) · [Papão Mode releases](https://github.com/alexandrefortes/obsidian-gsync-papao-mode/releases)

## What changed

| Change | Reason |
| --- | --- |
| OAuth requires Google's `drive.file` scope. Fresh sign-in must return that scope alone. | This avoids granting permission to read and manage all files in the Google account. |
| The fork creates a private folder. Every device links to it by ID and checks the OAuth client, Google account, and file ancestry. | A folder rename preserves the link. A missing or invalid ID stops sync. |
| The refresh token, client secret, and pending PKCE verifier go into Obsidian SecretStorage. | Vault settings and ordinary vault backups no longer carry these secrets. Each device signs in separately. |
| Sign-in requires your HTTPS callback and uses opaque state and PKCE. | You choose who serves the redirect page. The callback receives the short-lived authorization response without the vault name. |
| Notes, extra folder pairs, and optional settings sync use the same linked Drive folder. | All sync destinations stay inside the vault folder. |
| Startup sync, periodic sync, deletion propagation, and settings sync start disabled. | The first sync is explicit. You can review it before enabling unattended or destructive behavior. |
| The fork has its own Obsidian plugin ID, `gsync-papao-mode`. | Obsidian can distinguish the fork from upstream and its updates. |

Notes and attachments retain two-way synchronization, size limits, conflict copies, incremental hashing, and Android transfer staging and recovery. Import an existing vault from a local copy. The original GSync Teams add-on and Shared Drives integration require permissions and targets outside this fork's private-folder model.

## Authorization and trust boundaries

Google grants `drive.file` per file opened or created with the OAuth project. Google Drive does not issue OAuth bearer tokens for an arbitrary folder subtree. Papão Mode enforces the folder boundary in its sync client, checking private ownership and ancestry before file operations. Use **one dedicated Google Cloud OAuth project per vault**, and reuse its OAuth client on all devices that sync that vault. A copied token can still touch the files granted to its project and can create new files. The plugin's folder checks cannot constrain someone using the token outside the plugin.

Files put in the managed folder independently through the Drive website, Drive for Desktop, or other apps might be invisible under `drive.file`. Import files through Obsidian and use the managed folder exclusively for this fork. Avoid concurrent edits to the same files, especially during the first sync. A separate writer can change an item between the plugin's membership check and its next request.

SecretStorage keeps secrets outside the vault's plugin data file. Other code running with Obsidian's permissions and access to the device remain part of the trust boundary. Connections use HTTPS. Files are uploaded to Google Drive without end-to-end encryption from this plugin. The HTTPS callback host receives the authorization response. Host it somewhere you control and trust.

[Google Drive OAuth scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Obsidian SecretStorage](https://docs.obsidian.md/plugins/guides/secret-storage) · [Obsidian plugin access](https://obsidian.md/help/plugin-security)

## Install

Requires **Obsidian 1.12.3 or newer**. Download `main.js` and `manifest.json` from a reviewed Papão Mode release. For a manual installation, place both in your vault's `.obsidian/plugins/gsync-papao-mode/` folder and restart Obsidian. Enable **GSync Papão Mode** under **Community plugins**.

On mobile, use a file manager that can access the vault configuration directory or use [BRAT](https://community.obsidian.md/plugins/obsidian42-brat) with `alexandrefortes/obsidian-gsync-papao-mode`. Follow the same sign-in and folder-linking steps on each device.

## Configure Google OAuth

1. Create a dedicated [Google Cloud project](https://console.cloud.google.com/) for this vault and enable the **Google Drive API**.
2. Configure the OAuth consent screen and audience. Use the `drive.file` scope. For an external app in Testing, add your Google account as a test user. Google may expire that test grant after seven days.
3. Host this release's [callback.html](docs/callback.html) on HTTPS under your control.
4. Create a **Web application** OAuth client. Register the exact HTTPS callback URL as an authorized redirect URI.
5. Enter the client ID, client secret, and callback URL in GSync Papão Mode settings. Tap **Sign in with Google** and keep this vault active when returning to Obsidian. Sign in separately on each device.

## Link the same folder on your devices

1. On the first device, back up the local vault. After signing in, enter a name under **Create a private folder** and choose **Create**. Leave the Drive folder private.
2. Run **Sync now**. Check the uploaded files, skipped files, errors, and conflicts before connecting another device.
3. Copy the connected folder ID. On each additional device, sign in to the same Google account using the same OAuth client. Paste the folder ID in **Connect another device**, choose **Connect**, and run **Sync now**. An empty local destination vault is simplest when connecting another device.
4. Enable periodic, startup, or deletion sync if you need it. Keep a versioned backup and verify that you can restore it before enabling deletion propagation.

**Extra folder pairs** use relative Drive paths under `.gsync-papao-pairs` within the linked folder. Set the same pair mappings on each device that should see those files. The main sync skips the paired paths.

**Sync settings and plugins** is optional and off initially. It can copy plugin code and settings containing other plugins' keys. GSync Papão Mode, original GSync, and GDrive Vault Sync directories stay local. Enable only the categories you need and trust the devices that can write to the folder.

## Migrate from the original GSync

Back up the vault and disable the original plugin. Keep the original Drive folder as a separate copy. Use a new OAuth project, upload the local vault to the new managed folder from within Papão Mode, and verify the first device before connecting the others.

When you finish using the original plugin, revoke its permission in [Google Account connections](https://myaccount.google.com/connections). Protect or remove copies of `.obsidian/plugins/gsync/data.json` that still contain the old refresh token or OAuth client secret. Papão Mode's **Sign out on this device** clears its saved grant locally. Revoke its permission in your Google Account to end access at Google.

## Development

Use a supported Node.js release, 22.19 or newer.

```sh
npm ci
npm test
npm run build
npm run lint
```

Tests simulate the Drive API and Obsidian adapters. Verify the release on desktop, Android, and iOS using a disposable vault and account data before adopting it with a working vault. Include a cold restart, a second-device connection by ID, and a backup restore.

The fork uses `origin` for [Papão Mode](https://github.com/alexandrefortes/obsidian-gsync-papao-mode) and `upstream` for [Dmitry Goncharenko's GSync](https://github.com/dg0988/ObsidianGSync).

## License

[MIT](LICENSE). Original copyright © 2026 dg0988.
