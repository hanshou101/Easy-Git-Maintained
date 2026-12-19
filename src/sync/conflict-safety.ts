import {
  ConflictEntry,
  FileSyncRecord,
  LastSyncState,
  LocalFileEntry,
} from "../types";

/** Filesystem mtime jitter tolerance against this machine's last-sync mtime. */
export const MTIME_LOCAL_GRACE_MS = 2_000;

/** Cross-device clock-skew margin against the remote branch head commit timestamp. */
export const MTIME_REMOTE_CLOCK_SKEW_MS = 60_000;

/**
 * Maximum age of a destination's last sync before mtime-based auto-resolution
 * refuses to silently overwrite remote changes. Long-dormant mappings fall
 * back to 3-way merge (if safe) or the conflict modal.
 */
export const AUTO_RESOLVE_MAX_SYNC_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_SYMREF_DEPTH = 5;
const HEX_COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

export interface GitHeadAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
}

export type LocalGitHead =
  | { kind: "none" }
  | { kind: "commit"; commitSha: string; gitDir: string }
  | { kind: "unreadable"; gitDir: string; reason: string };

export type ConflictAutoResolveGuardReason =
  | "git-head-drifted"
  | "git-head-unreadable"
  | "git-head-out-of-sync"
  | "stale-sync-state"
  | "missing-remote-timestamp";

export interface ConflictSafetyAssessment {
  allowAutoResolveByMtime: boolean;
  allowThreeWayMerge: boolean;
  reasons: ConflictAutoResolveGuardReason[];
  localGitHead: LocalGitHead;
  /** Human-readable explanation shown when an automatic pass is skipped for safety. */
  warning?: string;
}

export interface AssessConflictSafetyInput {
  localGitHead: LocalGitHead;
  lastSyncState: LastSyncState | undefined;
  lastSyncAt: number | undefined;
  remoteCommitTimestampMs: number | undefined;
  nowMs?: number;
}

export interface AutoResolveByMtimeOptions {
  remoteCommitTimestampMs?: number;
  /** Conflict paths that already failed 3-way merge (overlapping edits or fetch error). */
  skipPaths?: ReadonlySet<string>;
}

/**
 * Walk from `vaultFolder` up to the vault root looking for the nearest
 * enclosing `.git` directory or gitdir pointer file, then resolve its `HEAD`
 * commit SHA using pure adapter I/O (works on both desktop and mobile).
 */
export async function resolveLocalGitHead(
  adapter: GitHeadAdapter,
  vaultFolder: string,
): Promise<LocalGitHead> {
  const candidates = ancestorFolders(vaultFolder);
  for (const folder of candidates) {
    const dotGit = joinVaultPath(folder, ".git");
    const headInsideDir = joinVaultPath(dotGit, "HEAD");

    try {
      if (await adapter.exists(headInsideDir)) {
        return await readGitHeadFromDir(adapter, dotGit);
      }
      if (await adapter.exists(dotGit)) {
        const rawPointer = await adapter.read(dotGit);
        const match = rawPointer.match(/^gitdir:\s*(.+)$/im);
        if (!match) {
          return { kind: "unreadable", gitDir: dotGit, reason: "invalid-git-entry" };
        }
        const resolved = resolveRelativeVaultPath(folder, match[1].trim());
        if (resolved === null) {
          return { kind: "unreadable", gitDir: dotGit, reason: "external-gitdir" };
        }
        return await readGitHeadFromDir(adapter, resolved);
      }
    } catch {
      return { kind: "unreadable", gitDir: dotGit, reason: "read-error" };
    }
  }
  return { kind: "none" };
}

/**
 * Decide whether `tryThreeWayMerges` and `autoResolveByMtime` are safe to run
 * on `both-edited` conflicts for this destination.
 */
export function assessConflictSafety(
  input: AssessConflictSafetyInput,
): ConflictSafetyAssessment {
  const { localGitHead, lastSyncState, lastSyncAt, remoteCommitTimestampMs } = input;
  const now = input.nowMs ?? Date.now();

  let allowAutoResolveByMtime = true;
  let allowThreeWayMerge = true;
  const reasons: ConflictAutoResolveGuardReason[] = [];

  if (lastSyncState) {
    if (localGitHead.kind === "unreadable") {
      allowAutoResolveByMtime = false;
      allowThreeWayMerge = false;
      reasons.push("git-head-unreadable");
    } else if (localGitHead.kind === "commit") {
      const current = localGitHead.commitSha.toLowerCase();
      const recordedBase = lastSyncState.baseCommitSha?.toLowerCase();
      const recordedLocal = lastSyncState.localGitHeadSha?.toLowerCase();

      const headMovedExternally = recordedLocal
        ? current !== recordedLocal && current !== recordedBase
        : Boolean(recordedBase && current !== recordedBase);

      if (headMovedExternally) {
        allowAutoResolveByMtime = false;
        allowThreeWayMerge = false;
        reasons.push("git-head-drifted");
      } else if (recordedBase && current !== recordedBase) {
        // Local .git/HEAD didn't advance since Easy Git's last sync, so
        // lastSyncState's base blobs are still valid for 3-way merge, but
        // local .git is at a different commit than the remote base — file-level
        // git operations (checkout/reset) can bump mtimes on stale content.
        allowAutoResolveByMtime = false;
        reasons.push("git-head-out-of-sync");
      }
    }
  }

  if (
    lastSyncAt === undefined ||
    !Number.isFinite(lastSyncAt) ||
    now - lastSyncAt > AUTO_RESOLVE_MAX_SYNC_AGE_MS
  ) {
    allowAutoResolveByMtime = false;
    reasons.push("stale-sync-state");
  }

  if (
    remoteCommitTimestampMs === undefined ||
    !Number.isFinite(remoteCommitTimestampMs)
  ) {
    allowAutoResolveByMtime = false;
    reasons.push("missing-remote-timestamp");
  }

  const warning = buildSafetyWarning(reasons, localGitHead, lastSyncState);

  return {
    allowAutoResolveByMtime,
    allowThreeWayMerge,
    reasons,
    localGitHead,
    warning,
  };
}

/**
 * Auto-resolve `both-edited` conflicts where the local file's mtime is
 * decisively newer than BOTH the mtime recorded in `lastSyncState` AND the
 * remote branch head commit timestamp.
 *
 * Mutates `conflicts` in place to set `resolution: "keep-local"` only when all
 * safety predicates hold; returns 0 if `remoteCommitTimestampMs` is unavailable.
 */
export function autoResolveByMtime(
  conflicts: ConflictEntry[],
  localFiles: Record<string, LocalFileEntry>,
  lastState: Record<string, FileSyncRecord>,
  options: AutoResolveByMtimeOptions,
): number {
  const remoteTs = options.remoteCommitTimestampMs;
  if (remoteTs === undefined || !Number.isFinite(remoteTs)) {
    return 0;
  }
  let count = 0;
  for (const c of conflicts) {
    if (c.resolution) continue;
    if (c.kind !== "both-edited") continue;
    if (options.skipPaths?.has(c.path)) continue;
    const local = localFiles[c.path];
    const last = lastState[c.path];
    if (!local?.mtime || !last?.mtime) continue;
    const newerThanLast = local.mtime > last.mtime + MTIME_LOCAL_GRACE_MS;
    const newerThanRemote = local.mtime > remoteTs + MTIME_REMOTE_CLOCK_SKEW_MS;
    if (newerThanLast && newerThanRemote) {
      c.resolution = "keep-local";
      count += 1;
    }
  }
  return count;
}

async function readGitHeadFromDir(
  adapter: GitHeadAdapter,
  gitDir: string,
): Promise<LocalGitHead> {
  const headPath = joinVaultPath(gitDir, "HEAD");
  if (!(await adapter.exists(headPath))) {
    return { kind: "unreadable", gitDir, reason: "missing-head" };
  }

  const commonGitDir = await readCommonGitDir(adapter, gitDir);
  let raw = (await adapter.read(headPath)).trim();

  for (let depth = 0; depth < MAX_SYMREF_DEPTH; depth += 1) {
    if (HEX_COMMIT_RE.test(raw)) {
      return { kind: "commit", commitSha: raw.toLowerCase(), gitDir };
    }
    const refMatch = raw.match(/^ref:\s*(.+)$/i);
    if (!refMatch) {
      return { kind: "unreadable", gitDir, reason: "unrecognized-head" };
    }
    const refName = refMatch[1].trim().replace(/\\/g, "/");
    if (!isSafeRefName(refName)) {
      return { kind: "unreadable", gitDir, reason: "invalid-ref" };
    }
    const resolved = await readGitRefValue(adapter, gitDir, commonGitDir, refName);
    if (!resolved) {
      return { kind: "unreadable", gitDir, reason: "unresolved-ref" };
    }
    raw = resolved.trim();
  }

  return { kind: "unreadable", gitDir, reason: "symref-loop" };
}

async function readCommonGitDir(
  adapter: GitHeadAdapter,
  gitDir: string,
): Promise<string | null> {
  const commonPath = joinVaultPath(gitDir, "commondir");
  try {
    if (!(await adapter.exists(commonPath))) return null;
    const target = (await adapter.read(commonPath)).trim();
    if (!target) return null;
    return resolveRelativeVaultPath(gitDir, target);
  } catch {
    return null;
  }
}

async function readGitRefValue(
  adapter: GitHeadAdapter,
  gitDir: string,
  commonGitDir: string | null,
  refName: string,
): Promise<string | null> {
  const searchDirs = commonGitDir && commonGitDir !== gitDir
    ? [gitDir, commonGitDir]
    : [gitDir];

  for (const dir of searchDirs) {
    const loosePath = joinVaultPath(dir, refName);
    if (await adapter.exists(loosePath)) {
      return await adapter.read(loosePath);
    }
  }

  for (const dir of searchDirs) {
    const packedPath = joinVaultPath(dir, "packed-refs");
    if (await adapter.exists(packedPath)) {
      const packed = await adapter.read(packedPath);
      const found = lookupPackedRef(packed, refName);
      if (found) return found;
    }
  }

  return null;
}

function lookupPackedRef(content: string, refName: string): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const sep = line.indexOf(" ");
    if (sep <= 0) continue;
    const sha = line.slice(0, sep);
    const name = line.slice(sep + 1).trim();
    if (name === refName && HEX_COMMIT_RE.test(sha)) {
      return sha;
    }
  }
  return null;
}

function isSafeRefName(refName: string): boolean {
  if (!refName || refName.startsWith("/") || /^[a-zA-Z]:/.test(refName)) {
    return false;
  }
  const parts = refName.split("/");
  return parts.every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function ancestorFolders(vaultFolder: string): string[] {
  const normalized = normalizeVaultFolder(vaultFolder);
  if (!normalized) return [""];
  const parts = normalized.split("/");
  const out: string[] = [];
  for (let i = parts.length; i >= 1; i -= 1) {
    out.push(parts.slice(0, i).join("/"));
  }
  out.push("");
  return out;
}

function normalizeVaultFolder(folder: string): string {
  const trimmed = folder.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return trimmed;
}

function joinVaultPath(base: string, child: string): string {
  const b = base.replace(/^\/+|\/+$/g, "");
  const c = child.replace(/^\/+/, "");
  return b ? `${b}/${c}` : c;
}

function resolveRelativeVaultPath(baseDir: string, target: string): string | null {
  const unix = target.replace(/\\/g, "/");
  if (!unix || unix.startsWith("/") || /^[a-zA-Z]:/.test(unix)) {
    return null;
  }
  const stack = baseDir ? baseDir.split("/").filter(Boolean) : [];
  for (const seg of unix.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join("/");
}

function buildSafetyWarning(
  reasons: ConflictAutoResolveGuardReason[],
  localGitHead: LocalGitHead,
  lastSyncState: LastSyncState | undefined,
): string | undefined {
  if (reasons.length === 0) return undefined;
  if (reasons.includes("git-head-drifted")) {
    const headShort =
      localGitHead.kind === "commit" ? localGitHead.commitSha.slice(0, 7) : "unknown";
    const baseShort = (
      lastSyncState?.localGitHeadSha ?? lastSyncState?.baseCommitSha
    )?.slice(0, 7);
    return (
      `Automatic conflict resolution (mtime & 3-way merge) was paused for safety: ` +
      `the local Git repository (${localGitHead.kind === "none" ? ".git" : localGitHead.gitDir}) ` +
      `moved to ${headShort}${baseShort ? ` since Easy Git's last sync at ${baseShort}` : ""}. ` +
      `Review each conflict below to avoid overwriting newer remote changes.`
    );
  }
  if (reasons.includes("git-head-unreadable")) {
    return (
      `Automatic conflict resolution (mtime & 3-way merge) was paused for safety: ` +
      `a local Git repository was detected, but its HEAD commit could not be verified. ` +
      `Review each conflict below manually.`
    );
  }
  if (reasons.includes("git-head-out-of-sync")) {
    return (
      `Automatic mtime conflict resolution was paused for safety because the local Git HEAD ` +
      `differs from Easy Git's last synced commit. Review each remaining conflict below.`
    );
  }
  if (reasons.includes("stale-sync-state")) {
    return (
      `Automatic mtime conflict resolution was paused for safety because this mapping ` +
      `has not synced recently. Review each remaining conflict below.`
    );
  }
  if (reasons.includes("missing-remote-timestamp")) {
    return (
      `Automatic mtime conflict resolution was paused for safety because the remote commit ` +
      `timestamp could not be determined. Review each remaining conflict below.`
    );
  }
  return undefined;
}
