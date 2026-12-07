import assert from "node:assert/strict";
import test from "node:test";
import { exchangeCode, prepareSignIn, refreshAccessToken, SCOPE } from "../src/auth";
import { Credentials } from "../src/credentials";
import { DriveClient, FOLDER_MIME, safePathSegment } from "../src/drive";
import { safeSettings } from "../src/settings";
import GSyncPlugin from "../src/main";
import { Platform } from "obsidian";

const redirect = "https://callback.example.test/gsync.html";
const ok = (json: unknown = {}) => ({ status: 200, json, text: "", headers: {}, arrayBuffer: new ArrayBuffer(0) });
const mock = (fn: (options: any) => unknown) => {
  (globalThis as any).requestUrlMock = async (options: any) => fn(options);
};

test("Google consent requests Drive access and carries opaque state", async () => {
  const { pending, url } = await prepareSignIn("fixture-client", redirect);
  const consent = new URL(url);
  assert.equal(consent.origin, "https://accounts.google.com");
  assert.equal(consent.searchParams.get("scope"), "https://www.googleapis.com/auth/drive");
  assert.equal(consent.searchParams.get("include_granted_scopes"), "false");
  assert.equal(consent.searchParams.get("code_challenge_method"), "S256");
  assert.equal(consent.searchParams.get("state"), pending.state);
  assert.match(pending.state, /^[A-Za-z0-9_-]{43}$/);
  await assert.rejects(prepareSignIn("fixture-client", "http://callback.example.test"), /HTTPS/);
});

test("the code exchange accepts only the required grant and refresh carries its verified scope", async () => {
  const { pending } = await prepareSignIn("fixture-client", redirect);
  const result = { access_token: "access", refresh_token: "refresh", expires_in: 3600 };
  const exchange = () => exchangeCode("fixture-client", "fixture-secret", "fixture-code", pending);
  const refresh = () => refreshAccessToken("fixture-client", "fixture-secret", "refresh");
  mock(({ url, body }) => {
    assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.equal(new URLSearchParams(body).get("code_verifier"), pending.verifier);
    return ok({ ...result, scope: SCOPE });
  });
  assert.equal((await exchange()).refreshToken, "refresh");
  mock(() => ok(result));
  await assert.rejects(exchange(), /required Drive scope/);
  assert.equal((await refresh()).accessToken, "access");
  mock(() => ok({ ...result, scope: "https://www.googleapis.com/auth/drive.file" }));
  await assert.rejects(exchange(), /required Drive scope/);
  await assert.rejects(refresh(), /required Drive scope/);
});

test("credentials survive reload only through SecretStorage and are bound to their client", async () => {
  const storage = new Map<string, string>();
  const backend = {
    getSecret: (key: string) => storage.get(key) ?? null,
    setSecret: (key: string, value: string) => storage.set(key, value),
  };
  const first = new Credentials(backend);
  first.clientSecret = "fixture-secret";
  first.setGrant("client", "account", "fixture-refresh");
  const { pending } = await prepareSignIn("client", redirect);
  first.pending = pending;
  const reopened = new Credentials(backend);
  assert.equal(reopened.clientSecret, "fixture-secret");
  assert.equal(reopened.grant("client")?.refreshToken, "fixture-refresh");
  assert.equal(reopened.grant("another-client"), null);
  assert.deepEqual(reopened.pending, pending);
  const data = safeSettings({
    clientId: "client", clientSecret: "fixture-secret", refreshToken: "fixture-refresh",
    pendingAuth: pending, folder: { id: "vaultFolder", accountId: "account", clientId: "client", token: "old" },
  } as any);
  const serialized = JSON.stringify(data);
  for (const field of ["clientSecret", "refreshToken", "pendingAuth", "token", pending.verifier]) {
    assert.ok(!serialized.includes(field));
  }
  assert.equal(data.folder?.id, "vaultFolder");
  reopened.clearSession();
  assert.equal(first.grant("client"), null);
  assert.equal(first.pending, null);
});

const fields = { trashed: false, modifiedTime: "", isAppAuthorized: false };
const folderPermissions = { canListChildren: true, canAddChildren: true };
const vault = {
  ...fields, id: "vaultFolder", name: "Vault", mimeType: FOLDER_MIME, ownedByMe: true,
  parents: ["myDriveRoot"], capabilities: folderPermissions,
};
const subfolder = {
  ...fields, id: "childFolder", name: "Notes", mimeType: FOLDER_MIME, parents: [vault.id], capabilities: folderPermissions,
};
const note = {
  ...fields, id: "noteId", name: "Note.md", mimeType: "text/markdown", parents: [subfolder.id], ownedByMe: false,
  capabilities: { canDownload: true, canModifyContent: true, canTrash: true },
};

function driveFixture() {
  const requests: { path: string; method: string; search: string }[] = [];
  const items = new Map([vault, subfolder, note].map((item) => [item.id, item]));
  const drive = new DriveClient(async () => "fixture-bearer");
  mock(({ url, method, headers, body }) => {
    const target = new URL(url);
    assert.equal(target.origin, "https://www.googleapis.com");
    assert.equal(headers.Authorization, "Bearer fixture-bearer");
    requests.push({ path: target.pathname, method, search: target.search });
    if (target.pathname.endsWith("/about")) return ok({ user: { permissionId: "my-account" } });
    if (target.searchParams.has("q")) {
      const parent = target.searchParams.get("q")!.split("'")[1];
      return ok({ files: [...items.values()].filter((item) => item.parents?.includes(parent)) });
    }
    if (method === "POST" && target.pathname === "/drive/v3/files") {
      const folder = JSON.parse(body);
      assert.deepEqual(folder, { name: "Vault", mimeType: FOLDER_MIME });
      return ok({ id: vault.id });
    }
    if (method === "POST" && target.pathname.startsWith("/upload/")) return ok({ ...note, id: "uploadedFromAndroid" });
    if (method === "PATCH" && target.pathname.startsWith("/upload/")) return ok(note);
    const id = target.pathname.split("/").pop()!;
    return ok(items.get(id));
  });
  return { drive, items, requests };
}

test("excluded copy verification reads exact paths without listing or granting mutation access", async () => {
  const { drive, requests, items } = driveFixture();
  items.set(note.id, { ...note, ownedByMe: true });
  await drive.openVaultFolder(vault.id);
  assert.equal((await drive.verifyExcludedCopy(vault.id, "Notes/Note.md", note.id)).id, note.id);
  assert.ok(requests.every((r) => r.method === "GET" && !r.search.includes("q=")));
  await assert.rejects(drive.trash(note.id), /outside/);
  await assert.rejects(drive.verifyExcludedCopy(vault.id, "Notes/note.md", note.id), /synced path/);
  items.set(note.id, { ...note, ownedByMe: true, trashed: true });
  await assert.rejects(drive.verifyExcludedCopy(vault.id, "Notes/Note.md", note.id), /trash/);
});

test("an existing vault accepts files and empty folders created outside the app and restricts sync to its tree", async () => {
  const { drive, requests, items } = driveFixture();
  assert.equal(await drive.accountId(), "my-account");
  items.set("driveWebNote", { ...note, id: "driveWebNote", name: "From Drive.md", parents: [vault.id] });
  items.set("empty", { ...subfolder, id: "empty", name: "Empty" });
  await drive.openVaultFolder(vault.id);
  const listed = await drive.listTree(vault.id);
  assert.deepEqual([...listed.files.keys()], ["From Drive.md", "Notes/Note.md"]);
  assert.equal(listed.folders.get("Empty"), "empty");
  await drive.download(note.id);
  assert.ok(requests.some(({ search }) => search === "?alt=media"));
  assert.equal((await drive.updateFile(note.id, new ArrayBuffer(0))).id, note.id);
  assert.equal((await drive.createFile("New.md", subfolder.id, new ArrayBuffer(0))).id, "uploadedFromAndroid");
  const before = requests.length;
  await assert.rejects(drive.download("unrelatedFile"), /outside/);
  await assert.rejects(drive.trash("unrelatedFile"), /outside/);
  await assert.rejects(drive.createFile("Notes.md", "unrelatedFolder", new ArrayBuffer(0)), /outside/);
  assert.equal(requests.length, before);
});

test("creating a new vault folder does not require a private app marker", async () => {
  const { drive } = driveFixture();
  assert.equal(await drive.createVaultFolder("Vault"), vault.id);
});

test("the linked root must be an owned, writable folder below the My Drive root", async () => {
  const { drive, items, requests } = driveFixture();
  for (const invalid of [
    { ...vault, ownedByMe: false },
    { ...vault, parents: [] },
    { ...vault, capabilities: { ...folderPermissions, canAddChildren: false } },
    { ...vault, mimeType: "text/plain" },
  ]) {
    items.set(vault.id, invalid);
    await assert.rejects(drive.openVaultFolder(vault.id), /Choose a folder you own in My Drive/);
  }
  const before = requests.length;
  await assert.rejects(drive.openVaultFolder("root"), /specific Drive/);
  await assert.rejects(drive.listTree(vault.id), /outside/);
  assert.equal(requests.length, before);
});

test("files inside the linked vault require the Drive permission for each operation", async () => {
  const { drive, items, requests } = driveFixture();
  await drive.openVaultFolder(vault.id);
  await drive.listTree(vault.id);
  items.set(note.id, {
    ...note, capabilities: { canDownload: false, canModifyContent: false, canTrash: false },
  });
  items.set(subfolder.id, { ...subfolder, capabilities: { ...folderPermissions, canAddChildren: false } });
  await assert.rejects(drive.download(note.id), /does not permit/);
  await assert.rejects(drive.updateFile(note.id, new ArrayBuffer(0)), /does not permit/);
  await assert.rejects(drive.trash(note.id), /does not permit/);
  await assert.rejects(drive.createFile("New.md", subfolder.id, new ArrayBuffer(0)), /does not permit/);
  assert.ok(!requests.some(({ method, search }) => method !== "GET" || search === "?alt=media"));
});

test("movement of an ancestor stops the next note write or delete", async () => {
  const { drive, items, requests } = driveFixture();
  await drive.openVaultFolder(vault.id);
  await drive.listTree(vault.id);
  items.set(subfolder.id, { ...subfolder, parents: ["differentFolder"] });
  await assert.rejects(drive.updateFile(note.id, new ArrayBuffer(0)), /moved during sync/);
  await assert.rejects(drive.trash(note.id), /moved during sync/);
  assert.ok(!requests.some(({ method }) => method === "PATCH"));
});

test("folder listing rejects ambiguous names and unsupported local path components", async () => {
  const { drive, items, requests } = driveFixture();
  await drive.openVaultFolder(vault.id);
  for (const name of ["note.md", "Note.md"]) {
    items.set("anotherNote", { ...note, id: "anotherNote", name });
    await assert.rejects(drive.listTree(vault.id), (err: Error) =>
      err.message.includes(`Conflicting Drive names in Notes: "Note.md" and "${name}"`));
  }
  items.set("anotherNote", { ...note, id: "anotherNote", name: "bad/name.md" });
  await assert.rejects(drive.listTree(vault.id), /Unsupported Drive name "bad\/name.md" in Notes/);
  items.set("anotherNote", { ...note });
  await assert.rejects(drive.listTree(vault.id), /same item twice at Notes\/Note.md/);
  assert.ok(requests.every(({ method }) => method === "GET"));
  for (const value of ["", "trailing.", "aux.txt", "a/b", "a\\b"]) assert.equal(safePathSegment(value), false);
  assert.equal(safePathSegment("Notas do João.md"), true);
});

test("a saved drive.file grant and its old history are ineligible for the first full Drive sync", async () => {
  const clientId = "fixture-client";
  const accountId = "fixture-account";
  const storage = new Map([
    ["gsync-papao-client-secret", "fixture-client-secret"],
    ["gsync-papao-drive-grant", JSON.stringify({
      clientId, accountId, scope: "https://www.googleapis.com/auth/drive.file", refreshToken: "old-grant",
    })],
  ]);
  const app = {
    fixtureData: {
      version: 1,
      settings: { clientId, folder: { id: vault.id, clientId, accountId }, propagateDeletes: true },
      historyKey: JSON.stringify([vault.id, clientId, accountId]),
      state: { "old-note.md": { remoteId: note.id } },
      syncInProgress: true,
    },
    secretStorage: { getSecret: (key: string) => storage.get(key) ?? null, setSecret: (key: string, value: string) => storage.set(key, value) },
    workspace: { onLayoutReady: (_fn: unknown) => {} },
  };
  const plugin = new (GSyncPlugin as any)(app) as GSyncPlugin;
  await plugin.onload();
  try {
    assert.equal(plugin.isSignedIn(), false);
    assert.equal(plugin.settings.folder?.id, vault.id);
    assert.deepEqual(app.fixtureData.state, {});
    assert.equal(app.fixtureData.syncInProgress, false);
    assert.equal(app.fixtureData.historyKey, JSON.stringify([vault.id, clientId, accountId, SCOPE]));
  } finally {
    plugin.onunload();
  }
});

test("onboarding and restart use verified credentials without persisting them in vault data", async () => {
  const urls: URL[] = [];
  (globalThis as any).window = {
    open: (url: string) => { urls.push(new URL(url)); return {}; },
    setTimeout, clearTimeout, setInterval, clearInterval,
  };
  const storage = new Map<string, string>();
  const app = {
    fixtureData: { settings: { refreshToken: "legacy-full-drive-token", clientSecret: "legacy-secret" } } as any,
    secretStorage: { getSecret: (key: string) => storage.get(key) ?? null, setSecret: (key: string, value: string) => storage.set(key, value) },
    workspace: { onLayoutReady: (_fn: unknown) => {} },
    vault: { configDir: ".obsidian", getFiles: () => [], getName: () => "Fixture Vault", adapter: {
      appendBinary: () => Promise.resolve(), exists: () => Promise.resolve(false),
    } },
  };
  let exchanges = 0, refreshes = 0, listings = 0;
  mock(({ url, method, body }) => {
    const destination = new URL(url);
    if (destination.origin === "https://oauth2.googleapis.com") {
      const form = new URLSearchParams(body);
      assert.equal(form.get("client_secret"), "fixture-client-secret");
      if (form.get("grant_type") === "authorization_code") {
        exchanges++;
        return ok({ access_token: "initial-access", refresh_token: "new-refresh", expires_in: 3600, scope: SCOPE });
      }
      refreshes++;
      assert.equal(form.get("refresh_token"), "new-refresh");
      return ok({ access_token: "next-access", expires_in: 3600 });
    }
    if (destination.pathname.endsWith("/about")) return ok({ user: { permissionId: "fixture-account" } });
    if (destination.searchParams.has("q")) { listings++; return ok({ files: [] }); }
    if (method === "POST") return ok({ id: vault.id });
    return ok(vault);
  });
  const plugin = new (GSyncPlugin as any)(app) as GSyncPlugin;
  await plugin.onload();
  assert.equal(plugin.isSignedIn(), false);
  assert.doesNotMatch(JSON.stringify(app.fixtureData), /legacy-(?:secret|full-drive-token)/);
  await plugin.setOAuthSetting("clientId", "fixture-client");
  await plugin.setOAuthSetting("redirectUri", redirect);
  plugin.setClientSecret("fixture-client-secret");
  await plugin.prepareSignInLink();
  plugin.startSignIn();
  assert.equal(urls.length, 1);
  const receive = (plugin as any).protocol.get("gsync-papao-auth");
  receive({ code: "fixture-code", state: urls[0].searchParams.get("state")! });
  for (let ticks = 0; !plugin.isSignedIn() && ticks < 20; ticks++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(plugin.isSignedIn(), true);
  await plugin.connectFolder(vault.id, false);
  assert.equal(app.fixtureData.settings.folder.id, vault.id);
  assert.doesNotMatch(JSON.stringify(app.fixtureData), /fixture-client-secret|new-refresh|initial-access|code_verifier/);
  plugin.onunload();

  const reopened = new (GSyncPlugin as any)(app) as GSyncPlugin;
  await reopened.onload();
  assert.equal(reopened.isSignedIn(), true);
  try {
    for (const isAndroidApp of [false, true]) {
      (Platform as { isAndroidApp: boolean }).isAndroidApp = isAndroidApp;
      await reopened.sync(true);
    }
    assert.equal(exchanges, 1);
    assert.equal(refreshes, 1);
    assert.equal(listings, 2);
    assert.equal(app.fixtureData.syncInProgress, false);
    reopened.signOut();
    assert.equal(reopened.isSignedIn(), false);
  } finally {
    reopened.onunload();
  }
});
