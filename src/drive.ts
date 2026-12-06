import { requestUrl, type RequestUrlResponse } from "obsidian";
import { downloadChunks, uploadChunks, type BinarySource, type ByteProgress } from "./drive-transfer";
import { DRIVE_FILE_FIELDS as FIELDS } from "./remote-metadata";

const ORIGIN = "https://www.googleapis.com";
const API = ORIGIN + "/drive/v3";
const UPLOAD = ORIGIN + "/upload/drive/v3";
const ROOT_MARKER = "gsyncPapaoVault";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
const ITEM_FIELDS = FIELDS + ",parents,trashed,ownedByMe,shared,isAppAuthorized,appProperties";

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

interface DriveItem extends RemoteFile {
  parents?: string[];
  trashed?: boolean;
  shared?: boolean;
  ownedByMe?: boolean;
  isAppAuthorized?: boolean;
  appProperties?: Record<string, string>;
}

export interface RemoteTree {
  files: Map<string, RemoteFile>;
  folders: Map<string, string>;
  warnings: string[];
}

interface FileList {
  files: DriveItem[];
  nextPageToken?: string;
  incompleteSearch?: boolean;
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

function assertPrivateAppItem(item: DriveItem) {
  if (item.isAppAuthorized !== true || item.ownedByMe !== true || item.shared !== false || item.trashed !== false) {
    throw new Error("The Drive item must be private, owned by you, and accessible to this OAuth project.");
  }
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

export class DriveClient {
  #rootId = "";
  #parents = new Map<string, string>();

  constructor(private getToken: () => Promise<string>) {}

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
      if (result.status >= 400) throw new Error("Google Drive request failed (" + result.status + ").");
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
    const result = await this.#req(API + "/files/" + encodedId(id) + "?fields=" + ITEM_FIELDS);
    const item = result.json as DriveItem;
    if (item?.id !== id) throw new Error("Google Drive returned a different item.");
    assertPrivateAppItem(item);
    return item;
  }

  async createVaultFolder(name: string): Promise<string> {
    if (!safePathSegment(name)) throw new Error("Enter a portable, nonempty folder name.");
    const result = await this.#req(API + "/files?fields=id", {
      method: "POST", contentType: "application/json", retry: false,
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, appProperties: { [ROOT_MARKER]: "1" } }),
    });
    const body = result.json as { id?: unknown } | null;
    const id = body?.id;
    if (typeof id !== "string" || !validDriveId(id)) throw new Error("Google Drive did not return a folder ID.");
    return id;
  }

  async openVaultFolder(id: string): Promise<DriveItem> {
    this.#rootId = "";
    this.#parents.clear();
    const folder = await this.#metadata(id);
    this.#assertRoot(folder);
    this.#rootId = id;
    return folder;
  }

  #assertRoot(folder: DriveItem) {
    if (folder.mimeType !== FOLDER_MIME || folder.appProperties?.[ROOT_MARKER] !== "1") {
      throw new Error("Use a private vault folder created by GSync Papão Mode with this OAuth project.");
    }
  }

  /** Check live parent metadata against the tree discovered from the pinned root. */
  async #member(id: string, folder: boolean): Promise<DriveItem> {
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
      current = await this.#metadata(expected);
      if (current.mimeType !== FOLDER_MIME) throw new Error("A Drive parent is no longer a folder.");
    }
    this.#assertRoot(current);
    return item;
  }

  async #listChildren(folderId: string): Promise<DriveItem[]> {
    await this.#member(folderId, true);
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

  async listTree(rootId: string): Promise<RemoteTree> {
    const files = new Map<string, RemoteFile>();
    const folders = new Map<string, string>([["", rootId]]);
    const queue: [string, string][] = [["", rootId]];
    const seen = new Set([rootId]);
    for (const [prefix, id] of queue) {
      const names = new Set<string>();
      for (const item of await this.#listChildren(id)) {
        // Hidden folders, native documents and shortcuts are outside note sync.
        if (item.name.startsWith(".") ||
          (item.mimeType !== FOLDER_MIME && item.mimeType.startsWith("application/vnd.google-apps."))) continue;
        assertPrivateAppItem(item);
        const key = pathKey(item.name);
        if (!safePathSegment(item.name) || names.has(key) || seen.has(item.id)) {
          throw new Error("Drive returned an unsupported or ambiguous vault path. Sync was stopped.");
        }
        names.add(key);
        seen.add(item.id);
        this.#remember(item, id);
        const path = prefix ? prefix + "/" + item.name : item.name;
        if (item.mimeType === FOLDER_MIME) {
          folders.set(path, item.id);
          queue.push([path, item.id]);
        } else {
          files.set(path, item);
        }
      }
    }
    return { files, folders, warnings: [] };
  }

  async createFolder(name: string, parentId: string): Promise<string> {
    if (!safePathSegment(name)) throw new Error("Unsupported folder name.");
    return this.#createFolder(name, parentId);
  }

  async #createFolder(name: string, parentId: string): Promise<string> {
    await this.#member(parentId, true);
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
    assertPrivateAppItem(item);
    const known = this.#parents.get(item.id);
    if (!validDriveId(item.id) || item.id === this.#rootId ||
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
    await this.#member(file.id, false);
    yield* downloadChunks((url, options) => this.#req(url, options), file, onProgress, chunkSize);
  }

  async uploadChunks(size: number, chunks: BinarySource, target: { name: string; parentId: string } | { id: string }, onProgress?: ByteProgress, chunkSize?: number): Promise<RemoteFile> {
    if ("id" in target) await this.#member(target.id, false);
    else {
      if (!safePathSegment(target.name)) throw new Error("Unsupported file name.");
      await this.#member(target.parentId, true);
    }
    const file = await uploadChunks((url, options) => this.#req(url, options), size, chunks, target, onProgress, chunkSize);
    if ("parentId" in target) this.#rememberCreated(file.id, target.parentId);
    return file;
  }

  getFile(id: string): Promise<RemoteFile> {
    return this.#member(id, false);
  }

  async download(id: string): Promise<ArrayBuffer> {
    await this.#member(id, false);
    return (await this.#req(API + "/files/" + encodedId(id) + "?alt=media")).arrayBuffer;
  }

  async createFile(name: string, parentId: string, data: ArrayBuffer): Promise<RemoteFile> {
    if (!safePathSegment(name)) throw new Error("Unsupported file name.");
    await this.#member(parentId, true);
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
    await this.#member(id, false);
    return (await this.#req(UPLOAD + "/files/" + encodedId(id) + "?uploadType=media&fields=" + FIELDS, {
      method: "PATCH", contentType: "application/octet-stream", body: data,
    })).json as RemoteFile;
  }

  async trash(id: string): Promise<void> {
    await this.#member(id, false);
    await this.#req(API + "/files/" + encodedId(id), {
      method: "PATCH", contentType: "application/json", body: JSON.stringify({ trashed: true }),
    });
  }
}
