import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = "\0conflict-safety-regression.ts";
const OBSIDIAN_STUB = "\0obsidian-stub";

const testSource = `
import assert from "node:assert/strict";
import { TFile, TFolder, setMockHttpHandler, resetMockHttp } from "obsidian";
import { SyncEngine } from "./src/sync/engine";
import { GitHubClient } from "./src/github/client";
import { getBranchHead } from "./src/github/git-data";
import {
  AUTO_RESOLVE_MAX_SYNC_AGE_MS,
  assessConflictSafety,
  autoResolveByMtime,
  resolveLocalGitHead,
} from "./src/sync/conflict-safety";
import { computeGitBlobShaFromString, arrayBufferToBase64 } from "./src/sync/blob-sha";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const toBytes = (s: string) => encoder.encode(s);

const SHA_OLD_BASE = "0b801c78a57b2ba9c93bb72eb64bcb99ea9725aa";
const SHA_LOCAL_GIT = "27faf7891234567890abcdef1234567890abcdef";
const SHA_LOCAL_GIT_2 = "999999991234567890abcdef1234567890abcdef";
const SHA_REMOTE_NEW = "e1e2e3e4e5e6e7e8e9e0a1a2a3a4a5a6a7a8a9a0";
const SHA_TREE_NEW = "f1f2f3f4f5f6f7f8f9f0b1b2b3b4b5b6b7b8b9b0";
const SHA_PUSHED = "11223344556677889900aabbccddeeff00112233";

function makeTFile(filePath: string, bytes: Uint8Array, mtime: number): any {
  const f = new TFile() as any;
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  f.path = filePath;
  f.name = name;
  f.extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  f.stat = { ctime: mtime, mtime, size: bytes.byteLength };
  return f;
}

class MemoryVaultEnv {
  files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  folders = new Set<string>([""]);
  private nextWriteMtime: number;

  constructor(initial: Record<string, { content: string | Uint8Array; mtime: number }>, writeClockStart: number) {
    this.nextWriteMtime = writeClockStart;
    for (const [p, entry] of Object.entries(initial)) {
      const bytes = typeof entry.content === "string" ? toBytes(entry.content) : entry.content;
      this.files.set(p, { bytes, mtime: entry.mtime });
      this.ensureParentFolders(p);
    }
  }

  private ensureParentFolders(filePath: string): void {
    const parts = filePath.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? cur + "/" + parts[i] : parts[i];
      this.folders.add(cur);
    }
  }

  private isHiddenSegment(name: string): boolean {
    return name.startsWith(".");
  }

  private buildFolderTree(folderPath: string): any {
    if (!this.folders.has(folderPath)) return null;
    const folder = new TFolder(folderPath) as any;
    const prefix = folderPath ? folderPath + "/" : "";
    const directFolders = new Set<string>();
    for (const f of this.folders) {
      if (!f || f === folderPath) continue;
      if (!f.startsWith(prefix)) continue;
      const rest = f.slice(prefix.length);
      if (rest.includes("/")) continue;
      if (this.isHiddenSegment(rest)) continue;
      directFolders.add(f);
    }
    for (const sub of [...directFolders].sort()) {
      const child = this.buildFolderTree(sub);
      if (child) folder.children.push(child);
    }
    for (const [p, entry] of this.files.entries()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (rest.includes("/")) continue;
      if (this.isHiddenSegment(rest)) continue;
      folder.children.push(makeTFile(p, entry.bytes, entry.mtime));
    }
    return folder;
  }

  get adapter(): any {
    return {
      exists: async (p: string) => this.files.has(p) || this.folders.has(p),
      read: async (p: string) => {
        const entry = this.files.get(p);
        if (!entry) throw new Error("ENOENT: " + p);
        return decoder.decode(entry.bytes);
      },
      readBinary: async (p: string) => {
        const entry = this.files.get(p);
        if (!entry) throw new Error("ENOENT: " + p);
        return entry.bytes.slice().buffer;
      },
      writeBinary: async (p: string, buf: ArrayBuffer) => {
        this.nextWriteMtime += 1000;
        this.files.set(p, { bytes: new Uint8Array(buf.slice(0)), mtime: this.nextWriteMtime });
        this.ensureParentFolders(p);
      },
      stat: async (p: string) => {
        const entry = this.files.get(p);
        if (!entry) return null;
        return { type: "file", ctime: entry.mtime, mtime: entry.mtime, size: entry.bytes.byteLength };
      },
      list: async (p: string) => {
        const norm = p === "/" ? "" : p;
        if (!this.folders.has(norm)) throw new Error("Folder not found: " + p);
        const prefix = norm ? norm + "/" : "";
        const files: string[] = [];
        const folders: string[] = [];
        for (const f of this.folders) {
          if (!f || f === norm || !f.startsWith(prefix)) continue;
          const rest = f.slice(prefix.length);
          if (!rest.includes("/")) folders.push(f);
        }
        for (const f of this.files.keys()) {
          if (!f.startsWith(prefix)) continue;
          const rest = f.slice(prefix.length);
          if (!rest.includes("/")) files.push(f);
        }
        return { files: files.sort(), folders: folders.sort() };
      },
      rmdir: async () => undefined,
      trashLocal: async (p: string) => {
        this.files.delete(p);
      },
      rename: async (from: string, to: string) => {
        const entry = this.files.get(from);
        if (!entry) throw new Error("ENOENT: " + from);
        this.files.delete(from);
        this.files.set(to, entry);
        this.ensureParentFolders(to);
      },
    };
  }

  get app(): any {
    const adapter = this.adapter;
    return {
      vault: {
        adapter,
        configDir: ".obsidian",
        getName: () => "TestVault",
        getRoot: () => this.buildFolderTree(""),
        getFolderByPath: (p: string) => this.buildFolderTree(p),
        getFileByPath: (p: string) => {
          if (p.split("/").some((seg) => seg.startsWith("."))) return null;
          const entry = this.files.get(p);
          return entry ? makeTFile(p, entry.bytes, entry.mtime) : null;
        },
        getFiles: () =>
          [...this.files.entries()]
            .filter(([p]) => !p.split("/").some((seg) => seg.startsWith(".")))
            .map(([p, e]) => makeTFile(p, e.bytes, e.mtime)),
        readBinary: async (file: any) => {
          const entry = this.files.get(file.path);
          if (!entry) throw new Error("ENOENT: " + file.path);
          return entry.bytes.slice().buffer;
        },
        modifyBinary: async (file: any, buf: ArrayBuffer) => {
          this.nextWriteMtime += 1000;
          const bytes = new Uint8Array(buf.slice(0));
          this.files.set(file.path, { bytes, mtime: this.nextWriteMtime });
          file.stat.mtime = this.nextWriteMtime;
          file.stat.size = bytes.byteLength;
        },
        createBinary: async (p: string, buf: ArrayBuffer) => {
          if (this.files.has(p)) throw new Error("File already exists: " + p);
          this.nextWriteMtime += 1000;
          this.files.set(p, { bytes: new Uint8Array(buf.slice(0)), mtime: this.nextWriteMtime });
          this.ensureParentFolders(p);
        },
        createFolder: async (p: string) => {
          const parts = p.split("/");
          let cur = "";
          for (const seg of parts) {
            cur = cur ? cur + "/" + seg : seg;
            this.folders.add(cur);
          }
        },
      },
      fileManager: {
        trashFile: async (file: any) => {
          this.files.delete(file.path);
        },
        renameFile: async (file: any, to: string) => {
          const entry = this.files.get(file.path);
          if (!entry) throw new Error("ENOENT: " + file.path);
          this.files.delete(file.path);
          this.files.set(to, entry);
          this.ensureParentFolders(to);
        },
      },
      metadataCache: {
        getFirstLinkpathDest: () => null,
      },
    };
  }
}

// ===========================================================================
// Part 1: Pure unit tests for resolveLocalGitHead (all real Git layouts)
// ===========================================================================
{
  const makeSimpleAdapter = (map: Record<string, string>) => ({
    exists: async (p: string) => Object.prototype.hasOwnProperty.call(map, p),
    read: async (p: string) => {
      if (!Object.prototype.hasOwnProperty.call(map, p)) throw new Error("ENOENT: " + p);
      return map[p];
    },
  });

  // 1a. Loose ref in standard .git dir + Unicode folder name
  const folder = "Root/【2A-META】AI-First时代，知识库（toAI完全公开）";
  const looseHead = await resolveLocalGitHead(
    makeSimpleAdapter({
      [folder + "/.git/HEAD"]: "ref: refs/heads/main\\n",
      [folder + "/.git/refs/heads/main"]: SHA_LOCAL_GIT + "\\n",
    }),
    folder,
  );
  assert.deepEqual(looseHead, {
    kind: "commit",
    commitSha: SHA_LOCAL_GIT,
    gitDir: folder + "/.git",
  });

  // 1b. Packed ref (.git/packed-refs with comments & peeled tag lines)
  const packedHead = await resolveLocalGitHead(
    makeSimpleAdapter({
      "repo/.git/HEAD": "ref: refs/heads/main\\n",
      "repo/.git/packed-refs": [
        "# pack-refs with: peeled fully-peeled sorted",
        SHA_OLD_BASE + " refs/tags/v1.0",
        "^" + SHA_REMOTE_NEW,
        SHA_LOCAL_GIT + " refs/heads/main",
      ].join("\\n"),
    }),
    "repo/sub/deep",
  );
  assert.deepEqual(packedHead, {
    kind: "commit",
    commitSha: SHA_LOCAL_GIT,
    gitDir: "repo/.git",
  });

  // 1b-2. Loose ref takes precedence over stale packed-refs entry (real git repo state)
  const looseOverPacked = await resolveLocalGitHead(
    makeSimpleAdapter({
      "repo/.git/HEAD": "ref: refs/heads/main\\n",
      "repo/.git/refs/heads/main": SHA_LOCAL_GIT_2 + "\\n",
      "repo/.git/packed-refs": SHA_OLD_BASE + " refs/heads/main\\n",
    }),
    "repo",
  );
  assert.deepEqual(looseOverPacked, {
    kind: "commit",
    commitSha: SHA_LOCAL_GIT_2,
    gitDir: "repo/.git",
  });

  // 1c. Detached HEAD (40-hex commit SHA directly in HEAD)
  const detachedHead = await resolveLocalGitHead(
    makeSimpleAdapter({
      "repo/.git/HEAD": SHA_LOCAL_GIT.toUpperCase() + "\\n",
    }),
    "repo",
  );
  assert.deepEqual(detachedHead, {
    kind: "commit",
    commitSha: SHA_LOCAL_GIT,
    gitDir: "repo/.git",
  });

  // 1d. Submodule .git pointer file with Windows backslashes
  const submoduleHead = await resolveLocalGitHead(
    makeSimpleAdapter({
      "2A-META/sub/.git": "gitdir: ..\\\\.git\\\\modules\\\\sub\\r\\n",
      "2A-META/.git/modules/sub/HEAD": "ref: refs/heads/main\\n",
      "2A-META/.git/modules/sub/refs/heads/main": SHA_LOCAL_GIT + "\\n",
    }),
    "2A-META/sub",
  );
  assert.deepEqual(submoduleHead, {
    kind: "commit",
    commitSha: SHA_LOCAL_GIT,
    gitDir: "2A-META/.git/modules/sub",
  });

  // 1e. Worktree with commondir
  const worktreeHead = await resolveLocalGitHead(
    makeSimpleAdapter({
      "wt/.git": "gitdir: ../.git/worktrees/wt\\n",
      ".git/worktrees/wt/HEAD": "ref: refs/heads/feat\\n",
      ".git/worktrees/wt/commondir": "../..\\n",
      ".git/refs/heads/feat": SHA_LOCAL_GIT + "\\n",
    }),
    "wt",
  );
  assert.deepEqual(worktreeHead, {
    kind: "commit",
    commitSha: SHA_LOCAL_GIT,
    gitDir: ".git/worktrees/wt",
  });

  // 1f. External gitdir escaping vault -> fail closed ("unreadable")
  const externalHead = await resolveLocalGitHead(
    makeSimpleAdapter({
      "sub/.git": "gitdir: ../../outside/.git/modules/sub\\n",
    }),
    "sub",
  );
  assert.equal(externalHead.kind, "unreadable");

  // 1g. Plain vault folder without .git -> "none"
  const noGit = await resolveLocalGitHead(makeSimpleAdapter({}), "plain/folder");
  assert.deepEqual(noGit, { kind: "none" });
}

// ===========================================================================
// Part 2: getBranchHead extracts commitTimestampMs (GitHub + Forgejo)
// ===========================================================================
{
  const ghIso = "2026-12-19T08:30:00Z";
  setMockHttpHandler(async () => ({
    status: 200,
    text: JSON.stringify({
      name: "main",
      commit: {
        sha: SHA_REMOTE_NEW,
        commit: {
          tree: { sha: SHA_TREE_NEW },
          author: { date: "2026-12-19T08:00:00Z" },
          committer: { date: ghIso },
        },
      },
    }),
  }));
  const ghHead = await getBranchHead(
    new GitHubClient({ token: "t", baseUrl: "https://api.github.com" }),
    "hanshou101",
    "2A-META",
    "main",
  );
  assert.equal(ghHead.commitSha, SHA_REMOTE_NEW);
  assert.equal(ghHead.treeSha, SHA_TREE_NEW);
  assert.equal(ghHead.commitTimestampMs, Date.parse(ghIso));

  // Forgejo branch + commit fallback
  const fjIso = "2026-12-19T09:45:00Z";
  setMockHttpHandler(async (opts: any) => {
    if (opts.url.includes("/branches/")) {
      return {
        status: 200,
        text: JSON.stringify({
          name: "main",
          commit: { id: SHA_REMOTE_NEW, timestamp: "2026-12-19T09:00:00Z" },
        }),
      };
    }
    return {
      status: 200,
      text: JSON.stringify({
        commit: {
          tree: { sha: SHA_TREE_NEW },
          committer: { date: fjIso },
        },
      }),
    };
  });
  const fjHead = await getBranchHead(
    new GitHubClient({ token: "t", baseUrl: "http://localhost:3000/api/v1" }),
    "owner",
    "repo",
    "main",
  );
  assert.equal(fjHead.commitSha, SHA_REMOTE_NEW);
  assert.equal(fjHead.treeSha, SHA_TREE_NEW);
  assert.equal(fjHead.commitTimestampMs, Date.parse(fjIso));
  resetMockHttp();
}

// ===========================================================================
// Part 3: Pure policy tests for assessConflictSafety + autoResolveByMtime
// ===========================================================================
{
  const now = Date.parse("2026-12-19T12:00:00Z");
  const recentSyncAt = now - 60 * 60 * 1000;
  const oldSyncAt = now - (AUTO_RESOLVE_MAX_SYNC_AGE_MS + 60_000);
  const remoteTs = now - 30 * 60 * 1000;

  // S4: Cycle 1 -> Cycle 2a (localGitHead === localGitHeadSha !== baseCommitSha)
  const outOfSync = assessConflictSafety({
    localGitHead: { kind: "commit", commitSha: SHA_LOCAL_GIT, gitDir: "repo/.git" },
    lastSyncState: {
      baseCommitSha: SHA_REMOTE_NEW,
      baseTreeSha: SHA_TREE_NEW,
      localGitHeadSha: SHA_LOCAL_GIT,
      files: {},
    },
    lastSyncAt: recentSyncAt,
    remoteCommitTimestampMs: remoteTs,
    nowMs: now,
  });
  assert.equal(outOfSync.allowAutoResolveByMtime, false);
  assert.equal(outOfSync.allowThreeWayMerge, true);
  assert.ok(outOfSync.reasons.includes("git-head-out-of-sync"));

  // S4: Cycle 2b (native git moved HEAD from SHA_LOCAL_GIT -> SHA_LOCAL_GIT_2)
  const drifted = assessConflictSafety({
    localGitHead: { kind: "commit", commitSha: SHA_LOCAL_GIT_2, gitDir: "repo/.git" },
    lastSyncState: {
      baseCommitSha: SHA_REMOTE_NEW,
      baseTreeSha: SHA_TREE_NEW,
      localGitHeadSha: SHA_LOCAL_GIT,
      files: {},
    },
    lastSyncAt: recentSyncAt,
    remoteCommitTimestampMs: remoteTs,
    nowMs: now,
  });
  assert.equal(drifted.allowAutoResolveByMtime, false);
  assert.equal(drifted.allowThreeWayMerge, false);
  assert.ok(drifted.reasons.includes("git-head-drifted"));

  // S4: Cycle 2c (native git pulled up to exact baseCommitSha)
  const aligned = assessConflictSafety({
    localGitHead: { kind: "commit", commitSha: SHA_REMOTE_NEW, gitDir: "repo/.git" },
    lastSyncState: {
      baseCommitSha: SHA_REMOTE_NEW,
      baseTreeSha: SHA_TREE_NEW,
      localGitHeadSha: SHA_LOCAL_GIT,
      files: {},
    },
    lastSyncAt: recentSyncAt,
    remoteCommitTimestampMs: remoteTs,
    nowMs: now,
  });
  assert.equal(aligned.allowAutoResolveByMtime, true);
  assert.equal(aligned.allowThreeWayMerge, true);

  // S8: Dormant mapping (> 7 days) disables mtime auto-resolve (keeps 3-way merge when no .git drift)
  const dormant = assessConflictSafety({
    localGitHead: { kind: "none" },
    lastSyncState: { baseCommitSha: SHA_OLD_BASE, baseTreeSha: SHA_TREE_NEW, files: {} },
    lastSyncAt: oldSyncAt,
    remoteCommitTimestampMs: remoteTs,
    nowMs: now,
  });
  assert.equal(dormant.allowAutoResolveByMtime, false);
  assert.equal(dormant.allowThreeWayMerge, true);
  assert.ok(dormant.reasons.includes("stale-sync-state"));

  // S14: Missing remote commit timestamp fails closed for mtime auto-resolve
  const missingTs = assessConflictSafety({
    localGitHead: { kind: "none" },
    lastSyncState: { baseCommitSha: SHA_OLD_BASE, baseTreeSha: SHA_TREE_NEW, files: {} },
    lastSyncAt: recentSyncAt,
    remoteCommitTimestampMs: undefined,
    nowMs: now,
  });
  assert.equal(missingTs.allowAutoResolveByMtime, false);
  assert.ok(missingTs.reasons.includes("missing-remote-timestamp"));

  // autoResolveByMtime direct check: refuses without remoteCommitTimestampMs
  const cNoTs: any[] = [{ path: "a.bin", kind: "both-edited" }];
  assert.equal(
    autoResolveByMtime(
      cNoTs,
      { "a.bin": { path: "a.bin", sha: "l", size: 1, mtime: now } },
      { "a.bin": { sha: "b", size: 1, mtime: now - 10_000 } },
      { remoteCommitTimestampMs: undefined },
    ),
    0,
  );
  assert.equal(cNoTs[0].resolution, undefined);
}

// ===========================================================================
// Helper: end-to-end mock GitHub API wiring for SyncEngine.syncMapping()
// ===========================================================================
async function setupMockGitHub(config: {
  headSha: string;
  treeSha: string;
  headDateIso?: string;
  remoteFiles: Record<string, string | Uint8Array>;
  extraBlobs?: Record<string, string | Uint8Array>;
}) {
  const blobs = new Map<string, Uint8Array>();
  const treeEntries: Array<{ path: string; mode: string; type: string; sha: string; size: number }> = [];

  for (const [p, content] of Object.entries(config.remoteFiles)) {
    const bytes = typeof content === "string" ? toBytes(content) : content;
    const sha = await computeGitBlobShaFromString(
      typeof content === "string" ? content : decoder.decode(bytes),
    );
    blobs.set(sha, bytes);
    treeEntries.push({ path: p, mode: "100644", type: "blob", sha, size: bytes.byteLength });
  }
  for (const [sha, content] of Object.entries(config.extraBlobs ?? {})) {
    blobs.set(sha, typeof content === "string" ? toBytes(content) : content);
  }

  const writeRequests: Array<{ method: string; url: string; body?: any }> = [];

  setMockHttpHandler(async (opts: any) => {
    const method = (opts.method ?? "GET").toUpperCase();
    const url: string = opts.url;
    if (method !== "GET") {
      writeRequests.push({ method, url, body: opts.body ? JSON.parse(opts.body) : undefined });
    }
    if (method === "GET" && url.includes("/branches/")) {
      return {
        status: 200,
        text: JSON.stringify({
          name: "main",
          commit: {
            sha: config.headSha,
            commit: {
              tree: { sha: config.treeSha },
              ...(config.headDateIso
                ? { committer: { date: config.headDateIso }, author: { date: config.headDateIso } }
                : {}),
            },
          },
        }),
      };
    }
    if (method === "GET" && url.includes("/git/trees/")) {
      return {
        status: 200,
        text: JSON.stringify({ tree: treeEntries, truncated: false }),
      };
    }
    if (method === "GET" && url.includes("/git/blobs/")) {
      const sha = url.split("/git/blobs/")[1].split("?")[0];
      const bytes = blobs.get(sha);
      if (!bytes) return { status: 404, text: JSON.stringify({ message: "Blob not found: " + sha }) };
      return {
        status: 200,
        text: JSON.stringify({
          sha,
          size: bytes.byteLength,
          encoding: "base64",
          content: arrayBufferToBase64(bytes.slice().buffer),
        }),
      };
    }
    if (method === "POST" && url.includes("/git/blobs")) {
      return { status: 201, text: JSON.stringify({ sha: "blob-" + writeRequests.length }) };
    }
    if (method === "POST" && url.includes("/git/trees")) {
      return { status: 201, text: JSON.stringify({ sha: "tree-" + writeRequests.length }) };
    }
    if (method === "POST" && url.includes("/git/commits")) {
      return { status: 201, text: JSON.stringify({ sha: SHA_PUSHED }) };
    }
    if (method === "PATCH" && url.includes("/git/refs/")) {
      return { status: 200, text: JSON.stringify({ ref: "refs/heads/main", object: { sha: SHA_PUSHED } }) };
    }
    return { status: 404, text: JSON.stringify({ message: "Unhandled mock URL: " + method + " " + url }) };
  });

  return { writeRequests, blobs };
}

// ===========================================================================
// Part 4: Stress Test S1 + S2 + S3 + S9 + S10 — Exact 【双向】2A-META topology
// ===========================================================================
{
  const folder = "Root/【2A-META】AI-First时代，知识库（toAI完全公开）";
  const oct13 = Date.parse("2026-10-13T08:00:00Z");
  const dec15 = Date.parse("2026-12-15T08:00:00Z");
  const dec19Remote = "2026-12-19T08:00:00Z";
  // Deliberately test BOTH S1 (dec15 < dec19) AND S2 (mtime inversion > dec19)
  // AND S3 (stale-base 3-way merge deletion resurrection)!
  const dec19LaterLocal = Date.parse("2026-12-19T10:30:00Z");

  const baseNoteA = "line1\\nline2\\n";
  const localNoteA = "line1\\ninserted-on-dec15\\nline2\\n"; // git pull Dec 15
  const remoteNoteA = "line1\\nline2-dec19\\n"; // Dec 19 deleted inserted-on-dec15 & edited line2!
  const baseNoteB = "old-b\\n";
  const localNoteB = "restored-b\\n"; // mtime inversion (10:30 > 08:00 remote!)
  const remoteNoteB = "newer-remote-b\\n";

  const shaBaseA = await computeGitBlobShaFromString(baseNoteA);
  const shaBaseB = await computeGitBlobShaFromString(baseNoteB);
  const gitmodulesContent = '[submodule "export"]\\n\\tpath = 111、Multica平台产物导出\\n\\turl = ../export.git\\n';
  const shaGitmodules = await computeGitBlobShaFromString(gitmodulesContent);

  const env = new MemoryVaultEnv(
    {
      [folder + "/.git/HEAD"]: { content: "ref: refs/heads/main\\n", mtime: dec15 },
      [folder + "/.git/refs/heads/main"]: { content: SHA_LOCAL_GIT + "\\n", mtime: dec15 },
      [folder + "/.gitmodules"]: { content: gitmodulesContent, mtime: oct13 },
      [folder + "/notes/a.md"]: { content: localNoteA, mtime: dec15 },
      [folder + "/notes/b.md"]: { content: localNoteB, mtime: dec19LaterLocal },
      [folder + "/111、Multica平台产物导出/.git"]: { content: "gitdir: ../.git/modules/export\\n", mtime: dec15 },
      [folder + "/111、Multica平台产物导出/sub.md"]: { content: "submodule-file\\n", mtime: dec15 },
    },
    Date.parse("2026-12-19T11:00:00Z"),
  );

  const mock = await setupMockGitHub({
    headSha: SHA_REMOTE_NEW,
    treeSha: SHA_TREE_NEW,
    headDateIso: dec19Remote,
    remoteFiles: {
      ".gitmodules": gitmodulesContent,
      "notes/a.md": remoteNoteA,
      "notes/b.md": remoteNoteB,
    },
    extraBlobs: {
      [shaBaseA]: baseNoteA,
      [shaBaseB]: baseNoteB,
    },
  });

  const dest: any = {
    id: "d1",
    repoOwner: "hanshou101",
    repoName: "2A-META",
    branch: "main",
    remoteFolder: "",
    lastSyncAt: oct13,
    lastSyncState: {
      baseCommitSha: SHA_OLD_BASE,
      baseTreeSha: "0000000000000000000000000000000000000000",
      files: {
        ".gitmodules": { sha: shaGitmodules, size: gitmodulesContent.length, mtime: oct13 },
        "notes/a.md": { sha: shaBaseA, size: baseNoteA.length, mtime: oct13 },
        "notes/b.md": { sha: shaBaseB, size: baseNoteB.length, mtime: oct13 },
      },
    },
  };
  const mapping: any = {
    id: "m-2a",
    name: "【双向】2A-META",
    vaultFolder: folder,
    direction: "both",
    autoMode: { kind: "off" },
    rewriteWikilinks: false,
    destinations: [dest],
  };

  let modalCalls = 0;
  let modalConflicts: any[] = [];
  let modalWarning: string | undefined;
  let userAction: "cancel" | "keep-remote" = "cancel";

  const engine = new SyncEngine({
    app: env.app,
    settings: {
      auth: { method: "pat", token: "ghp_test", provider: "github" },
      mappings: [mapping],
      defaultCommitTemplate: "sync",
      excludedPaths: [".git/**", ".easy-git-backup/**"],
      maxFileSizeBytes: 10 * 1024 * 1024,
      showNotifications: false,
      debugLogging: false,
      autoResolveByMtime: true,
      autoMergeText: true,
    },
    saveSettings: async () => undefined,
    resolveConflicts: async (_m, _d, conflicts, safetyWarning) => {
      modalCalls += 1;
      modalConflicts = conflicts.map((c) => ({ ...c }));
      modalWarning = safetyWarning;
      if (userAction === "cancel") return null;
      return conflicts.map((c) => ({ ...c, resolution: "keep-remote" }));
    },
  });

  // 4a. Cancel run: must NOT auto-resolve, must NOT 3-way-merge (resurrecting deleted line),
  // must open conflict modal with safetyWarning, and must leave remote & local untouched.
  const [resCancel] = await engine.syncMapping(mapping);
  assert.equal(resCancel.ok, false);
  assert.equal(modalCalls, 1, "Conflict modal must open when .git/HEAD drifted");
  assert.equal(resCancel.autoResolvedConflicts ?? 0, 0, "autoResolveByMtime must NOT resolve any conflict");
  assert.equal(resCancel.mergedConflicts ?? 0, 0, "Stale-base 3-way merge must NOT run (would resurrect deleted line)");
  assert.ok(modalWarning && modalWarning.includes("local Git repository"), "Modal must receive clear drift safety warning");
  assert.equal(resCancel.autoResolveSafetyWarning, modalWarning);
  assert.deepEqual(
    modalConflicts.map((c) => c.path).sort(),
    ["notes/a.md", "notes/b.md"],
    "Both drifted conflicts (including mtime-inverted notes/b.md and deletion-resurrection notes/a.md) must reach modal",
  );
  assert.equal(mock.writeRequests.length, 0, "Zero GitHub write API calls when cancelled");
  assert.equal(dest.lastSyncState.baseCommitSha, SHA_OLD_BASE, "lastSyncState unchanged when cancelled");
  assert.deepEqual(resCancel.ignoredSubmodules, [folder + "/111、Multica平台产物导出"]);

  // 4b. Keep-remote run: pulls newer remote, backs up local, persists post-pull mtime (S9) + localGitHeadSha.
  userAction = "keep-remote";
  const [resKeepRemote] = await engine.syncMapping(mapping);
  assert.equal(resKeepRemote.ok, true);
  assert.equal(mock.writeRequests.length, 0, "Keep-remote must not push anything to GitHub");
  assert.equal(decoder.decode(env.files.get(folder + "/notes/a.md")!.bytes), remoteNoteA);
  assert.equal(decoder.decode(env.files.get(folder + "/notes/b.md")!.bytes), remoteNoteB);
  assert.equal(resKeepRemote.backupsCreated, 2, "Both overwritten local files must be backed up");
  assert.equal(dest.lastSyncState.baseCommitSha, SHA_REMOTE_NEW);
  assert.equal(dest.lastSyncState.localGitHeadSha, SHA_LOCAL_GIT);
  assert.equal(
    dest.lastSyncState.files["notes/a.md"].mtime,
    env.files.get(folder + "/notes/a.md")!.mtime,
    "S9: pull-modify must persist post-write disk mtime, not stale pre-pull mtime",
  );
  assert.ok(
    dest.lastSyncState.files["notes/a.md"].mtime > dec15,
    "Persisted post-pull mtime must advance past pre-pull mtime",
  );
  assert.equal(
    dest.lastSyncState.files["111、Multica平台产物导出/sub.md"],
    undefined,
    "S10: Submodule files must never enter sync state",
  );
  resetMockHttp();
}

// ===========================================================================
// Part 5: Non-.git end-to-end tests — S5 (remote newer), S6 (disjoint merge
//         before mtime), S7 (overlapping conflict blocks mtime), S8 (dormant),
//         S11 (fresh binary local genuinely newer than remote)
// ===========================================================================
{
  const t0 = Date.now() - 4 * 60 * 60 * 1000; // 4h ago (fresh sync)
  const t1Remote = Date.now() - 2 * 60 * 60 * 1000; // 2h ago
  const t2LocalNewer = Date.now() - 10 * 60 * 1000; // 10m ago (> remote + 60s)
  const tEarlyLocalOlder = Date.now() - 3 * 60 * 60 * 1000; // 3h ago (< remote, > lastSync + 2s!)

  const baseDisjoint = "sec1\\n---\\nsec2\\n";
  const localDisjoint = "sec1-local\\n---\\nsec2\\n";
  const remoteDisjoint = "sec1\\n---\\nsec2-remote\\n";

  const baseOverlap = "same-line\\n";
  const localOverlap = "same-line-local\\n";
  const remoteOverlap = "same-line-remote\\n";

  const baseOlder = "v0\\n";
  const localOlder = "v1-desktop-older\\n";
  const remoteNewer = "v2-phone-newer\\n";

  const baseBin = "BIN-V0";
  const localBin = "BIN-LOCAL-NEW";
  const remoteBin = "BIN-REMOTE-OLD";

  const [shaBaseDisjoint, shaBaseOverlap, shaBaseOlder, shaBaseBin] = await Promise.all([
    computeGitBlobShaFromString(baseDisjoint),
    computeGitBlobShaFromString(baseOverlap),
    computeGitBlobShaFromString(baseOlder),
    computeGitBlobShaFromString(baseBin),
  ]);

  const env = new MemoryVaultEnv(
    {
      "notes/disjoint.md": { content: localDisjoint, mtime: t2LocalNewer },
      "notes/overlap.md": { content: localOverlap, mtime: t2LocalNewer },
      "notes/older-local.md": { content: localOlder, mtime: tEarlyLocalOlder },
      "notes/diagram.png": { content: localBin, mtime: t2LocalNewer },
    },
    Date.now(),
  );

  await setupMockGitHub({
    headSha: SHA_REMOTE_NEW,
    treeSha: SHA_TREE_NEW,
    headDateIso: new Date(t1Remote).toISOString(),
    remoteFiles: {
      "disjoint.md": remoteDisjoint,
      "overlap.md": remoteOverlap,
      "older-local.md": remoteNewer,
      "diagram.png": remoteBin,
    },
    extraBlobs: {
      [shaBaseDisjoint]: baseDisjoint,
      [shaBaseOverlap]: baseOverlap,
      [shaBaseOlder]: baseOlder,
      [shaBaseBin]: baseBin,
    },
  });

  const dest: any = {
    id: "d2",
    repoOwner: "u",
    repoName: "vault",
    branch: "main",
    remoteFolder: "",
    lastSyncAt: t0,
    lastSyncState: {
      baseCommitSha: SHA_OLD_BASE,
      baseTreeSha: "0000000000000000000000000000000000000000",
      files: {
        "disjoint.md": { sha: shaBaseDisjoint, size: baseDisjoint.length, mtime: t0 },
        "overlap.md": { sha: shaBaseOverlap, size: baseOverlap.length, mtime: t0 },
        "older-local.md": { sha: shaBaseOlder, size: baseOlder.length, mtime: t0 },
        "diagram.png": { sha: shaBaseBin, size: baseBin.length, mtime: t0 },
      },
    },
  };
  const mapping: any = {
    id: "m-plain",
    name: "Plain Vault",
    vaultFolder: "notes",
    direction: "both",
    autoMode: { kind: "off" },
    rewriteWikilinks: false,
    destinations: [dest],
  };

  let unresolvedAtModal: string[] = [];
  let resolvedByPrepass: Record<string, string | undefined> = {};

  const engine = new SyncEngine({
    app: env.app,
    settings: {
      auth: { method: "pat", token: "ghp_test", provider: "github" },
      mappings: [mapping],
      defaultCommitTemplate: "sync",
      excludedPaths: [".git/**", ".easy-git-backup/**"],
      maxFileSizeBytes: 10 * 1024 * 1024,
      showNotifications: false,
      debugLogging: false,
      autoResolveByMtime: true,
      autoMergeText: true,
    },
    saveSettings: async () => undefined,
    resolveConflicts: async (_m, _d, conflicts) => {
      for (const c of conflicts) {
        resolvedByPrepass[c.path] = c.resolution;
        if (!c.resolution) unresolvedAtModal.push(c.path);
      }
      return conflicts.map((c) => ({ ...c, resolution: c.resolution ?? "keep-remote" }));
    },
  });

  const [res] = await engine.syncMapping(mapping);
  assert.equal(res.ok, true, "Part 5 sync must succeed, got error: " + String(res.error));

  // S6: disjoint.md merged FIRST (preserving BOTH sec1-local AND sec2-remote!)
  assert.equal(res.mergedConflicts, 1, "S6: disjoint.md must be 3-way merged before mtime auto-resolve");
  assert.equal(
    decoder.decode(env.files.get("notes/disjoint.md")!.bytes),
    "sec1-local\\n---\\nsec2-remote\\n",
    "S6: merged disjoint.md must contain both local and remote edits",
  );

  // S11: diagram.png (binary, local mtime genuinely newer than remote + 60s, fresh sync) auto-resolved
  assert.equal(res.autoResolvedConflicts, 1, "S11: only diagram.png should auto-resolve by mtime");
  assert.equal(resolvedByPrepass["diagram.png"], "keep-local");

  // S5 + S7: older-local.md (older than remote) AND overlap.md (diff3 conflict) must reach modal!
  assert.deepEqual(
    unresolvedAtModal.sort(),
    ["older-local.md", "overlap.md"],
    "S5 & S7: remote-newer and overlapping-edit text files must stay unresolved for the user modal",
  );

  // S8: Re-test diagram.png with dormant lastSyncAt (> 7d) -> must NOT auto-resolve by mtime!
  const envDormant = new MemoryVaultEnv(
    { "notes/diagram.png": { content: localBin, mtime: t2LocalNewer } },
    Date.now(),
  );
  const dormantDest: any = {
    id: "d3",
    repoOwner: "u",
    repoName: "vault",
    branch: "main",
    remoteFolder: "",
    lastSyncAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
    lastSyncState: {
      baseCommitSha: SHA_OLD_BASE,
      baseTreeSha: "0000000000000000000000000000000000000000",
      files: {
        "diagram.png": { sha: shaBaseBin, size: baseBin.length, mtime: t0 },
      },
    },
  };
  const dormantMapping: any = { ...mapping, id: "m-dormant", destinations: [dormantDest] };
  let dormantModalCalled = false;
  let dormantWarning: string | undefined;
  const dormantEngine = new SyncEngine({
    app: envDormant.app,
    settings: {
      auth: { method: "pat", token: "ghp_test", provider: "github" },
      mappings: [dormantMapping],
      defaultCommitTemplate: "sync",
      excludedPaths: [".git/**", ".easy-git-backup/**"],
      maxFileSizeBytes: 10 * 1024 * 1024,
      showNotifications: false,
      debugLogging: false,
      autoResolveByMtime: true,
      autoMergeText: true,
    },
    saveSettings: async () => undefined,
    resolveConflicts: async (_m, _d, conflicts, safetyWarning) => {
      dormantModalCalled = true;
      dormantWarning = safetyWarning;
      assert.equal(conflicts.find((c) => c.path === "diagram.png")?.resolution, undefined);
      return null;
    },
  });
  const [resDormant] = await dormantEngine.syncMapping(dormantMapping);
  assert.equal(resDormant.ok, false);
  assert.equal(dormantModalCalled, true, "S8: dormant mapping must block mtime auto-resolve and open modal");
  assert.equal(resDormant.autoResolvedConflicts ?? 0, 0);
  assert.ok(dormantWarning && dormantWarning.includes("not synced recently"));

  resetMockHttp();
}
`;

const result = await build({
  configFile: false,
  root: repoRoot,
  publicDir: false,
  logLevel: "warn",
  ssr: { noExternal: true },
  plugins: [
    {
      name: "conflict-safety-regression-entry",
      enforce: "pre",
      resolveId(source, importer) {
        if (source === ENTRY) return ENTRY;
        if (importer === ENTRY && source.startsWith("./")) {
          return this.resolve(path.join(repoRoot, source), undefined, { skipSelf: true });
        }
        return null;
      },
      load: (id) => (id === ENTRY ? testSource : null),
    },
    {
      name: "obsidian-stub",
      enforce: "pre",
      resolveId: (source) => (source === "obsidian" ? OBSIDIAN_STUB : null),
      load: (id) =>
        id === OBSIDIAN_STUB
          ? `
            export class TFolder {
              constructor(path = "") { this.path = path; this.children = []; }
            }
            export class TFile {}
            export class Notice { constructor() {} }
            export function normalizePath(path) {
              return path.replace(/\\\\/g, "/").replace(/^\\/+/, "");
            }
            let handler = async () => ({ status: 200, text: "{}" });
            export function setMockHttpHandler(fn) { handler = fn; }
            export function resetMockHttp() { handler = async () => ({ status: 200, text: "{}" }); }
            export async function requestUrl(options) {
              const res = await handler(options);
              return { headers: {}, ...res };
            }
          `
          : null,
    },
  ],
  build: {
    ssr: true,
    write: false,
    emptyOutDir: false,
    copyPublicDir: false,
    target: "node20",
    minify: false,
    reportCompressedSize: false,
    rolldownOptions: { input: ENTRY, output: { format: "esm", codeSplitting: false } },
  },
});

const output = (Array.isArray(result) ? result : [result]).flatMap((entry) => entry.output);
assert.equal(output.length, 1);
assert.equal(output[0].type, "chunk");
const encoded = Buffer.from(output[0].code).toString("base64");
await import(`data:text/javascript;base64,${encoded}`);
console.log("Conflict safety regression checks passed");
