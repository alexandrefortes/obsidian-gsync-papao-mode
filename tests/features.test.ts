import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Notice, Platform, TFile } from 'obsidian';
import { SCOPE } from '../src/auth';
import { FOLDER_MIME } from '../src/drive';
import GSyncPlugin from '../src/main';
import { safeSettings, type FolderPair } from '../src/settings';
import { fileTypeFilter } from '../src/file-types';
import { runSync, SyncState } from '../src/sync';
import { configCategory, DEFAULT_CONFIG_SYNC, mergePluginLists, localPlugins, runConfigSync } from '../src/config-sync';

// These tests cover the desktop/iOS code path; Android transfers are covered in transfer.test.ts.
(Platform as { isAndroidApp: boolean }).isAndroidApp = false;

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | ArrayBuffer) => new TextDecoder().decode(b);

/** In-memory vault with a config folder. */
function fakeVault(initial: Record<string, string>) {
  let clock = 1000;
  const data = new Map<string, { bytes: Uint8Array; mtime: number }>();
  const folders = new Set<string>();
  const put = (p: string, bytes: Uint8Array) => data.set(p, { bytes, mtime: ++clock });
  for (const [k, v] of Object.entries(initial)) put(k, enc(v));
  const stat = (p: string) => {
    const f = data.get(p);
    return f ? { type: 'file' as const, mtime: f.mtime, size: f.bytes.length, ctime: 0 } : null;
  };
  const tfile = (p: string) => Object.assign(new TFile(), { path: p, stat: stat(p) });
  const isFolder = (p: string) => folders.has(p) || [...data.keys()].some((k) => k.startsWith(p + '/'));
  const adapter = {
    stat: async (p: string) => stat(p),
    exists: async (p: string) => data.has(p) || isFolder(p),
    copy: async (a: string, b: string) => { put(b, data.get(a)!.bytes.slice()); },
    readBinary: async (p: string) => data.get(p)!.bytes.slice().buffer,
    read: async (p: string) => dec(data.get(p)!.bytes),
    writeBinary: async (p: string, b: ArrayBuffer) => { put(p, new Uint8Array(b.slice(0))); },
    remove: async (p: string) => { data.delete(p); },
    mkdir: async () => {},
    list: async (dir: string) => {
      const files = new Set<string>(), folders = new Set<string>();
      for (const k of data.keys()) {
        if (!k.startsWith(dir + '/')) continue;
        const rest = k.slice(dir.length + 1).split('/');
        if (rest.length === 1) files.add(k);
        else folders.add(`${dir}/${rest[0]}`);
      }
      return { files: [...files], folders: [...folders] };
    },
  };
  const vault = {
    configDir: '.obsidian',
    adapter,
    getFiles: () => [...data.keys()].filter((k) => !k.startsWith('.obsidian/')).map(tfile),
    getAbstractFileByPath: (p: string) => (data.has(p) ? tfile(p) : isFolder(p) ? {} : null),
    create: async (p: string, content: string) => {
      if (data.has(p) || data.has(p.split('/')[0])) throw new Error('Path occupied');
      put(p, enc(content));
      return tfile(p);
    },
    readBinary: async (f: { path: string }) => adapter.readBinary(f.path),
    modifyBinary: async (f: { path: string }, b: ArrayBuffer) => adapter.writeBinary(f.path, b),
    createBinary: async (p: string, b: ArrayBuffer) => adapter.writeBinary(p, b),
    createFolder: async (p: string) => {
      assert.ok(!isFolder(p) && !data.has(p), 'folder creation must not overwrite anything');
      folders.add(p);
    },
  };
  const app = { vault, fileManager: { trashFile: async (f: { path: string }) => { data.delete(f.path); } } };
  const text = (p: string) => (data.has(p) ? dec(data.get(p)!.bytes) : undefined);
  return { app, data, folders, text, put: (p: string, s: string) => put(p, enc(s)) };
}

/** In-memory Drive. Folder ids are their full paths; files live at full paths. */
function fakeDrive(initial: Record<string, string>) {
  let n = 0;
  const files = new Map<string, { id: string; bytes: Uint8Array; v: number }>();
  for (const [k, v] of Object.entries(initial)) files.set(k, { id: `f${++n}`, bytes: enc(v), v: 1 });
  const calls = { uploads: [] as string[], trashed: [] as string[] };
  const meta = (path: string) => {
    const f = files.get(path)!;
    return { id: f.id, name: path.split('/').pop()!, mimeType: 'text/plain', md5Checksum: `${f.id}v${f.v}`, modifiedTime: '', size: String(f.bytes.length) };
  };
  const byId = (id: string) => [...files.entries()].find(([, f]) => f.id === id)!;
  const drive = {
    resetCache: () => {},
    ensureFolderPath: async (p: string) => p,
    ensureChildFolder: async (parent: string, name: string) => `${parent}/${name}`,
    createFolder: async (name: string, parent: string) => `${parent}/${name}`,
    folderAccess: async () => ({ canEdit: true, inSharedDrive: false, canShare: true }),
    listTree: async (root: string) => {
      const out = new Map<string, ReturnType<typeof meta>>();
      const folders = new Map<string, string>([['', root]]);
      for (const path of files.keys()) {
        if (!path.startsWith(root + '/')) continue;
        const rel = path.slice(root.length + 1);
        if (rel.split('/').some((s) => s.startsWith('.'))) continue; // like the real client
        out.set(rel, meta(path));
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i++) folders.set(parts.slice(0, i).join('/'), `${root}/${parts.slice(0, i).join('/')}`);
      }
      return { files: out, folders, warnings: [] };
    },
    download: async (id: string) => byId(id)[1].bytes.slice().buffer,
    getFile: async (id: string) => meta(byId(id)[0]),
    createFile: async (name: string, parent: string, data: ArrayBuffer) => {
      const path = `${parent}/${name}`;
      files.set(path, { id: `f${++n}`, bytes: new Uint8Array(data.slice(0)), v: 1 });
      calls.uploads.push(path);
      return meta(path);
    },
    updateFile: async (id: string, data: ArrayBuffer) => {
      const [path, f] = byId(id);
      f.bytes = new Uint8Array(data.slice(0));
      f.v++;
      calls.uploads.push(path);
      return meta(path);
    },
    trash: async (id: string) => {
      const [path] = byId(id);
      files.delete(path);
      calls.trashed.push(path);
    },
  };
  const text = (p: string) => (files.has(p) ? dec(files.get(p)!.bytes) : undefined);
  const edit = (p: string, s: string) => { const f = files.get(p)!; f.bytes = enc(s); f.v++; };
  return { drive, files, calls, text, edit };
}

const settings = { remoteFolder: 'Notes', maxFileSizeMB: 0, excludes: '', propagateDeletes: true, transferChunkSizeMiB: 16 } as any;
const hooks = { checkpoint: async () => {}, progress: () => {} };

test('the four file types default on and persist independently in existing vaults', () => {
  const enabled = safeSettings({}).fileTypes;
  assert.deepEqual(enabled, { markdown: true, audio: true, video: true, image: true });
  const examples = { markdown: 'Notes/x.MD', audio: 'm.OpUs', video: 'x.MP4', image: 'a.b.WEBP' };
  for (const [key, file] of Object.entries(examples)) {
    assert.ok(fileTypeFilter(enabled)(file));
    const saved = safeSettings({ fileTypes: { ...enabled, [key]: false } });
    const allow = fileTypeFilter(safeSettings(JSON.parse(JSON.stringify(saved))).fileTypes);
    for (const [other, path] of Object.entries(examples)) assert.equal(allow(path), key !== other);
  }
  for (const name of ['a.pdf','a.txt','a.canvas','a.base','a.json','a.bin','a.md.exe','README','.md','a.md/noext']) {
    assert.equal(fileTypeFilter(enabled)(name), false, name);
  }
});

test('the filter protects ignored files and old history even with deletion sync on', async () => {
  const v = fakeVault({ 'local.png': 'L', 'file.txt': 'T', 'note.md': 'N' });
  const d = fakeDrive({ 'Notes/remote.JPG': 'R', 'Notes/a.pdf': 'P', 'Notes/video.mp4': 'V' });
  const scope = { localPrefix: '', remoteRootId: 'Notes', otherPrefixes: [], readOnly: false };
  const state: SyncState = {};
  await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  assert.equal(v.text('remote.JPG'), 'R');
  assert.equal(d.text('Notes/local.png'), 'L');
  assert.equal(v.text('a.pdf'), undefined);
  assert.equal(d.text('Notes/file.txt'), undefined);
  v.data.delete('remote.JPG');
  d.files.delete('Notes/local.png');
  d.calls.uploads.length = 0;
  const disabled = { ...settings, fileTypes: { ...safeSettings().fileTypes, image: false } };
  const result = await runSync(v.app as any, d.drive as any, disabled, state, hooks, scope);
  assert.deepEqual(result.errors, []);
  assert.equal(v.text('local.png'), 'L');
  assert.equal(d.text('Notes/remote.JPG'), 'R');
  assert.deepEqual(d.calls.trashed, []);
  assert.deepEqual(d.calls.uploads, []);
  assert.equal(v.text('remote.JPG'), undefined);
  assert.equal(d.text('Notes/local.png'), undefined);
});

test('extra pairs use the same allowlist and keep hidden folders and user exclusions out', async () => {
  const v = fakeVault({ 'Work/voice.M4A': 'A', 'Work/doc.pdf': 'P', 'Work/.agents/SKILL.md': 'private',
    'Work/.codex/test.md': 'private', 'Work/.claude/test.md': 'private', 'Work/ignored.md': 'ignored' });
  const d = fakeDrive({ 'Other/clip.MOV': 'V', 'Other/archive.zip': 'X', 'Other/img.png': 'I' });
  const scope = { localPrefix: 'Work', remoteRootId: 'Other', otherPrefixes: [], readOnly: false };
  const result = await runSync(v.app as any, d.drive as any, { ...settings, excludes: 'ignored.md\n*.png' }, {}, hooks, scope);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(d.calls.uploads, ['Other/voice.M4A']);
  assert.equal(v.text('Work/clip.MOV'), 'V');
  assert.equal(v.text('Work/img.png'), undefined);
  assert.equal(v.text('Work/archive.zip'), undefined);
});

// ---- folder pairs ----------------------------------------------------------

function linkedPairFixture(initial: Record<string, string>, pairs: FolderPair[]) {
  const local = fakeVault(initial);
  const binding = { id: 'mainFolder', clientId: 'client', accountId: 'account' };
  const storage = new Map([
    ['gsync-papao-client-secret', 'fixture-secret'],
    ['gsync-papao-drive-grant', JSON.stringify({ ...binding, scope: SCOPE, refreshToken: 'fixture-token' })],
  ]);
  const app = {
    ...local.app,
    fixtureData: {
      version: 1, settings: { clientId: binding.clientId, folder: binding, pairs, propagateDeletes: true },
      historyKey: JSON.stringify([binding.id, binding.clientId, binding.accountId, SCOPE]),
      state: { 'Work/old.md': { remoteId: 'previously-synced' } } as Record<string, unknown>,
    },
    workspace: { onLayoutReady: () => {} },
    secretStorage: { getSecret: (id: string) => storage.get(id) ?? null, setSecret: (id: string, value: string) => storage.set(id, value) },
  };
  const items = new Map();
  const contents = new Map<string, string>();
  const uploads: string[] = [];
  const listed: string[] = [];
  const addFolder = (id: string, name: string, parent?: string) => items.set(id, {
    id, name, mimeType: FOLDER_MIME, parents: parent ? [parent] : [], trashed: false, ownedByMe: true,
    capabilities: { canListChildren: true, canAddChildren: true },
  });
  const addFile = (id: string, name: string, parent: string, text: string) => {
    contents.set(id, text);
    const file = {
      id, name, mimeType: 'text/markdown', modifiedTime: '2026-12-06T00:00:00Z', parents: [parent], trashed: false,
      capabilities: { canDownload: true, canModifyContent: true, canTrash: true },
    };
    items.set(id, file);
    return file;
  };
  addFolder('myDriveRoot', 'My Drive');
  addFolder(binding.id, 'Vault', 'myDriveRoot');
  const respond = (json: unknown, arrayBuffer = new ArrayBuffer(0)) => ({ status: 200, json, arrayBuffer, headers: {} });
  (globalThis as any).requestUrlMock = async ({ url, method, body }: { url: string; method: string; body: ArrayBuffer }) => {
    const target = new URL(url);
    if (target.origin === 'https://oauth2.googleapis.com') return respond({ access_token: 'access', expires_in: 3600 });
    if (target.pathname.endsWith('/about')) return respond({ user: { permissionId: binding.accountId } });
    if (target.searchParams.has('q')) {
      const parent = target.searchParams.get('q')!.split("'")[1];
      listed.push(parent);
      return respond({ files: [...items.values()].filter((item) => item.parents.includes(parent)) });
    }
    if (method === 'POST' && target.pathname.startsWith('/upload/')) {
      const [, payload] = dec(body).split('\r\n\r\n');
      const file = JSON.parse(payload.split('\r\n')[0]);
      uploads.push(file.parents[0] + '/' + file.name);
      return respond(addFile('upload-' + uploads.length, file.name, file.parents[0], 'uploaded'));
    }
    assert.equal(method, 'GET', 'the first sync must not delete an old destination');
    const id = target.pathname.split('/').pop()!;
    if (target.searchParams.get('alt') === 'media') return respond({}, enc(contents.get(id)!).buffer);
    return respond(items.get(id));
  };
  const plugin = new (GSyncPlugin as any)(app) as GSyncPlugin;
  return { app, local, plugin, addFolder, addFile, uploads, listed, items };
}

test('delayed upload events cannot trash a local note or duplicate it, and a later deletion syncs', async () => {
  const f = linkedPairFixture({ 'Local.md': 'keep me' }, []);
  Object.assign(f.plugin, { manifest: { dir: '.obsidian/plugins/gsync-papao-mode' } });
  Object.assign(f.app.vault.adapter, { write: async (p: string, text: string) => f.local.put(p, text) });
  const request = (globalThis as any).requestUrlMock;
  let changes: unknown[] = [];
  (globalThis as any).requestUrlMock = (opts: { url: string }) => {
    const path = new URL(opts.url).pathname;
    if (path.endsWith('/changes/startPageToken')) return { status: 200, json: { startPageToken: 'A' } };
    if (path.endsWith('/changes')) return { status: 200, json: { changes, newStartPageToken: 'B' } };
    return request(opts);
  };
  await f.plugin.onload();
  try {
    await f.plugin.sync(false);
    await f.plugin.sync(false);
    assert.equal(f.local.text('Local.md'), 'keep me');
    f.plugin.settings.propagateDeletes = false;
    await f.plugin.sync(false);
    assert.deepEqual(f.uploads, ['mainFolder/Local.md']);
    changes = [{ fileId: 'upload-1', file: { parents: ['mainFolder'] } }];
    await f.plugin.sync(false);
    assert.equal(f.local.text('Local.md'), 'keep me');
    f.plugin.settings.propagateDeletes = true;
    f.items.delete('upload-1');
    changes = [{ fileId: 'upload-1', removed: true }];
    await f.plugin.sync(false);
    assert.equal(f.local.text('Local.md'), undefined);
  } finally { f.plugin.onunload(); }
});

test('plugin reuses the local index after restart and rebuilds on filter and history changes', async () => {
  const f = linkedPairFixture({}, []);
  const manifest = { dir: '.obsidian/plugins/gsync-papao-mode' };
  Object.assign(f.app.vault.adapter, { write: async (p: string, text: string) => f.local.put(p, text) });
  const request = (globalThis as any).requestUrlMock;
  let starts = 0, reads = 0;
  (globalThis as any).requestUrlMock = (opts: { url: string }) => {
    const path = new URL(opts.url).pathname;
    if (path.endsWith('/changes/startPageToken')) {
      starts++;
      return { status: 200, json: { startPageToken: 'A' } };
    }
    if (path.endsWith('/changes')) {
      reads++;
      return { status: 200, json: { changes: [], newStartPageToken: 'B' } };
    }
    return request(opts);
  };
  Object.assign(f.plugin, { manifest });
  f.addFile('note', 'One.md', 'mainFolder', 'first');
  await f.plugin.onload();
  try { await f.plugin.sync(false); } finally { f.plugin.onunload(); }
  assert.equal(f.local.text('One.md'), 'first');
  const next = new (GSyncPlugin as any)(f.app) as GSyncPlugin;
  Object.assign(next, { manifest });
  await next.onload();
  try {
    await next.sync(false);
    assert.deepEqual(f.listed, ['mainFolder']);
    assert.equal(reads, 1);
    next.settings.fileTypes.markdown = false;
    await next.sync(false);
    await next.resetHistory();
    await next.sync(false);
    assert.equal(starts, 3);
    assert.deepEqual(f.listed, ['mainFolder', 'mainFolder', 'mainFolder']);
    assert.equal(f.local.text('One.md'), 'first');
    assert.deepEqual(f.uploads, []);
    assert.ok(![...f.local.data.keys()].some(p => p.startsWith('gsync-log/')));
  } finally { next.onunload(); }
});

test('Exclude prunes Drive subtrees on cold and incremental scans and relists after rules change', async () => {
  const f = linkedPairFixture({}, []);
  Object.assign(f.plugin, { manifest: { dir: '.obsidian/plugins/gsync-papao-mode' } });
  Object.assign(f.app.vault.adapter, { write: async (p: string, text: string) => f.local.put(p, text) });
  f.app.fixtureData.settings = { ...f.app.fixtureData.settings, excludes: 'anexos/\nProjetos/Arquivo/\nThumbs.md\n*.png' } as any;
  f.addFolder('attachments', 'anexos', 'mainFolder');
  f.addFolder('deep', 'Fotos', 'attachments');
  f.addFolder('projects', 'Projetos', 'mainFolder');
  f.addFolder('archive', 'Arquivo', 'projects');
  f.addFile('private', 'Nota.md', 'deep', 'attachments');
  f.addFile('archived', 'Antiga.md', 'archive', 'archive');
  f.addFile('visible', 'Aberta.md', 'projects', 'visible');
  f.addFile('exact', 'Thumbs.md', 'projects', 'ignored by name');
  f.addFile('extension', 'Imagem.PNG', 'projects', 'ignored by extension');
  const request = (globalThis as any).requestUrlMock;
  let changes: unknown[] = [];
  let changesReads = 0;
  (globalThis as any).requestUrlMock = (opts: { url: string }) => {
    const path = new URL(opts.url).pathname;
    if (path.endsWith('/changes/startPageToken')) return { status: 200, json: { startPageToken: 'A' } };
    if (path.endsWith('/changes')) {
      changesReads++;
      return { status: 200, json: { changes, newStartPageToken: 'A' } };
    }
    return request(opts);
  };
  await f.plugin.onload();
  try {
    await f.plugin.sync(false);
    assert.deepEqual(f.listed.splice(0), ['mainFolder', 'projects']);
    assert.equal(f.local.text('Projetos/Aberta.md'), 'visible');
    assert.equal(f.local.text('Projetos/Thumbs.md'), undefined);
    assert.equal(f.local.text('Projetos/Imagem.PNG'), undefined);
    assert.equal(f.local.text('anexos/Fotos/Nota.md'), undefined);
    assert.equal(f.local.text('Projetos/Arquivo/Antiga.md'), undefined);
    await f.plugin.sync(false);
    assert.equal(changesReads, 1);
    assert.deepEqual(f.listed.splice(0), []);
    changes = [{ fileId: 'private', file: { parents: ['deep'] } }, { fileId: 'archive', file: { parents: ['projects'] } }];
    await f.plugin.sync(false);
    assert.deepEqual(f.listed.splice(0), ['projects']);
    changes = [];
    f.plugin.settings.excludes = 'Projetos/Arquivo/\nThumbs.md\n*.png';
    await f.plugin.sync(false);
    assert.deepEqual(f.listed.splice(0), ['mainFolder', 'attachments', 'projects', 'deep']);
    assert.equal(f.local.text('anexos/Fotos/Nota.md'), 'attachments');
    assert.equal(f.local.text('Projetos/Arquivo/Antiga.md'), undefined);
    f.plugin.settings.excludes = 'anexos/\n' + f.plugin.settings.excludes;
    await f.plugin.sync(false);
    assert.deepEqual(f.listed.splice(0), ['mainFolder', 'projects']);
    assert.equal(f.local.text('anexos/Fotos/Nota.md'), 'attachments');
    assert.deepEqual(f.uploads, []);
  } finally { f.plugin.onunload(); }
});

test('extra pair pruning uses vault paths and skips excluded pair roots', async () => {
  const f = linkedPairFixture({}, [
    { id: '00000000-0000-4000-8000-000000000001', local: 'Projetos', remote: 'pairRoot', remoteById: true },
    { id: '00000000-0000-4000-8000-000000000002', local: 'anexos', remote: 'pairIgnored', remoteById: true },
  ]);
  f.app.fixtureData.settings = { ...f.app.fixtureData.settings, excludes: 'Projetos/Arquivo/\nanexos/\nname.md\n*.png\nLabels' } as any;
  f.addFolder('pairRoot', 'Remote work', 'myDriveRoot');
  f.addFolder('pairIgnored', 'Remote attachments', 'myDriveRoot');
  f.addFolder('archive', 'Arquivo', 'pairRoot');
  f.addFolder('labels', 'Labels', 'pairRoot');
  f.addFolder('media', 'Media.png', 'pairRoot');
  f.addFile('archived', 'Note.md', 'archive', 'excluded');
  f.addFile('named', 'name.md', 'pairRoot', 'ignored');
  f.addFile('visible', 'Visible.md', 'pairRoot', 'ok');
  f.addFile('label', 'Label.md', 'labels', 'basename rule does not exclude descendants');
  f.addFile('asset', 'Asset.md', 'media', 'extension rule does not exclude descendants');
  await f.plugin.onload();
  try {
    await f.plugin.sync(false);
    assert.deepEqual(f.listed, ['mainFolder', 'pairRoot', 'labels', 'media']);
    assert.equal(f.local.text('Projetos/Visible.md'), 'ok');
    assert.equal(f.local.text('Projetos/Arquivo/Note.md'), undefined);
    assert.equal(f.local.text('Projetos/name.md'), undefined);
    assert.ok(f.local.text('Projetos/Labels/Label.md'));
    assert.ok(f.local.text('Projetos/Media.png/Asset.md'));
  } finally { f.plugin.onunload(); }
});

test('excluding a previously synced subtree protects missing files and leaves history intact in both directions', async () => {
  const v = fakeVault({ 'anexos/Local.md': 'keep local' });
  const d = fakeDrive({ 'Notes/anexos/Remote.md': 'keep remote' });
  const scope = { localPrefix: '', remoteRootId: 'Notes', otherPrefixes: [], readOnly: false };
  const state: SyncState = {
    'anexos/Local.md': { remoteId: 'missing', remoteRev: '1', localMtime: v.data.get('anexos/Local.md')!.mtime, localSize: 10 },
    'anexos/Remote.md': { remoteId: 'f1', remoteRev: 'f1v1', localMtime: 0, localSize: 11 },
    'anexos/etc/Gone.md': { remoteId: 'gone', remoteRev: '1', localMtime: 0, localSize: 1 },
  };
  const before = structuredClone(state);
  const res = await runSync(v.app as any, d.drive as any, { ...settings, excludes: 'anexos/' }, state, hooks, scope);
  assert.deepEqual(res.errors, []);
  assert.equal(res.deletedLocal + res.deletedRemote, 0);
  assert.equal(v.text('anexos/Local.md'), 'keep local');
  assert.equal(d.text('Notes/anexos/Remote.md'), 'keep remote');
  assert.deepEqual(state, before);
});

test('ignored Drive duplicates and invalid file names do not block supported files', async () => {
  const f = linkedPairFixture({}, []);
  f.addFile('a', 'Report.pdf', 'mainFolder', 'A');
  f.addFile('b', 'Report.pdf', 'mainFolder', 'B');
  f.addFile('bad', 'bad?.txt', 'mainFolder', 'C');
  f.addFile('note', 'Note.md', 'mainFolder', 'D');
  f.addFolder('hidden', '.agents', 'mainFolder');
  f.addFile('skill', 'SKILL.md', 'hidden', 'private');
  await f.plugin.onload();
  try {
    await f.plugin.sync(false);
    assert.deepEqual([...f.local.data.keys()], ['Note.md']);
    assert.deepEqual(f.listed, ['mainFolder']);
  } finally { f.plugin.onunload(); }
});

test('failed sync creates a local Markdown report with the conflicting Drive path and no credentials', async () => {
  const f = linkedPairFixture({}, []);
  f.addFolder('reports', 'Reports', 'mainFolder');
  f.addFile('a', 'Note.md', 'reports', 'private contents');
  f.addFile('b', 'note.md', 'reports', 'other contents');
  await f.plugin.onload();
  try {
    await f.plugin.sync(false);
    const paths = [...f.local.data.keys()];
    assert.equal(paths.length, 1);
    assert.match(paths[0], /^gsync-log\/sync-[\dTZ-]+\.md$/);
    const report = f.local.text(paths[0])!;
    assert.match(report, /Conflicting Drive names in Reports: "Note.md" and "note.md"/);
    assert.doesNotMatch(report, /fixture-secret|fixture-token|private contents|other contents/);
    assert.deepEqual(f.uploads, []);
    assert.equal((f.app.fixtureData as any).syncInProgress, false);
  } finally { f.plugin.onunload(); }
});

test('automatic sync logs every pair error and keeps reports out of subsequent syncs', async () => {
  const pairs = ['gsync-log', 'GSYNC-LOG/sub', 'Bad/'].map((local, i) => ({
    local, id: '00000000-0000-4000-8000-00000000000' + i, remote: 'other', remoteById: true,
  }));
  const f = linkedPairFixture({}, pairs);
  f.addFolder('log', 'gsync-log', 'mainFolder');
  f.addFile('badName', 'bad?.md', 'log', 'remote log');
  await f.plugin.onload();
  try {
    await f.plugin.sync(true);
    const [path] = [...f.local.data.keys()];
    assert.match(f.local.text(path)!, /errors \(3\)/);
    assert.equal(f.local.text(path)!.match(/Invalid or overlapping/g)?.length, 3);
    f.plugin.settings.pairs = [];
    await f.plugin.sync(true);
    assert.deepEqual(f.listed, ['mainFolder', 'mainFolder']);
    assert.deepEqual(f.uploads, []);
    assert.deepEqual([...f.local.data.keys()], [path]);
  } finally { f.plugin.onunload(); }
});

test('reports redact OAuth data and a write failure leaves sync available', async () => {
  const f = linkedPairFixture({}, []);
  await f.plugin.onload();
  const originalRequest = (globalThis as any).requestUrlMock;
  try {
    (globalThis as any).requestUrlMock = async () => {
      throw new Error('fixture-secret fixture-token Bearer abc123 https://example.org/?code=bad client_secret=xyz\n![[embed]]');
    };
    await f.plugin.sync(false);
    const [path] = [...f.local.data.keys()];
    assert.doesNotMatch(f.local.text(path)!, /fixture-secret|fixture-token|abc123|example.org|code=bad|xyz|\n!\[\[/);
    assert.ok((Notice as any).lastMessage.includes(path));
    assert.doesNotMatch((Notice as any).lastMessage, /fixture-secret|fixture-token|abc123|example.org|code=bad|xyz/);
    f.app.vault.create = async () => { throw new Error('disk full'); };
    await f.plugin.sync(true);
    assert.match((Notice as any).lastMessage, /Could not save the error report/);
    (globalThis as any).requestUrlMock = originalRequest;
    await f.plugin.sync(false);
    assert.deepEqual(f.listed, ['mainFolder']);
    assert.deepEqual([...f.local.data.keys()], [path]);
  } finally {
    (globalThis as any).requestUrlMock = originalRequest;
    f.plugin.onunload();
  }
});

test('configured pairs can sync a separate Drive folder alongside existing relative pairs', async () => {
  const legacy = { id: '00000000-0000-4000-8000-000000000001', local: 'Archive', remote: 'Saved' };
  const fixture = linkedPairFixture({ 'Main.md': 'main', 'Work/Upload.md': 'work', 'Archive/Old.md': 'old' }, [legacy]);
  fixture.addFolder('external', 'Projects', 'myDriveRoot');
  fixture.addFolder('managedPairs', '.gsync-papao-pairs', 'mainFolder');
  fixture.addFolder('managedArchive', 'Saved', 'managedPairs');
  fixture.addFile('externalNote', 'From Drive.md', 'external', 'remote');
  await fixture.plugin.onload();
  try {
    await fixture.plugin.addPair();
    const pair = fixture.plugin.settings.pairs[1];
    assert.equal(pair.remoteById, true);
    await fixture.plugin.editPair(pair, { local: 'Work', remote: 'external' });
    assert.equal(fixture.app.fixtureData.state['Work/old.md'], undefined);
    await fixture.plugin.sync(true);
    assert.deepEqual(fixture.uploads.sort(), ['external/Upload.md', 'mainFolder/Main.md', 'managedArchive/Old.md']);
    assert.equal(fixture.local.text('Work/From Drive.md'), 'remote');
    assert.equal(fixture.local.text('From Drive.md'), undefined);
    assert.equal(fixture.app.fixtureData.settings.pairs[0].remoteById, false);
    assert.equal(fixture.app.fixtureData.settings.pairs[1].remoteById, true);
    await fixture.plugin.editPair(pair, { remoteById: false });
    assert.equal(pair.remote, '', 'changing destination type requires a fresh destination');
  } finally {
    fixture.plugin.onunload();
  }
});

test('external pairs with overlapping Drive trees are skipped while disjoint pairs still sync', async () => {
  const pairs = [
    ['Same', 'mainFolder'], ['Nested', 'mainChild'], ['Outer', 'outer'], ['Inner', 'inner'], ['Solo', 'solo'],
  ].map(([local, remote], i) => ({ id: '00000000-0000-4000-8000-00000000000' + i, local, remote, remoteById: true }));
  const files = Object.fromEntries(pairs.map(({ local }) => [local + '/Note.md', local]));
  const fixture = linkedPairFixture(files, pairs);
  fixture.addFolder('mainChild', 'Child', 'mainFolder');
  fixture.addFolder('outer', 'Outer', 'myDriveRoot');
  fixture.addFolder('inner', 'Inner', 'outer');
  fixture.addFolder('solo', 'Solo', 'myDriveRoot');
  await fixture.plugin.onload();
  try {
    await fixture.plugin.sync(true);
    assert.deepEqual(fixture.uploads, ['solo/Note.md']);
    assert.deepEqual(fixture.listed, ['mainFolder', 'mainChild', 'solo']);
    for (const [path, contents] of Object.entries(files)) assert.equal(fixture.local.text(path), contents);
  } finally {
    fixture.plugin.onunload();
  }
});

test('remote empty folders arrive on Android without creating excluded or duplicate folders', async () => {
  const { app, folders } = fakeVault({});
  Object.assign(app.vault.adapter, { appendBinary: () => Promise.resolve() });
  const d = fakeDrive({});
  const getTree = d.drive.listTree;
  d.drive.listTree = async (root) => {
    const tree = await getTree(root);
    for (const path of ['Projects/Empty', 'Ignored/Empty', '.hidden', 'Work/Private']) tree.folders.set(path, path);
    return tree;
  };
  const scope = { localPrefix: '', remoteRootId: 'Notes', otherPrefixes: ['Work'], readOnly: false };
  Platform.isAndroidApp = true;
  try {
    for (let pass = 0; pass < 2; pass++) {
      const result = await runSync(app as any, d.drive as any, { ...settings, excludes: 'Ignored/' }, {}, hooks, scope);
      assert.deepEqual(result.errors, []);
    }
    assert.deepEqual([...folders].sort(), ['Projects', 'Projects/Empty']);
    assert.deepEqual(d.calls.uploads, []);
    assert.deepEqual(d.calls.trashed, []);
  } finally {
    Platform.isAndroidApp = false;
  }
});

test('whole-vault folder leaves other pairs\' vault folders alone, in both directions', async () => {
  const v = fakeVault({ 'a.md': 'A', 'Work/w.md': 'W' });
  const d = fakeDrive({ 'Notes/b.md': 'B', 'Notes/Work/stray.md': 'S' });
  const state: SyncState = {};
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, { localPrefix: '', remoteRootId: 'Notes', otherPrefixes: ['Work'], readOnly: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.calls.uploads, ['Notes/a.md']);
  assert.equal(v.text('b.md'), 'B');
  assert.equal(v.text('Work/stray.md'), undefined, 'main pair must not write into another pair\'s folder');
  assert.deepEqual(Object.keys(state).sort(), ['a.md', 'b.md']);
});

test('an extra pair maps a vault folder to its own Drive folder', async () => {
  const v = fakeVault({ 'a.md': 'A', 'Work/w.md': 'W', 'Work/sub/x.md': 'X' });
  const d = fakeDrive({ 'Company/Shared/team.md': 'T' });
  const state: SyncState = {};
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, { localPrefix: 'Work', remoteRootId: 'Company/Shared', otherPrefixes: [], readOnly: false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.calls.uploads.sort(), ['Company/Shared/sub/x.md', 'Company/Shared/w.md']);
  assert.equal(v.text('Work/team.md'), 'T');
  assert.ok(!d.files.has('Company/Shared/a.md'), 'files outside the pair are not uploaded');
  assert.deepEqual(Object.keys(state).sort(), ['Work/sub/x.md', 'Work/team.md', 'Work/w.md']);
});

// ---- view-only folders -----------------------------------------------------

test('view-only folder: Drive wins, local edits are kept as copies, nothing is uploaded or trashed', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'Company/Shared/team.md': 'v1', 'Company/Shared/gone.md': 'G' });
  const scope = { localPrefix: 'Work', remoteRootId: 'Company/Shared', otherPrefixes: [], readOnly: true };
  const state: SyncState = {};
  await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  assert.equal(v.text('Work/team.md'), 'v1');

  v.put('Work/team.md', 'my edit');          // edit a view-only file
  v.put('Work/new.md', 'mine');               // add a file
  v.data.delete('Work/gone.md');              // delete a file
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(d.calls.uploads, []);
  assert.deepEqual(d.calls.trashed, []);
  assert.equal(v.text('Work/team.md'), 'v1', 'Drive version restored');
  const copy = [...v.data.keys()].find((k) => k.includes('(local edit'));
  assert.ok(copy && v.text(copy) === 'my edit', 'local edit kept as a copy');
  assert.equal(v.text('Work/gone.md'), 'G', 'deleted file restored from Drive');
  assert.equal(v.text('Work/new.md'), 'mine', 'new local file left alone');
  assert.ok(r.readOnlyKept.includes('Work/new.md') && r.readOnlyKept.includes(copy!));
});

test('view-only folder still downloads Drive changes', async () => {
  const v = fakeVault({});
  const d = fakeDrive({ 'S/t.md': 'v1' });
  const scope = { localPrefix: 'Work', remoteRootId: 'S', otherPrefixes: [], readOnly: true };
  const state: SyncState = {};
  await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  d.edit('S/t.md', 'v2');
  const r = await runSync(v.app as any, d.drive as any, settings, state, hooks, scope);
  assert.equal(r.downloaded, 1);
  assert.equal(v.text('Work/t.md'), 'v2');
  assert.deepEqual(r.readOnlyKept, []);
});

// ---- settings sync ---------------------------------------------------------

test('config categories: never GSync, window layout, hidden or unknown files', () => {
  const cfg = { ...DEFAULT_CONFIG_SYNC, enabled: true, excludedPlugins: 'obsidian-git\n# comment\nplugins/excalidraw/' };
  assert.equal(configCategory('app.json', cfg), 'core');
  assert.equal(configCategory('hotkeys.json', cfg), 'core');
  assert.equal(configCategory('appearance.json', cfg), 'appearance');
  assert.equal(configCategory('themes/Minimal/theme.css', cfg), 'appearance');
  assert.equal(configCategory('snippets/my.css', cfg), 'appearance');
  assert.equal(configCategory('community-plugins.json', cfg), 'pluginList');
  assert.equal(configCategory('plugins/dataview/main.js', cfg), 'plugins');
  for (const never of ['plugins/gsync-papao-mode/data.json', 'plugins/gsync/data.json', 'plugins/gsync/transfers/x/data', 'plugins/gdrive-vault-sync/data.json',
    'workspace.json', 'workspace-mobile.json', 'plugins/obsidian-git/data.json', 'plugins/excalidraw/main.js',
    'plugins/x/.git/HEAD', 'plugins/x/node_modules/a.js', 'notes.txt', 'plugins/manifest.json']) {
    assert.equal(configCategory(never, cfg), null, never);
  }
  assert.equal(configCategory('app.json', { ...cfg, core: false }), null);
  assert.equal(configCategory('plugins/dataview/main.js', { ...cfg, plugins: false }), null);
});

test('plugin list merge keeps locally-kept plugins per device', () => {
  const keep = localPlugins({ ...DEFAULT_CONFIG_SYNC, excludedPlugins: 'obsidian-git' });
  assert.deepEqual(mergePluginLists(['dataview', 'obsidian-git'], ['gsync', 'calendar'], keep).sort(), ['dataview', 'gsync']);
  assert.deepEqual(mergePluginLists(['dataview'], ['obsidian-git'], keep).sort(), ['dataview', 'obsidian-git']);
});

test('settings sync: a new device adopts Drive\'s setup without leaking GSync\'s own data', async () => {
  const v = fakeVault({
    '.obsidian/app.json': '{"a":1}',
    '.obsidian/community-plugins.json': '["gsync-papao-mode","calendar"]',
    '.obsidian/plugins/gsync/data.json': '{"refreshToken":"SECRET"}',
    '.obsidian/plugins/calendar/main.js': 'cal',
    '.obsidian/workspace-mobile.json': 'phone layout',
  });
  const d = fakeDrive({
    'Notes/.obsidian/app.json': '{"a":2}',
    'Notes/.obsidian/community-plugins.json': '["dataview","obsidian-git"]',
    'Notes/.obsidian/plugins/dataview/main.js': 'dv',
    'Notes/.obsidian/workspace.json': 'pc layout',
  });
  const cfg = { ...DEFAULT_CONFIG_SYNC, enabled: true, excludedPlugins: 'obsidian-git' };
  const state: SyncState = {};
  const r = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.deepEqual(r.errors, []);
  assert.ok(r.needsRestart);
  assert.equal(v.text('.obsidian/app.json'), '{"a":2}', 'first run adopts Drive\'s settings');
  assert.deepEqual(JSON.parse(v.text('.obsidian/community-plugins.json')!).sort(), ['dataview', 'gsync-papao-mode'], 'GSync stays on; excluded plugin keeps local state');
  assert.equal(v.text('.obsidian/plugins/dataview/main.js'), 'dv');
  assert.equal(v.text('.obsidian/workspace-mobile.json'), 'phone layout');
  assert.equal(d.text('Notes/.obsidian/workspace.json'), 'pc layout');
  assert.ok(![...d.files.keys()].some((k) => k.includes('plugins/gsync')), 'GSync data never uploaded');
  assert.deepEqual(JSON.parse(d.text('Notes/.obsidian/community-plugins.json')!).sort(), ['dataview', 'obsidian-git'], 'Drive list untouched');
  assert.equal(d.text('Notes/.obsidian/plugins/calendar/main.js'), 'cal', 'device-only plugin files are shared (but stay off)');

  // Turn on a plugin on this device: Drive's list gets it, but never "gsync".
  v.put('.obsidian/community-plugins.json', '["dataview","gsync-papao-mode","templater"]');
  const r2 = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.deepEqual(r2.errors, []);
  assert.deepEqual(JSON.parse(d.text('Notes/.obsidian/community-plugins.json')!).sort(), ['dataview', 'obsidian-git', 'templater']);

  // Another device changes a setting: it arrives here.
  d.edit('Notes/.obsidian/app.json', '{"a":3}');
  const r3 = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.equal(r3.downloaded, 1);
  assert.equal(v.text('.obsidian/app.json'), '{"a":3}');

  // Nothing changed: nothing moves.
  const before = d.calls.uploads.length;
  const r4 = await runConfigSync(v.app as any, d.drive as any, cfg, 'Notes', state, { propagateDeletes: true, maxBytes: 0 });
  assert.equal(r4.uploaded + r4.downloaded + r4.deleted, 0);
  assert.equal(d.calls.uploads.length, before);
  assert.equal(r4.needsRestart, false);
});
