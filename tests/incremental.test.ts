import test from 'node:test';
import assert from 'node:assert/strict';
import { DriveClient, FOLDER_MIME, type DriveItem, type ScanProgress } from '../src/drive';
import { DriveIndex } from '../src/drive-index';
import { fileTypeFilter } from '../src/file-types';
import { SyncProgress } from '../src/progress';

function fixture() {
  const items = new Map<string, DriveItem>();
  const add = (id: string, name: string, parent = 'vault', folder = false) => {
    const item = { id, name, parents: [parent], mimeType: folder ? FOLDER_MIME : 'text/markdown',
      modifiedTime: '2026-12-01', version: '1', trashed: false, ownedByMe: true,
      capabilities: { canListChildren: true, canAddChildren: true, canTrash: true } };
    items.set(id, item);
    return item;
  };
  add('vault', 'Vault', 'myDrive', true);
  const disk = new Map<string, string>();
  const adapter = {
    exists: async (p: string) => disk.has(p), read: async (p: string) => disk.get(p),
    write: async (p: string, value: string) => { disk.set(p, value); },
  };
  const requests: string[] = [];
  const progress: ScanProgress[] = [];
  const pages = new Map<string, any>();
  const stats = { active: 0, peak: 0, fail: '' };
  (globalThis as any).requestUrlMock = async ({ url, method }: { url: string; method: string }) => {
    assert.equal(method, 'GET', 'no mutations allowed');
    const u = new URL(url);
    const id = u.pathname.split('/').pop()!;
    const reply = (json: unknown) => ({ status: 200, json: structuredClone(json) });
    if (id === 'startPageToken') {
      requests.push('start');
      return reply({ startPageToken: 'A' });
    }
    if (id === 'changes') {
      assert.doesNotMatch(u.searchParams.get('fields')!, /name|content/i);
      const token = u.searchParams.get('pageToken')!;
      requests.push('changes-' + token);
      const page = pages.get(token);
      if (page instanceof Error) throw page;
      return page?.status ? page : reply(page ?? { changes: [], newStartPageToken: 'B' });
    }
    if (id !== 'files') return reply(items.get(id));
    const parent = u.searchParams.get('q')!.split("'")[1];
    requests.push(parent);
    stats.peak = Math.max(stats.peak, ++stats.active);
    await new Promise<void>(resolve => setImmediate(resolve));
    stats.active--;
    return reply({ incompleteSearch: parent === stats.fail,
      files: [...items.values()].filter(i => i.parents?.includes(parent)) });
  };
  const scan = async (binding = 'default', grant = 'secret-grant') => {
    requests.length = 0;
    progress.length = 0;
    const index = new DriveIndex(adapter as any, '.obsidian/plugins/fixture', binding, grant);
    const client = new DriveClient(async () => 'access', index, p => progress.push(p));
    await client.openVaultFolder('vault');
    const tree = await client.listTree('vault', true, fileTypeFilter());
    return { client, tree };
  };
  return { add, items, disk, adapter, requests, progress, stats, pages, scan };
}

test('cold preparation bounds reads at four, then reuses verified listings after restart', async () => {
  const f = fixture();
  for (let i = 0; i < 9; i++) f.add('dir' + i, 'Dir' + i, 'vault', true);
  f.add('note', 'Note.md', 'dir0');
  f.add('private', '.agents', 'vault', true);
  f.add('filtered', 'File.pdf');
  const cold = await f.scan();
  assert.equal(f.stats.peak, 4);
  assert.equal(f.requests[0], 'start');
  assert.equal(f.requests.length, 11);
  f.pages.set('A', { changes: [{ fileId: 'elsewhere', file: { parents: ['outside'] } }], newStartPageToken: 'B' });
  const warm = await f.scan();
  assert.deepEqual(f.requests, ['changes-A']);
  assert.deepEqual(warm.tree.files, cold.tree.files);
  assert.deepEqual(warm.tree.folders, cold.tree.folders);
  assert.doesNotMatch([...f.disk.values()][0], /secret-grant|elsewhere|outside|private|filtered/);
  assert.deepEqual(f.progress.at(-1), { phase: 'folders', checked: 10, discovered: 10, reused: 10 });
  const ui = new SyncProgress();
  ui.preparing(f.progress[0]);
  assert.match(ui.text(), /checking Drive changes/);
  ui.preparing(f.progress.at(-1)!);
  assert.match(ui.text(), /10\/10 folders checked.*10 cached/);
  ui.files(1, 2);
  assert.match(ui.text(), /1\/2 files checked/);
  f.adapter.write = async () => { throw new Error('unexpected write on idle sync'); };
  assert.deepEqual((await f.scan()).tree.warnings, []);
});

test('paged changes refresh both sides of moves, removed files and incoming subtrees', async () => {
  const f = fixture();
  for (const name of ['left', 'right', 'quiet']) f.add(name, name, 'vault', true);
  const moved = f.add('note', 'Before.md', 'left');
  f.add('gone', 'Gone.md', 'right');
  await f.scan();
  moved.parents = ['right'];
  moved.name = 'After.md';
  f.items.delete('gone');
  f.add('incoming', 'Incoming', 'left', true);
  f.add('empty', 'Empty', 'incoming', true);
  f.add('new', 'New.md', 'incoming');
  f.pages.set('A', { changes: [{ fileId: 'note', file: { parents: ['right'] } }], nextPageToken: 'next' });
  f.pages.set('next', { changes: [{ fileId: 'gone', removed: true },
    { fileId: 'incoming', file: { parents: ['left'] } }], newStartPageToken: 'B' });
  const { tree } = await f.scan();
  assert.deepEqual(f.requests, ['changes-A', 'changes-next', 'left', 'right', 'incoming', 'empty']);
  assert.deepEqual([...tree.files.keys()].sort(), ['left/Incoming/New.md', 'right/After.md']);
  assert.ok(tree.folders.has('left/Incoming/Empty'));
  f.items.get('incoming')!.parents = ['outside'];
  f.pages.set('B', { changes: [{ fileId: 'incoming', file: { parents: ['outside'] } }], newStartPageToken: 'C' });
  assert.deepEqual([...(await f.scan()).tree.files.keys()], ['right/After.md']);
  assert.deepEqual(f.requests, ['changes-B', 'left']);
});

test('an interrupted feed, incomplete listing or duplicate never advances the cursor', async () => {
  const f = fixture();
  f.add('one', 'One.md');
  await f.scan();
  const saved = [...f.disk.values()][0];
  f.pages.set('A', { changes: [], nextPageToken: 'next' });
  for (const bad of [new Error('offline'), { changes: [], nextPageToken: 'A' }, { changes: [] }, { status: 403 }]) {
    f.pages.set('next', bad);
    await assert.rejects(f.scan(), /offline|repeated|did not finish|403/);
    assert.equal([...f.disk.values()][0], saved);
  }
  f.pages.set('next', { changes: [{ fileId: 'one', removed: true }], newStartPageToken: 'B' });
  f.stats.fail = 'vault';
  await assert.rejects(f.scan(), /incomplete listing/);
  f.stats.fail = '';
  f.add('two', 'ONE.md');
  await assert.rejects(f.scan(), /Conflicting Drive names/);
  assert.equal([...f.disk.values()][0], saved);
  f.items.delete('one');
  await f.scan();
  assert.deepEqual(f.requests, ['changes-A', 'changes-next', 'vault']);
});

test('rejected cursor, changed scope, replacement grant and damaged cache trigger full scans', async () => {
  const f = fixture();
  f.add('one', 'One.md');
  await f.scan();
  f.pages.set('A', { status: 410 });
  await f.scan();
  assert.deepEqual(f.requests, ['changes-A', 'start', 'vault']);
  const [path, data] = [...f.disk][0];
  f.disk.set(path, data.replace('One.md', 'Two.md'));
  assert.ok((await f.scan()).tree.files.has('One.md'));
  assert.deepEqual(f.requests, ['start', 'vault']);
  await f.scan('new-filter');
  assert.deepEqual(f.requests, ['start', 'vault']);
  await f.scan('new-filter', 'other-grant');
  assert.deepEqual(f.requests, ['start', 'vault']);
  f.adapter.write = async () => { throw new Error('disk full'); };
  assert.match((await f.scan()).tree.warnings[0], /save the Drive index/);
});

test('cached metadata never authorizes trash, changed content or a missing path by itself', async () => {
  const f = fixture();
  const file = f.add('one', 'One.md');
  await f.scan();
  const { tree, client } = await f.scan();
  file.capabilities.canTrash = false;
  await assert.rejects(client.trash(file.id), /does not permit/);
  file.version = '2';
  await assert.rejects(client.getFile(file.id), /changed since preparation/);
  file.parents = ['outside'];
  await assert.rejects(client.getFile(file.id), /moved during sync/);
  f.add('delayed', 'Delayed.md');
  await assert.rejects(tree.confirmMissing!('delayed.md'), /already contains/);
  await tree.confirmMissing!('Missing.md');
  assert.deepEqual(f.requests, ['changes-A', 'vault']);
});
