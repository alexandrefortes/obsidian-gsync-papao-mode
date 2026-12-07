# GSync Papão Mode 1.3.0

GSync Papão Mode syncs notes and attachments both ways between an Obsidian vault and a folder you own in My Drive. On the next sync, it picks up supported files added directly in Drive or through a connector. Empty folders created in Drive appear in the vault. Local folders are created in Drive when you upload files into them.

This is a fork of **GSync by Dmitry Goncharenko (dg0988)**, distributed under the MIT license.

[Original plugin in the Obsidian directory](https://community.obsidian.md/plugins/gsync) · [Original GitHub repository and upstream](https://github.com/dg0988/ObsidianGSync)

## Differences from GSync 1.1.2

| Original GSync | Papão Mode |
| --- | --- |
| Defaults to the author's GitHub Pages callback. The OAuth state includes the vault name. | Requires an explicit HTTPS callback URL. The state is random, and the callback opens Obsidian without specifying a vault. |
| The refresh token and OAuth client secret are saved in the plugin's vault settings. | The refresh token, client secret, and pending PKCE verifier use Obsidian SecretStorage. Each device signs in separately. |
| Finds the destination by its path in Drive. | Links the folder by ID, Google account, and OAuth client. A rename preserves the link. The sync client checks ancestry before operations and respects Drive permissions for each action. |
| Creates a local folder when downloading a file into it. | Also creates empty remote folders locally, subject to the same sync scope and exclusions. |
| Lists the entire Drive folder tree one folder at a time on each sync. | Skips excluded subtrees, reads up to four folders in parallel and shows preparation progress. Later syncs use Drive changes to refresh affected folders. |
| Leaves excluded files on the device. | On Android, **Exclude** can free space by removing verified local copies. Removing the rule lets GSync download them again. |
| Sync on startup, a 10-minute sync interval, and deletion propagation are enabled by default. | All three settings are off by default and can be enabled individually. |
| Uses exclusion rules and a file size limit for ordinary vault files. | Also filters by file type. Markdown, audio, video and images are selected by default. |
| Checks for a free conflict filename on Android. | Checks for a free conflict filename on all platforms. |
| Reports sync failures in a temporary notice that shows the first error. | Also saves a Markdown report in `gsync-log/` with all errors collected during the sync. Drive name conflicts identify the folder and both names. |
| Before moving a locally deleted note or attachment to the Drive trash, checks its saved checksum or modification time. | Also checks that the Drive file ID matches the saved ID. |
| A vault subfolder can be paired with a separate path in My Drive. | An extra pair can link to a separate folder by ID or use a relative destination inside the linked Drive folder. Separate destinations must have distinct, non-overlapping trees. |
| Supports folders shared with you in My Drive and, with the GSync Teams add-on, Shared Drives. | The main folder and separate pair destinations must be folders you own in My Drive. |

## What syncs

- Under **File types to sync**, select **Markdown** (`.md`), **Audio**, **Video** and **Images** independently. All four start enabled. Each toggle lists its extensions. Matching ignores capitalization and uses the final extension.
- Only selected file types sync in the main folder and extra pairs. Other files, including PDFs, text files (`.txt`), Canvas and Bases files, stay in place on each side. GSync ignores them even when **Sync deletions** is on. Optional settings and plugin sync is separate.
- The default file limit is 25 MiB. Set **Max file size (MB)** to `0` to remove it.
- Ordinary file sync skips hidden paths, the vault configuration folder, Google-native documents, Drive shortcuts and matches for **Exclude**. Duplicate names or unsupported paths in Drive can stop a sync.
- If a note or attachment changes on both sides and the contents differ, the plugin keeps the local version and saves the Drive version as a conflict copy.
- File comparisons support incremental hashing. Android transfers use staging and recovery for interrupted transfers.
- With **Sync deletions** off, a file deleted on one side can be restored from the other on the next sync. Deletion sync applies to files. Deleting an empty folder locally does not remove it from Drive.

### Exclude files and folders

In GSync settings, enter one rule per line under **Exclude**. Paths start at the vault root, including for [extra folder pairs](#extra-folder-pairs). If the local folder `Projects` links to a Drive folder named `Work`, use `Projects/Archive/` to skip its archive.

| Rule | Effect |
| --- | --- |
| `Projects/Archive/` | Skip this folder and its contents. GSync skips listing the folder's children in Drive. |
| `draft.md` | Skip files with this exact name anywhere in the vault. |
| `*.mp4` | Skip files with this extension, including `.MP4`. |

**On Android, the next sync can permanently remove matching local copies without confirmation**, even when **Sync deletions** is off. This bypasses the trash. Keep an independent backup. To stop syncing an entire file type while keeping its local copies, turn it off under **File types to sync**.

GSync removes a local file only if it previously synced the file, the local copy is unchanged and the same downloadable Drive file is still at its original path, owned by you, with matching size and SHA-256. GSync keeps folders, untracked files and files it cannot verify. This operation leaves the Drive copy untouched. Other platforms keep excluded files locally.

To restore a local copy, remove the rule and run **Sync now**. GSync downloads the Drive copy again if it still meets the file type and size settings, even with **Sync deletions** on. If the Drive copy is missing, GSync warns you and keeps the record for a later sync.

## Authorization and trust boundaries

Google grants the `drive` scope across your Drive. This makes files created outside GSync visible without opening them individually. The plugin checks that files belong to the linked folder or an explicitly configured extra pair. A token used outside the plugin still has the access granted by Google. Use a dedicated Google Cloud OAuth client for GSync and reuse it on the devices that sync this vault. A separate writer can move an item between the plugin's membership check and its next request.

The [Drive change feed](https://developers.google.com/workspace/drive/api/guides/manage-changes) covers the account. GSync requests file and parent IDs, change types, removal flags and page tokens to identify affected folders. It does not request file names or contents through this feed. Each device saves a local index for each sync destination in `drive-index-*.cache` in the plugin directory. The index contains names, IDs, file metadata and a change cursor. It is signed to detect tampering and stored without encryption. Keep it private and copy only the installation files between devices.

SecretStorage keeps secrets outside the vault's plugin data file. Other code running with Obsidian's permissions and access to the device remain part of the trust boundary. Connections use HTTPS. Files are uploaded to Google Drive without end-to-end encryption from this plugin. The HTTPS callback host receives the authorization response. Host it somewhere you control and trust.

[Google Drive OAuth scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Obsidian SecretStorage](https://docs.obsidian.md/plugins/guides/secret-storage) · [Obsidian plugin access](https://obsidian.md/help/plugin-security)

## Install

Requires **Obsidian 1.12.3 or newer**.

1. Download the [installation ZIP](https://github.com/alexandrefortes/obsidian-gsync-papao-mode/releases/download/1.3.0/gsync-papao-mode-1.3.0.zip) and extract it into your vault's `.obsidian/plugins/` directory. You can also download `main.js` and `manifest.json` separately from [the same release](https://github.com/alexandrefortes/obsidian-gsync-papao-mode/releases/tag/1.3.0) or [build locally](#development).
2. Check that both files are directly inside `.obsidian/plugins/gsync-papao-mode/`. When updating, replace only those files to keep your settings and sync history.
3. Restart Obsidian, open that vault and enable **GSync Papão Mode** under **Community plugins**.

## Configure Google OAuth

Use [Google Personal mode](https://support.google.com/cloud/answer/15544987?hl=en) if you are the only person using this OAuth client. Only the Google account that creates the app can authorize it, including on your other devices. Personal mode skips app verification and the unverified-app warning. It also removes the seven-day sign-in limit for test users. You may still need to sign in again if you revoke access or Google invalidates the token.

Complete steps 1–3 once, preferably on a computer. Repeat step 4 on each device with the same credentials.

### 1. Publish the callback on GitHub Pages

After you approve access, Google sends your browser to an HTTPS page. That page opens Obsidian to finish sign-in. If you already host this fork's [callback.html](docs/callback.html) at an HTTPS address you control, **skip to the check below**.

1. Choose a GitHub repository you control. For a new site on GitHub Free, create a public repository with a README so the `main` branch exists. If `main` already contains this fork's `docs/callback.html`, go to step 3 below.
2. Open [callback.html](docs/callback.html) and copy the full HTML source. At the root of the destination repository, choose **Add file → Create new file**, enter `docs/callback.html` as the filename, paste the HTML and commit it to `main`. Pages publishes the whole `docs/` directory. Keep credentials and private files out of it.
3. Open the repository's **Settings → Pages**. Under **Build and deployment → Source**, choose **Deploy from a branch**. Select **main** and **/docs**, then click **Save**.
4. Wait for deployment to finish. In **Settings → Pages**, copy the published site address and append `callback.html` after the final slash. For a project site, the result usually looks like `https://YOUR-USERNAME.github.io/YOUR-REPOSITORY/callback.html`. The `/docs` directory is the site root, so it stays out of the URL.

**Check the page.** Open the HTTPS URL directly in your phone's browser. You should see **GSync Papão Mode sign-in** and “Start sign-in from the plugin settings in Obsidian.” This confirms the page is reachable. The return to Obsidian happens only when you start a login from the plugin. Copy the exact HTTPS URL for steps 2 and 4.

[GitHub Pages publishing sources](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

### 2. Create a Personal mode OAuth client

1. Sign in to Google with the account that owns your vault folder. Open the [Personal mode setup page](https://console.cloud.google.com/auth/overview/personal) and check the account shown in the top-right corner.
2. If this is your first Personal mode project, Google creates one when you continue. The default name is `personal-mode-app`. If you already have a Personal project, select it or choose **Create a new project**. [Google fixes the audience type at setup](https://support.google.com/cloud/answer/15549945?hl=en). An existing **External** or **Internal** project cannot be converted to **Personal**.
3. Under **Application type**, choose **Web application**, even for Android. Google sends the browser to the HTTPS page first. That page handles the `obsidian://gsync-papao-auth` link.
4. Under **Authorized redirect URIs**, add the exact HTTPS URL from step 1, including `callback.html`. Leave **Authorized JavaScript origins** empty if shown.
5. Review the terms, check the box if you agree and click **Continue**.
6. In **OAuth client created**, copy the **Client ID** and **Client secret** into a password manager before closing the dialog. Google only shows the full secret at creation. Keep it out of GitHub, the HTML and your vault notes.

### 3. Enable the Google Drive API

1. Open [Google Cloud Console](https://console.cloud.google.com/) and select the Personal mode project from step 2 in the top bar.
2. Go to **APIs & Services → Library**, search for **Google Drive API** and open it. Click **Enable**. If you see **Manage**, the API is already enabled.
3. To check the setup, open **[Google Auth Platform](https://console.cloud.google.com/auth/overview) → Audience**. The user type should be **Personal**. This mode has no publishing status. You can proceed directly to sign-in.

### 4. Sign in on each device

**Switching OAuth clients on a linked vault?** Back up the vault first. In GSync settings, turn off automatic sync and **Sync deletions**, use **Copy folder ID** and save the ID, then choose **Disconnect folder** before replacing the credentials. This clears the plugin's sync history and leaves the files in place. After signing in, reconnect the same folder by ID and review a manual sync before restoring your settings.

1. Open the target vault in Obsidian. Go to **Settings → GSync Papão Mode → Google account**.
2. Paste the values from step 2 into **OAuth client ID** and **OAuth client secret**. Paste the address from step 1 into **HTTPS callback URL**.
3. Tap **Sign in with Google**. Select the account that created the Personal mode app. The plugin requests `https://www.googleapis.com/auth/drive` so it can sync files added by other apps. Review the full Drive permission before approving. Keep the same vault active.
4. When the callback page appears, allow the browser to open Obsidian. If it waits, tap **Open Obsidian**. Confirm that the plugin settings show **Signed in to Google Drive**, then [link the vault folder](#link-the-same-folder-on-your-devices).

| If you see… | What to check |
| --- | --- |
| **404** on the callback page | Check the Pages deployment, branch, publishing directory and exact filename `callback.html`. |
| `redirect_uri_mismatch` | Compare **Authorized redirect URIs** with **HTTPS callback URL**. They must [match exactly](https://developers.google.com/identity/protocols/oauth2/web-server#httprest), including capitalization and trailing slashes. |
| `client_user_mismatch` | In the browser, choose the Google account that created the Personal mode app. Other project owners and editors cannot authorize it. |
| **Testing** or **In production** under **Audience** | Check the project selector. Use the Personal mode project and its client credentials from step 2. |
| Obsidian opens but stays signed out | Return to the vault where you started and begin a fresh sign-in. Each attempt is valid for 15 minutes. |

## Link the same folder on your devices

1. Back up the vault. After signing in, open its folder in My Drive and copy the ID after `/folders/` in the address. Paste it in **Connect an existing Drive folder** and choose **Connect**. Use **Create a Drive folder** if you are starting with a new folder.
2. If you use **Extra folder pairs**, configure them on each device before its first sync so paired files go to the intended destination.
3. Run **Sync now**. Check the transfer counts, skipped files and conflict notices. On additional devices, use the same Google account, OAuth client and folder ID. You can use **Copy folder ID** on the first device.
4. Enable periodic or startup sync if needed. The timer runs inside Obsidian. Keep a versioned backup and verify that you can restore it before enabling **Sync deletions**.

### Follow sync progress on Android

Tap **Sync now** and keep Obsidian open. The notice shows the Drive change check, then folders checked, then files and transfers. The folder total grows as GSync discovers subfolders. **Cached** counts folders whose previous listing was reused. To reopen the notice during a sync, run **Show sync progress** from the command palette.

The first sync on each device scans the included folders and can take a while. On later syncs, GSync reads the changes since the last complete listing and refreshes affected folders, including both ends of a move. It still checks local files and verifies Drive permissions before transfers. Interrupted listings do not advance the saved cursor. If a sync fails, retry **Sync now**.

Changing the rules in **Exclude** or the selection under **File types to sync** triggers a fresh scan of the included folders. Replacing the Google grant or losing the index also triggers a fresh scan. To force a new scan while keeping file history, close Obsidian and remove only the `drive-index-*.cache` files in the plugin directory. **Reset sync history** also clears the records used to recognize changes and deletions.

### Find a sync error report

When a manual or automatic sync fails, open `gsync-log/` at the root of the vault on that device. The notice shows the report path. Each failed run creates one Markdown note with a UTC timestamp and the errors collected before the run ended. Successful runs create no report.

GSync reserves this folder for local reports and excludes it from sync, including extra folder pairs. Other tools that copy the vault may still copy these notes. Review file names and paths before sharing a report.

### Extra folder pairs

Choose **Add folder pair**. In **Vault folder**, enter a relative path such as `Projects` or `Work/Projects`, without a leading or trailing slash. Local pairs cannot overlap. The main sync skips paired paths, even if the pair's destination is invalid.

- **Separate folder by ID** links the subfolder to a folder you own elsewhere in My Drive. Paste its folder ID. It must be separate from the main folder and other destinations, with no nesting in either direction.
- **Inside linked folder** takes a relative path without a leading or trailing slash. With `My Drive/Vault` as the main folder, entering `Projects` sends files to `My Drive/Vault/.gsync-papao-pairs/Projects`.

### Sync settings and plugins

This option is off by default. It can copy plugin code and settings containing other plugins' keys. GSync Papão Mode, original GSync, and GDrive Vault Sync directories stay local. Enable only the categories you need and trust the devices that can write to the folder.

Settings sync does not create conflict copies. For files present on both sides, the Drive copy wins on first sync and local edits win later conflicts. The enabled-plugin list is merged separately. Before moving a file to the Drive trash, settings sync checks its saved Drive ID and checksum or modification time.

## Development

Use Node.js 24 with npm 11 to match the release build. npm 10 can reject the lockfile because of the Moment security override.

```sh
npm ci
npm test
npm run build
npm run lint
```

Tests simulate the Drive API and Obsidian adapters. For Android validation, use a disposable vault and the hosted callback. Check the return to Obsidian, token renewal after a restart, a new file added through Drive, a new file added through the connector, a nested empty folder, and a note uploaded from Android.

Run a second sync without edits and check for cached folders. Move a note between two Drive folders, sync again and verify both locations with your chosen deletion setting. Repeat after restarting Obsidian.

The fork uses `origin` for [Papão Mode](https://github.com/alexandrefortes/obsidian-gsync-papao-mode) and `upstream` for [Dmitry Goncharenko's GSync](https://github.com/dg0988/ObsidianGSync).

## License

[MIT](LICENSE). Original copyright © 2026 dg0988.
