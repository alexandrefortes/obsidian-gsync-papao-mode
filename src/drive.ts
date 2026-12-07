import { requestUrl, type RequestUrlResponse } from "obsidian";
import { downloadChunks, uploadChunks, type BinarySource, type ByteProgress } from "./drive-transfer";
import { DRIVE_FILE_FIELDS as FIELDS, sameRemoteVersion } from "./remote-metadata";
import { LOG_FOLDER } from "./sync-log";
import type { DriveIndex, FolderIndex } from "./drive-index";

const ORIGIN = "https://www.googleapis.com";
const API = ORIGIN + "/drive/v3";
const UPLOAD = ORIGIN + "/upload/drive/v3";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
const ITEM_FIELDS = FIELDS + ",parents,trashed";
const METADATA_FIELDS = ITEM_FIELDS + ",ownedByMe,capabilities(canListChildren,canAddChildren,canDownload,canModifyContent,canTrash)";
type DriveCapability = "canListChildren" | "canAddChildren" | "canDownload" | "canModifyContent" | "canTrash";

export interface RemoteFile {
  id: string;
  name: string;
  mimeType: string;
  md5Checksum?: string;
  sha256Checksum?: string;
  modifiedTime: string;
  size?: string;
  version?: string;
}

export interface DriveItem extends RemoteFile {
  parents?: string[];
  trashed?: boolean;
  ownedByMe?: boolean;
  capabilities?: Partial<Record<DriveCapability, boolean>>;
}

export interface RemoteTree {
  files: Map<string, RemoteFile>;
  folders: Map<string, string>;
  warnings: string[];
  confirmMissing?: (path: string) => Promise<void>;
}

interface ScanExcludes {
  key: string;
  subtree: (path: string) => boolean;
  file: (path: string) => boolean;
}

interface FileList {
  files: DriveItem[];
  nextPageToken?: string;
  incompleteSearch?: boolean;
}

interface ChangePage {
  changes: { fileId?: string; removed?: boolean; changeType?: string; file?: { parents?: string[] } }[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

type PreparedIndex = FolderIndex & { unchanged?: boolean };

export type ScanProgress =
  | { phase: "changes"; pages: number }
  | { phase: "folders"; checked: number; discovered: number; reused: number };

class DriveError extends Error {
  constructor(readonly status: number) {
    super("Google Drive request failed (" + status + ").");
  }
}

interface RequestOptions {
  method?: string;
  body?: string | ArrayBuffer;
  contentType?: string;
  headers?: Record<string, string>;
  retry?: boolean;
}

export function validDriveId(id: string): boolean {
  return typeof id === "string" && id !== "root" && /^[A-Za-z0-9_-]{1,200}$/.test(id);
}

export function safePathSegment(name: string): boolean {
  return !!name && !name.startsWith(".") && !/[<>:"/\\|?*]/.test(name) &&
    Array.from(name).every((character) => character.charCodeAt(0) >= 32) &&
    name === name.trim() && !name.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
}

export const pathKey = (name: string): string => name.normalize("NFC").toLowerCase();

function encodedId(id: string): string {
  if (!validDriveId(id)) throw new Error("Enter a specific Drive folder or file ID.");
  return encodeURIComponent(id);
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export class DriveClient {
  #rootId = "";
  #parents = new Map<string, string>();
  #listed = new Map<string, DriveItem>();

  constructor(private getToken: () => Promise<string>, private index?: DriveIndex,
    private scanProgress?: (progress: ScanProgress) => void) {}

  async #req(url: string, opts: RequestOptions = {}): Promise<RequestUrlResponse> {
    const destination = new URL(url);
    if (destination.origin !== ORIGIN || destination.username || destination.password || destination.hash ||
      !/^\/(?:upload\/)?drive\/v3\//.test(destination.pathname)) {
      throw new Error("Unexpected Google Drive request destination.");
    }
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken();
      const result = await requestUrl({
        url, method: opts.method ?? "GET", body: opts.body, contentType: opts.contentType,
        headers: { ...opts.headers, Authorization: "Bearer " + token }, throw: false,
      });
      if ((result.status === 429 || result.status >= 500) && opts.retry !== false && attempt < 4) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (result.status >= 400) throw new DriveError(result.status);
      return result;
    }
  }

  async accountId(): Promise<string> {
    const result = await this.#req(API + "/about?fields=user(permissionId)");
    const body = result.json as { user?: { permissionId?: unknown } } | null;
    const id = body?.user?.permissionId;
    if (typeof id !== "string" || !id) throw new Error("Google Drive did not identify the account.");
    return id;
  }

  async #metadata(id: string): Promise<DriveItem> {
    const result = await this.#req(API + "/files/" + encodedId(id) + "?fields=" + METADATA_FIELDS);
    const item = result.json as DriveItem;
    if (item?.id !== id) throw new Error("Google Drive returned a different item.");
    if (item.trashed !== false) throw new Error("The Drive item is in the trash or its status could not be verified.");
    return item;
  }

  async createVaultFolder(name: string): Promise<string> {
    if (!safePathSegment(name)) throw new Error("Enter a portable, nonempty folder name.");
    const result = await this.#req(API + "/files?fields=id", {
      method: "POST", contentType: "application/json", retry: false,
      body: JSON.stringify({ name, mimeType: FOLDER_MIME }),
    });
    const body = result.json as { id?: unknown } | null;
    const id = body?.id;
    if (typeof id !== "string" || !validDriveId(id)) throw new Error("Google Drive did not return a folder ID.");
    return id;
  }

  async openVaultFolder(id: string): Promise<DriveItem> {
    this.#rootId = "";
    this.#parents.clear();
    this.#listed.clear();
    const folder = await this.#metadata(id);
    this.#assertRoot(folder);
    this.#rootId = id;
    return folder;
  }

  /** Include the linked folder itself so callers can compare complete folder trees. */
  async rootAncestry(): Promise<Set<string>> {
    let folder = await this.#metadata(this.#rootId);
    this.#assertRoot(folder);
    const ids = new Set([folder.id]);
    while (folder.parents?.length) {
      const [parent] = folder.parents;
      if (folder.parents.length !== 1 || ids.has(parent)) throw new Error("Ambiguous Drive folder ancestry.");
      folder = await this.#metadata(parent);
      if (folder.mimeType !== FOLDER_MIME) throw new Error("A Drive parent is no longer a folder.");
      ids.add(folder.id);
    }
    return ids;
  }

  #assertRoot(folder: DriveItem) {
    if (folder.mimeType !== FOLDER_MIME || folder.ownedByMe !== true || folder.parents?.length !== 1 ||
      folder.capabilities?.canListChildren !== true || folder.capabilities.canAddChildren !== true) {
      throw new Error("Choose a folder you own in My Drive with permission to list and add files.");
    }
  }

  /** Check live parent metadata against the tree discovered from the pinned root. */
  async #member(id: string, folder: boolean, capability?: DriveCapability): Promise<DriveItem> {
    if (!this.#rootId || (id !== this.#rootId && !this.#parents.has(id))) {
      throw new Error("The Drive item is outside this vault's sync folder.");
    }
    const item = await this.#metadata(id);
    if ((item.mimeType === FOLDER_MIME) !== folder) throw new Error("The Drive item changed type.");
    let current = item;
    while (current.id !== this.#rootId) {
      const expected = this.#parents.get(current.id);
      if (!expected || current.parents?.length !== 1 || current.parents[0] !== expected) {
        throw new Error("A Drive item moved during sync. Start another sync to refresh the folder.");
      }
      const listed = this.#listed.get(current.id);
      if (listed && (listed.name !== current.name ||
        (current.mimeType !== FOLDER_MIME && !sameRemoteVersion(listed, current)))) {
        throw new Error("A Drive item changed since preparation. Sync again to refresh the folder.");
      }
      current = await this.#metadata(expected);
      if (current.mimeType !== FOLDER_MIME) throw new Error("A Drive parent is no longer a folder.");
    }
    this.#assertRoot(current);
    if (capability && item.capabilities?.[capability] !== true) {
      throw new Error("Google Drive does not permit this operation on " + item.name + ".");
    }
    return item;
  }

  async verifyExcludedCopy(rootId: string, path: string, id: string): Promise<RemoteFile> {
    if (!this.#rootId || (rootId !== this.#rootId && !this.#parents.has(rootId))) {
      throw new Error("The excluded path is outside the linked Drive folder.");
    }
    const file = await this.#metadata(id);
    if (typeof file.mimeType !== "string" || file.mimeType.startsWith("application/vnd.google-apps.") ||
      file.ownedByMe !== true || file.capabilities?.canDownload !== true) {
      throw new Error("The excluded Drive copy is not a downloadable file.");
    }
    let item = file;
    for (const name of path.split("/").reverse()) {
      if (item.id === rootId || item.name !== name || item.parents?.length !== 1) {
        throw new Error("The excluded Drive copy is no longer at the synced path.");
      }
      item = await this.#metadata(item.parents[0]);
      if (item.mimeType !== FOLDER_MIME) throw new Error("The excluded Drive parent is not a folder.");
    }
    if (item.id !== rootId) throw new Error("The excluded Drive copy is outside the sync destination.");
    await this.#member(rootId, true, "canListChildren");
    return file;
  }

  async #listChildren(folderId: string): Promise<DriveItem[]> {
    await this.#member(folderId, true, "canListChildren");
    const out: DriveItem[] = [];
    const pages = new Set<string>();
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q: "'" + encodedId(folderId) + "' in parents and trashed = false",
        fields: "nextPageToken,incompleteSearch,files(" + ITEM_FIELDS + ")", pageSize: "1000",
        spaces: "drive",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const answer = (await this.#req(API + "/files?" + params.toString())).json as FileList;
      if (!Array.isArray(answer.files) || answer.incompleteSearch) {
        throw new Error("Google Drive returned an incomplete listing; sync was stopped.");
      }
      out.push(...answer.files);
      pageToken = answer.nextPageToken;
      if (pageToken && pages.has(pageToken)) throw new Error("Google Drive repeated a listing page.");
      if (pageToken) pages.add(pageToken);
    } while (pageToken);
    return out;
  }

  // Changes are account-wide. Only use IDs to invalidate our own listings, never
  // import content or paths from the feed. A move invalidates both parents.
  async #refreshIndex(previous: FolderIndex): Promise<PreparedIndex | null> {
    const owners = new Map<string, string>();
    for (const [parent, entries] of previous.children) {
      for (const item of entries) owners.set(item.id, parent);
    }
    const dirty = new Set<string>();
    const visited = new Set<string>();
    let token = previous.token;
    for (;;) {
      if (visited.has(token)) throw new Error("Drive repeated a changes page. Sync stopped.");
      visited.add(token);
      const params = new URLSearchParams({
        pageToken: token, pageSize: "1000", spaces: "drive", includeRemoved: "true",
        fields: "nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(parents))",
      });
      let page: ChangePage;
      try {
        page = (await this.#req(API + "/changes?" + params.toString())).json as ChangePage;
      } catch (error) {
        if (error instanceof DriveError && (error.status === 400 || error.status === 410)) return null;
        throw error;
      }
      if (!Array.isArray(page?.changes)) throw new Error("Incomplete Drive changes. Sync stopped.");
      for (const change of page.changes) {
        if (change.changeType === "drive") continue;
        if (!change.fileId || (!change.removed && !change.file)) return null;
        const old = owners.get(change.fileId);
        if (old) dirty.add(old);
        if (previous.children.has(change.fileId)) dirty.add(change.fileId);
        for (const parent of change.file?.parents ?? []) {
          if (previous.children.has(parent)) dirty.add(parent);
        }
      }
      this.scanProgress?.({ phase: "changes", pages: visited.size });
      if (page.nextPageToken) {
        token = page.nextPageToken;
        continue;
      }
      if (!page.newStartPageToken) throw new Error("Drive did not finish the change list. Sync stopped.");
      if (!dirty.size && page.newStartPageToken === previous.token) return { ...previous, unchanged: true };
      for (const parent of dirty) previous.children.delete(parent);
      return { token: page.newStartPageToken, children: previous.children };
    }
  }

  async #prepareIndex(rootId: string, mode: string): Promise<PreparedIndex | null> {
    if (!this.index) return null;
    this.scanProgress?.({ phase: "changes", pages: 0 });
    const previous = await this.index.load(rootId, mode);
    if (previous) {
      const refreshed = await this.#refreshIndex(previous);
      if (refreshed) return refreshed;
    }
    // Capture the cursor BEFORE scanning so changes during a long scan are replayed.
    const response = await this.#req(API + "/changes/startPageToken?fields=startPageToken");
    const token = (response.json as { startPageToken?: string })?.startPageToken;
    if (!token) throw new Error("Drive did not return a change cursor. Sync stopped.");
    return { token, children: new Map() };
  }

  async listTree(rootId: string, vaultRoot = false, includeFile?: (name: string) => boolean, excludes?: ScanExcludes): Promise<RemoteTree> {
    if (!this.#rootId || (rootId !== this.#rootId && !this.#parents.has(rootId))) {
      throw new Error("The Drive item is outside this vault's sync folder.");
    }
    const kind = vaultRoot ? "vault" : includeFile ? "pair" : "settings";
    const mode = excludes ? JSON.stringify([kind, "excludes-v1", excludes.key]) : kind;
    const index = await this.#prepareIndex(rootId, mode);
    const snapshot = new Map<string, DriveItem[]>();
    const files = new Map<string, RemoteFile>();
    const folders = new Map<string, string>([["", rootId]]);
    const queue: [string, string][] = [["", rootId]];
    const seen = new Set([rootId]);
    const excludedNames = new Map<string, Set<string>>();
    let checked = 0, reused = 0;
    const report = () => this.scanProgress?.({ phase: "folders", checked, discovered: queue.length, reused });
    const visit = (prefix: string, id: string, children: DriveItem[]) => {
      const names = new Map<string, string>();
      const retained: DriveItem[] = [];
      for (const item of children) {
        // Hidden folders, native documents and shortcuts are outside note sync.
        if ((vaultRoot && !prefix && pathKey(item.name) === LOG_FOLDER) ||
          item.name.startsWith(".") ||
          (item.mimeType !== FOLDER_MIME && (item.mimeType.startsWith("application/vnd.google-apps.") ||
            (includeFile && !includeFile(item.name))))) continue;
        const path = prefix ? prefix + "/" + item.name : item.name;
        if (!safePathSegment(item.name)) {
          throw new Error(`Unsupported Drive name ${JSON.stringify(item.name)} in ${prefix || "the linked folder"}. Rename it in Drive and sync again.`);
        }
        if (seen.has(item.id)) {
          throw new Error(`Drive listed the same item twice at ${path}. Sync stopped. Try again once Drive finishes updating.`);
        }
        const key = pathKey(item.name);
        const previous = names.get(key);
        if (previous !== undefined) {
          throw new Error(`Conflicting Drive names in ${prefix || "the linked folder"}: "${previous}" and "${item.name}". Rename one in Drive and sync again.`);
        }
        names.set(key, item.name);
        seen.add(item.id);
        retained.push(item);
        const folder = item.mimeType === FOLDER_MIME;
        if (excludes && (folder ? excludes.subtree(path) : excludes.file(path))) {
          let blocked = excludedNames.get(id);
          if (!blocked) { blocked = new Set(); excludedNames.set(id, blocked); }
          blocked.add(key);
          continue;
        }
        this.#remember(item, id);
        this.#listed.set(item.id, item);
        if (folder) {
          folders.set(path, item.id);
          queue.push([path, item.id]);
        } else {
          files.set(path, item);
        }
      }
      snapshot.set(id, retained);
      checked++;
    };
    report();
    while (checked < queue.length) {
      // Drain in-flight reads on failure before allowing another sync to start.
      const batch = queue.slice(checked, checked + 4);
      const results = await Promise.allSettled(batch.map(async ([, id]) => {
        const cached = index?.children.get(id);
        if (cached) { reused++; return cached; }
        return this.#listChildren(id);
      }));
      for (const [i, result] of results.entries()) {
        if (result.status === "rejected") throw result.reason;
        visit(batch[i][0], batch[i][1], result.value);
      }
      report();
    }
    const warnings: string[] = [];
    if (index && this.index && !index.unchanged) {
      try {
        await this.index.save(rootId, mode, { token: index.token, children: snapshot });
      } catch {
        warnings.push("Could not save the Drive index. The next sync may take longer.");
      }
    }
    // Check a cached absence before deleting locally or creating a duplicate
    // while Drive is still reporting a previous upload.
    const verified = new Map<string, Set<string>>();
    const confirmMissing = async (path: string) => {
      let parent = rootId, prefix = "";
      for (const name of path.split("/")) {
        prefix = prefix ? prefix + "/" + name : name;
        const child = folders.get(prefix);
        if (child) { parent = child; continue; }
        if (excludedNames.get(parent)?.has(pathKey(name))) {
          throw new Error("An excluded Drive item occupies this path. Sync stopped.");
        }
        if (reused && index?.children.has(parent)) {
          let names = verified.get(parent);
          if (!names) {
            names = new Set((await this.#listChildren(parent)).map(item => pathKey(item.name)));
            verified.set(parent, names);
          }
          if (names.has(pathKey(name))) throw new Error("Drive already contains this path. Sync again.");
        }
        return;
      }
      throw new Error("A Drive folder occupies this path. Sync stopped.");
    };
    return { files, folders, warnings, confirmMissing };
  }

  async createFolder(name: string, parentId: string): Promise<string> {
    if (!safePathSegment(name)) throw new Error("Unsupported folder name.");
    return this.#createFolder(name, parentId);
  }

  async #createFolder(name: string, parentId: string): Promise<string> {
    await this.#member(parentId, true, "canAddChildren");
    const result = await this.#req(API + "/files?fields=id", {
      method: "POST", contentType: "application/json", retry: false,
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    const id = (result.json as RemoteFile).id;
    this.#rememberCreated(id, parentId);
    return id;
  }

  /** Hidden configuration and extra-pair directories are entered only by explicit callers. */
  async ensureChildFolder(parentId: string, name: string): Promise<string> {
    if (!safePathSegment(name.startsWith(".") ? name.slice(1) : name)) throw new Error("Unsupported folder name.");
    const matches = (await this.#listChildren(parentId)).filter((item) => pathKey(item.name) === pathKey(name));
    if (matches.length === 0) return this.#createFolder(name, parentId);
    if (matches.length !== 1 || matches[0].name !== name || matches[0].mimeType !== FOLDER_MIME) {
      throw new Error("Drive returned an ambiguous folder name. Sync was stopped.");
    }
    const folder = matches[0];
    this.#remember(folder, parentId);
    await this.#member(folder.id, true);
    return folder.id;
  }

  #remember(item: DriveItem, parent: string) {
    const known = this.#parents.get(item.id);
    if (!validDriveId(item.id) || item.id === this.#rootId || item.trashed !== false ||
      (known !== undefined && known !== parent) || item.parents?.length !== 1 || item.parents[0] !== parent) {
      throw new Error("Drive returned an item outside its expected parent.");
    }
    this.#parents.set(item.id, parent);
  }

  #rememberCreated(id: string, parentId: string) {
    if (!validDriveId(id) || id === this.#rootId || this.#parents.has(id)) {
      throw new Error("Google Drive returned an invalid new item ID.");
    }
    this.#parents.set(id, parentId);
  }

  async *downloadChunks(file: RemoteFile, onProgress?: ByteProgress, chunkSize?: number): AsyncGenerator<ArrayBuffer> {
    await this.#member(file.id, false, "canDownload");
    yield* downloadChunks((url, options) => this.#req(url, options), file, onProgress, chunkSize);
  }

  async uploadChunks(size: number, chunks: BinarySource, target: { name: string; parentId: string } | { id: string }, onProgress?: ByteProgress, chunkSize?: number): Promise<RemoteFile> {
    if ("id" in target) await this.#member(target.id, false, "canModifyContent");
    else {
      if (!safePathSegment(target.name)) throw new Error("Unsupported file name.");
      await this.#member(target.parentId, true, "canAddChildren");
    }
    const file = await uploadChunks((url, options) => this.#req(url, options), size, chunks, target, onProgress, chunkSize);
    if ("parentId" in target) this.#rememberCreated(file.id, target.parentId);
    return file;
  }

  getFile(id: string): Promise<RemoteFile> {
    return this.#member(id, false);
  }

  async download(id: string): Promise<ArrayBuffer> {
    await this.#member(id, false, "canDownload");
    return (await this.#req(API + "/files/" + encodedId(id) + "?alt=media")).arrayBuffer;
  }

  async createFile(name: string, parentId: string, data: ArrayBuffer): Promise<RemoteFile> {
    if (!safePathSegment(name)) throw new Error("Unsupported file name.");
    await this.#member(parentId, true, "canAddChildren");
    const boundary = "gsync-" + crypto.randomUUID();
    const enc = new TextEncoder();
    const head = enc.encode(
      "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
      JSON.stringify({ name, parents: [parentId] }) +
      "\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\n"
    );
    const tail = enc.encode("\r\n--" + boundary + "--");
    const body = new Uint8Array(head.length + data.byteLength + tail.length);
    body.set(head, 0);
    body.set(new Uint8Array(data), head.length);
    body.set(tail, head.length + data.byteLength);
    const result = await this.#req(UPLOAD + "/files?uploadType=multipart&fields=" + FIELDS, {
      method: "POST", contentType: "multipart/related; boundary=" + boundary, body: body.buffer, retry: false,
    });
    const file = result.json as RemoteFile;
    this.#rememberCreated(file.id, parentId);
    return file;
  }

  async updateFile(id: string, data: ArrayBuffer): Promise<RemoteFile> {
    await this.#member(id, false, "canModifyContent");
    return (await this.#req(UPLOAD + "/files/" + encodedId(id) + "?uploadType=media&fields=" + FIELDS, {
      method: "PATCH", contentType: "application/octet-stream", body: data,
    })).json as RemoteFile;
  }

  async trash(id: string): Promise<void> {
    await this.#member(id, false, "canTrash");
    await this.#req(API + "/files/" + encodedId(id), {
      method: "PATCH", contentType: "application/json", body: JSON.stringify({ trashed: true }),
    });
  }
}
