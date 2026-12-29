// Uploads: the files of a torrent pushed to the daemon over its HTTP API.
//
// /add takes a torrent somebody else can serve. A torrent made in a browser
// from the member's own files has nobody else: its magnet would sit at zero
// forever, on a seedbox that was meant to be its first seed. So the bytes come
// here instead. The caller registers the .torrent, PUTs each file to the place
// the torrent says it goes under the download dir, and calls finish, which
// hands the .torrent (not a magnet) to the queue: the engine checks the files
// already on disk against the piece hashes and seeds, the same trick as
// daemon/seed.ts.
//
// Resume is a stat. A file is only ever written front to back with no holes,
// so its size on disk is how much of it has arrived, and that is what a
// listing reports as `have`.
//
// The paths written here come out of an uploaded .torrent, so they are held to
// the torrent's own segments and to the download dir: see readUpload and
// openForUpload.

import { constants, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import parseTorrent from "parse-torrent";
import { uploadsDir } from "../config/paths";
import { torrentMetaExists } from "../download/persist";
import { OWNER_ONLY } from "../util/atomic";
import { addInput, type Runtime } from "./runtime";

export interface UploadResponse {
  status: number;
  body: Record<string, unknown>;
}

type Statfs = (dir: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;

// What a test swaps out: where the registered .torrent files are kept, and
// how free space is read.
export interface UploadEnv {
  dir?: string;
  statfs?: Statfs;
}

export type UploadState = "open" | "checking" | "seeding";

export interface UploadFile {
  index: number;
  // The torrent's own path: its name, then the file's segments.
  segments: string[];
  // Where the engine keeps it under the download dir (see RESERVED).
  disk: string[];
  length: number;
}

export interface UploadRecord {
  infoHash: string;
  name: string;
  totalBytes: number;
  files: UploadFile[];
}

// An upload may fill the disk to within this much of full and no further: the
// daemon's own state, and every download already running, share the volume.
export const RESERVE_BYTES = 2 * 1024 * 1024 * 1024;

// Same ceiling as sources/torrentFile.ts: a .torrent is metadata.
const MAX_TORRENT_BYTES = 16 * 1024 * 1024;

// What the engine's file store (fs-chunk-store) strips from a file's own name
// before it opens it; folder names are left alone. A file uploaded under the
// torrent's spelling of a name with a "?" or ":" in it would never be found by
// the check, so the same mapping is applied here. upload.test.ts holds this to
// the store itself.
const RESERVED = /[<>:"/\\|?*\u0000-\u001F]/g;

// One path component, as a .torrent may name it. Anything that could step out
// of its folder, or be read as two components, is refused outright rather
// than cleaned: a torrent that needs cleaning was not made by our web app.
function safeSegment(segment: string): boolean {
  return (
    segment !== "" &&
    segment !== "." &&
    segment !== ".." &&
    !/[/\\\0]/.test(segment) &&
    Buffer.byteLength(segment) <= 255
  );
}

const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");

type ReadResult = { ok: true; record: UploadRecord } | { ok: false; reason: "invalid" | "unsafe" };

const INVALID: ReadResult = { ok: false, reason: "invalid" };
const UNSAFE: ReadResult = { ok: false, reason: "unsafe" };

// Read a .torrent into the list of files an upload will write.
//
// parse-torrent joins each file's path with path.join, which quietly folds a
// ".." into the name before it, so its joined string cannot be trusted to say
// what the torrent asked for. The segments are read from the raw info
// dictionary instead, each one is checked on its own, and the result must
// still agree with parse-torrent, because that string is what the engine
// opens.
export async function readUpload(bytes: Uint8Array): Promise<ReadResult> {
  if (bytes.length === 0 || bytes.length > MAX_TORRENT_BYTES) return INVALID;
  // A bencoded dictionary; 20 bytes of anything is an info hash to parse-torrent.
  if (bytes[0] !== 0x64 || bytes.length === 20) return INVALID;
  let parsed: Awaited<ReturnType<typeof parseTorrent>>;
  try {
    parsed = await parseTorrent(bytes);
  } catch {
    return INVALID;
  }
  const infoHash = parsed.infoHash?.toLowerCase();
  const info = parsed.info;
  const joined = parsed.files;
  if (!infoHash || !/^[0-9a-f]{40}$/.test(infoHash) || !info || !Array.isArray(joined)) return INVALID;

  // The same two keys, in the same order, that parse-torrent reads.
  const rawName = info["name.utf-8"] || info.name;
  if (!(rawName instanceof Uint8Array)) return INVALID;
  const name = text(rawName);

  const entries: { segments: string[]; length: unknown }[] = [];
  if (info.files) {
    if (!Array.isArray(info.files)) return INVALID;
    for (const entry of info.files as unknown[]) {
      if (!entry || typeof entry !== "object") return INVALID;
      const file = entry as Record<string, unknown>;
      const raw = file["path.utf-8"] || file.path;
      const list = raw instanceof Uint8Array ? [raw] : raw;
      if (!Array.isArray(list) || list.length === 0) return UNSAFE;
      if (!list.every((segment): segment is Uint8Array => segment instanceof Uint8Array)) return UNSAFE;
      entries.push({ segments: [name, ...list.map(text)], length: file.length });
    }
  } else {
    entries.push({ segments: [name], length: info.length });
  }
  if (entries.length === 0 || entries.length !== joined.length) return INVALID;

  const files: UploadFile[] = [];
  const taken = new Set<string>();
  const folders = new Set<string>();
  let totalBytes = 0;
  for (const [index, entry] of entries.entries()) {
    const { segments, length } = entry;
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return INVALID;
    if (!segments.every(safeSegment)) return UNSAFE;
    if (path.join(...segments) !== joined[index]!.path) return UNSAFE;
    const last = segments[segments.length - 1]!.replace(RESERVED, "");
    if (!safeSegment(last)) return UNSAFE;
    const disk = [...segments.slice(0, -1), last];
    // Two files at one place on disk, or a file where another file's folder
    // has to be.
    const at = disk.join("/");
    if (taken.has(at) || folders.has(at)) return UNSAFE;
    for (let depth = 1; depth < disk.length; depth++) {
      const folder = disk.slice(0, depth).join("/");
      if (taken.has(folder)) return UNSAFE;
      folders.add(folder);
    }
    taken.add(at);
    files.push({ index, segments, disk, length });
    totalBytes += length;
  }
  if (!Number.isSafeInteger(totalBytes)) return INVALID;
  return { ok: true, record: { infoHash, name, totalBytes, files } };
}

// Where a file goes under the download dir, or null if that would not be
// strictly inside it. readUpload has already refused every segment that could
// make it so; this is the same question asked of the finished path.
export function diskPath(root: string, file: UploadFile): string | null {
  const full = path.resolve(root, ...file.disk);
  const rel = path.relative(root, full);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return full;
}

const rootOf = (runtime: Runtime): string => path.resolve(runtime.downloadDir);

// --- the stored record ------------------------------------------------------

const dirOf = (env: UploadEnv): string => env.dir ?? uploadsDir;

const recordPath = (env: UploadEnv, hash: string): string => path.join(dirOf(env), `${hash}.torrent`);

// Parsed once: a PUT arrives per chunk, and a torrent of many pieces is not
// something to decode for each of them.
const records = new Map<string, UploadRecord>();

const cacheKey = (env: UploadEnv, hash: string): string => `${dirOf(env)}\0${hash}`;

async function loadRecord(env: UploadEnv, hash: string): Promise<UploadRecord | null> {
  const key = cacheKey(env, hash);
  const cached = records.get(key);
  if (cached) return cached;
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(recordPath(env, hash));
  } catch {
    return null;
  }
  const read = await readUpload(new Uint8Array(bytes));
  if (!read.ok || read.record.infoHash !== hash) return null;
  records.set(key, read.record);
  return read.record;
}

async function storeRecord(env: UploadEnv, record: UploadRecord, bytes: Uint8Array): Promise<void> {
  await fs.mkdir(dirOf(env), { recursive: true });
  const file = recordPath(env, record.infoHash);
  const tmp = `${file}.tmp`;
  // Owner only, as every kept .torrent is: a private one carries a passkey.
  await fs.writeFile(tmp, bytes, { mode: OWNER_ONLY });
  await fs.rename(tmp, file);
  records.set(cacheKey(env, record.infoHash), record);
}

// --- state ------------------------------------------------------------------

// Where the torrent stands with the queue.
//
//   open      not in the queue, or there as a magnet still waiting for its
//             metadata. Uploads are taken.
//   checking  in the queue with its metadata: the engine has the files.
//   seeding   finished (a seed, or in history).
//
// A download whose .torrent the daemon already holds counts as having its
// metadata. That is the moment after finish: the queue starts from the stored
// file, and reports the metadata a beat later. A PUT let through in between
// would write under the check.
export function uploadState(runtime: Runtime, hash: string): { state: UploadState; progress: number } {
  const queue = runtime.queue;
  const item = queue.getItems().find((it) => it.id === hash);
  if (item) {
    return item.files !== undefined || torrentMetaExists(hash)
      ? { state: "checking", progress: item.progress }
      : { state: "open", progress: 0 };
  }
  if (queue.getSeed(hash) || queue.getHistory().some((h) => h.id === hash)) {
    return { state: "seeding", progress: 100 };
  }
  return { state: "open", progress: 0 };
}

// The name deleteSeedData would remove for a torrent called this.
const entryKey = (name: string): string => path.basename(name.trim());

// Another torrent the daemon knows keeps its data in the same top-level entry
// of this download dir. Writing an upload there would overwrite that torrent's
// files, and deleting the upload would delete them, so neither is done.
function nameTaken(runtime: Runtime, record: UploadRecord): boolean {
  const root = rootOf(runtime);
  const top = entryKey(record.files[0]!.disk[0]!);
  const queue = runtime.queue;
  for (const other of [...queue.getItems(), ...queue.getSeeds(), ...queue.getHistory()]) {
    if (other.id === record.infoHash || !other.dir || path.resolve(other.dir) !== root) continue;
    const theirs = entryKey(other.name);
    // Theirs may be a single file, kept under its name less the reserved
    // characters.
    if (theirs === top || theirs.replace(RESERVED, "") === top) return true;
  }
  return false;
}

// A record this old with nothing on disk and no torrent behind it is an upload
// somebody registered and walked away from. It stops holding its name.
export const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;

// Another upload already registered under the same top-level entry.
//
// nameTaken covers torrents the queue knows. Two uploads that are both still
// open are known to nobody but this module, and one download dir is all a
// daemon has: two members who each call their torrent "album" would write into
// the same folder, and each would see the other's bytes as its own `have`. The
// first to register holds the name until its upload is deleted or goes stale.
async function nameHeldByUpload(runtime: Runtime, env: UploadEnv, record: UploadRecord): Promise<boolean> {
  let names: string[];
  try {
    names = await fs.readdir(dirOf(env));
  } catch {
    return false;
  }
  const root = rootOf(runtime);
  const top = record.files[0]!.disk[0]!;
  for (const file of names) {
    const hash = /^([0-9a-f]{40})\.torrent$/.exec(file)?.[1];
    if (!hash || hash === record.infoHash) continue;
    const other = await loadRecord(env, hash);
    if (!other || other.files[0]!.disk[0] !== top) continue;
    // One the queue has is nameTaken's to judge, by where its data really is.
    if (uploadState(runtime, hash).state !== "open") continue;
    const onDisk = await fs.lstat(path.join(root, top)).then(
      () => true,
      () => false,
    );
    const age = await fs.stat(recordPath(env, hash)).then(
      (st) => Date.now() - st.mtimeMs,
      () => Infinity,
    );
    if (onDisk || age < STALE_UPLOAD_MS) return true;
  }
  return false;
}

// --- the files on disk ------------------------------------------------------

// A file's size on disk: -1 when it is absent, or when what is there is not a
// regular file (a link is not followed).
async function sizeOnDisk(root: string, file: UploadFile): Promise<number> {
  const at = diskPath(root, file);
  if (!at) return -1;
  try {
    const st = await fs.lstat(at);
    return st.isFile() ? st.size : -1;
  } catch {
    return -1;
  }
}

async function sizesOnDisk(root: string, record: UploadRecord): Promise<number[]> {
  const sizes: number[] = [];
  const BATCH = 64;
  for (let i = 0; i < record.files.length; i += BATCH) {
    const batch = record.files.slice(i, i + BATCH);
    sizes.push(...(await Promise.all(batch.map((file) => sizeOnDisk(root, file)))));
  }
  return sizes;
}

function fileRow(file: UploadFile, size: number): Record<string, unknown> {
  return {
    index: file.index,
    // The torrent's own path, forward slashes on every platform. Never the
    // place on this machine.
    path: file.segments.join("/"),
    length: file.length,
    have: Math.min(Math.max(size, 0), file.length),
  };
}

async function listing(runtime: Runtime, record: UploadRecord, sizes?: number[]): Promise<Record<string, unknown>> {
  const on = sizes ?? (await sizesOnDisk(rootOf(runtime), record));
  return {
    ok: true,
    infoHash: record.infoHash,
    name: record.name,
    totalBytes: record.totalBytes,
    ...uploadState(runtime, record.infoHash),
    files: record.files.map((file, i) => fileRow(file, on[i]!)),
  };
}

class NotRegular extends Error {}

// Walk down to the file's folder, making what is missing. Every step has to be
// a real directory: a link standing in for one would carry the write somewhere
// the path does not say.
async function folderFor(root: string, file: UploadFile): Promise<void> {
  await fs.mkdir(root, { recursive: true });
  let dir = root;
  for (const segment of file.disk.slice(0, -1)) {
    dir = path.join(dir, segment);
    let st = await fs.lstat(dir).catch(() => null);
    if (!st) {
      await fs.mkdir(dir).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST") throw e;
      });
      st = await fs.lstat(dir);
    }
    if (!st.isDirectory()) throw new NotRegular();
  }
}

// Open a file of the upload for writing, creating it if need be and never
// truncating it. O_NOFOLLOW refuses a link in the file's own place, and
// O_NONBLOCK keeps a FIFO left there from holding the open forever.
async function openForUpload(root: string, file: UploadFile): Promise<FileHandle> {
  const at = diskPath(root, file);
  if (!at) throw new NotRegular();
  await folderFor(root, file);
  const flags =
    constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle: FileHandle;
  try {
    handle = await fs.open(at, flags, 0o666);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EISDIR" || code === "ENXIO" || code === "EMLINK") throw new NotRegular();
    throw e;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new NotRegular();
  } catch (e) {
    await handle.close().catch(() => {});
    throw e;
  }
  return handle;
}

async function writeAll(handle: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  let done = 0;
  while (done < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, done, chunk.length - done, position + done);
    done += bytesWritten;
  }
}

// --- locks ------------------------------------------------------------------

// Files with a PUT in flight, by info hash; and the uploads being finished or
// deleted. One writer to a file, and nothing written under a finish.
const writing = new Map<string, Set<number>>();
const closing = new Set<string>();

// --- responses --------------------------------------------------------------

const NO_UPLOAD: UploadResponse = { status: 404, body: { error: "no such upload" } };
const INVALID_TORRENT: UploadResponse = { status: 400, body: { error: "invalid .torrent" } };
const UNSAFE_PATH: UploadResponse = { status: 400, body: { error: "unsafe file path in torrent" } };
const NO_SPACE: UploadResponse = { status: 507, body: { error: "not enough free disk space" } };
const BUSY: UploadResponse = { status: 409, body: { error: "busy" } };
const NAME_TAKEN: UploadResponse = {
  status: 409,
  body: { error: "name already in use by another torrent" },
};
const NOT_REGULAR: UploadResponse = {
  status: 409,
  body: { error: "path on disk is not a regular file" },
};

// --- the routes -------------------------------------------------------------

// POST /upload. Registering the same torrent again is fine and answers with
// the same listing, which is how a caller picks an upload back up.
export async function registerUpload(
  runtime: Runtime,
  bytes: Uint8Array,
  env: UploadEnv = {},
): Promise<UploadResponse> {
  const read = await readUpload(bytes);
  if (!read.ok) return read.reason === "unsafe" ? UNSAFE_PATH : INVALID_TORRENT;
  const record = read.record;
  const root = rootOf(runtime);
  if (record.files.some((file) => diskPath(root, file) === null)) return UNSAFE_PATH;
  if (nameTaken(runtime, record)) return NAME_TAKEN;
  if (await nameHeldByUpload(runtime, env, record)) return NAME_TAKEN;

  const sizes = await sizesOnDisk(root, record);
  // Nothing more is written once the queue has it, so there is nothing to
  // find room for.
  if (uploadState(runtime, record.infoHash).state === "open") {
    const onDisk = record.files.reduce((sum, file, i) => sum + Math.min(Math.max(sizes[i]!, 0), file.length), 0);
    await fs.mkdir(root, { recursive: true }).catch(() => {});
    let free: number | null = null;
    try {
      const st = await (env.statfs ?? fs.statfs)(root);
      free = Number(st.bavail) * Number(st.bsize);
    } catch {
      // A filesystem that will not say is not a reason to refuse.
    }
    if (free !== null && Number.isFinite(free) && record.totalBytes - onDisk > free - RESERVE_BYTES) {
      return NO_SPACE;
    }
  }

  await storeRecord(env, record, bytes);
  return { status: 200, body: await listing(runtime, record, sizes) };
}

// GET /upload/<hash>.
export async function getUpload(runtime: Runtime, hash: string, env: UploadEnv = {}): Promise<UploadResponse> {
  const record = await loadRecord(env, hash);
  if (!record) return NO_UPLOAD;
  return { status: 200, body: await listing(runtime, record) };
}

// PUT /upload/<hash>/<index>?offset=<n>. The body is written as it arrives,
// each chunk awaited before the next is read, so a slow disk slows the sender
// instead of filling memory.
//
// Null means the body stopped before its end: whatever arrived is kept, and
// there is nobody left to answer.
export async function putUpload(
  runtime: Runtime,
  hash: string,
  index: number,
  offset: number,
  body: AsyncIterable<Uint8Array>,
  contentLength?: number,
  env: UploadEnv = {},
): Promise<UploadResponse | null> {
  const record = await loadRecord(env, hash);
  if (!record) return NO_UPLOAD;
  const file = Number.isInteger(index) ? record.files[index] : undefined;
  if (!file) return { status: 404, body: { error: "no such file" } };
  if (!Number.isSafeInteger(offset) || offset < 0) return { status: 400, body: { error: "invalid offset" } };

  // From here to the lock nothing is awaited, so no other request can come
  // between a check and the lock it leads to.
  if (uploadState(runtime, hash).state !== "open") {
    return { status: 409, body: { error: "torrent already added" } };
  }
  if (nameTaken(runtime, record)) return NAME_TAKEN;
  const declared = contentLength !== undefined && Number.isSafeInteger(contentLength) ? contentLength : 0;
  if (offset + declared > file.length) return { status: 413, body: { error: "past the end of the file" } };
  const held = writing.get(hash) ?? new Set<number>();
  if (closing.has(hash) || held.has(index)) return BUSY;
  held.add(index);
  writing.set(hash, held);

  let handle: FileHandle | null = null;
  try {
    try {
      handle = await openForUpload(rootOf(runtime), file);
    } catch (e) {
      if (e instanceof NotRegular) return NOT_REGULAR;
      throw e;
    }
    const before = (await handle.stat()).size;
    // No holes: everything before the size on disk has arrived, and that is
    // only true while nothing is ever written beyond it.
    if (offset > before) {
      return {
        status: 409,
        body: { error: "offset beyond what is on disk", have: Math.min(before, file.length) },
      };
    }

    let position = offset;
    let over = false;
    let cut = false;
    let failed: NodeJS.ErrnoException | null = null;
    try {
      for await (const chunk of body) {
        if (chunk.length === 0) continue;
        if (position + chunk.length > file.length) {
          over = true;
          break;
        }
        try {
          await writeAll(handle, chunk, position);
        } catch (e) {
          failed = e as NodeJS.ErrnoException;
          break;
        }
        position += chunk.length;
      }
    } catch {
      cut = true;
    }
    if (cut) return null;
    if (failed) return failed.code === "ENOSPC" ? NO_SPACE : { status: 500, body: { error: "write failed" } };
    if (over) return { status: 413, body: { error: "past the end of the file" } };
    const after = (await handle.stat()).size;
    return { status: 200, body: { ok: true, index, have: Math.min(after, file.length) } };
  } finally {
    await handle?.close().catch(() => {});
    held.delete(index);
    if (held.size === 0) writing.delete(hash);
  }
}

// POST /upload/<hash>/finish. Every file has to be whole on disk; then the
// .torrent goes to the queue, which checks them and seeds.
export async function finishUpload(
  runtime: Runtime,
  hash: string,
  seedTimeMs?: number,
  env: UploadEnv = {},
): Promise<UploadResponse> {
  const record = await loadRecord(env, hash);
  if (!record) return NO_UPLOAD;
  if (closing.has(hash) || writing.has(hash)) return BUSY;
  if (nameTaken(runtime, record)) return NAME_TAKEN;
  closing.add(hash);
  try {
    const root = rootOf(runtime);
    const sizes = await sizesOnDisk(root, record);
    // An empty file has no bytes to send, so nothing ever made it. It is made
    // here: the engine does not create one either, and a torrent is its files.
    for (const file of record.files) {
      if (file.length !== 0 || sizes[file.index] !== -1) continue;
      try {
        await (await openForUpload(root, file)).close();
      } catch (e) {
        if (e instanceof NotRegular) return NOT_REGULAR;
        throw e;
      }
      sizes[file.index] = 0;
    }
    const missing = record.files.filter((file) => sizes[file.index] !== file.length);
    if (missing.length > 0) {
      return {
        status: 409,
        body: { error: "incomplete", missing: missing.map((file) => fileRow(file, sizes[file.index]!)) },
      };
    }

    const queue = runtime.queue;
    const done: UploadResponse = { status: 200, body: { ok: true, outcome: "duplicate", infoHash: hash } };
    if (uploadState(runtime, hash).state === "seeding") {
      if (seedTimeMs !== undefined) queue.setSeedTime(hash, seedTimeMs);
      const finished = queue.getHistory().find((h) => h.id === hash);
      if (finished) queue.startSeeding(finished);
      return done;
    }
    const item = queue.getItems().find((it) => it.id === hash);
    if (item) {
      // Already handed over and on its way (a finish sent twice): taking it
      // out and adding it again would only start the check from nothing.
      const underway = item.status === "downloading" || item.status === "queued";
      if (underway && (item.files !== undefined || torrentMetaExists(hash))) {
        if (seedTimeMs !== undefined) queue.setSeedTime(hash, seedTimeMs);
        return done;
      }
      // Anything else in the queue under this hash is in the way: a magnet
      // that never got its metadata, or a download that failed or was paused
      // before the files were here.
      await queue.remove(hash, { deleteFiles: false });
    }

    let bytes: Buffer;
    try {
      bytes = await fs.readFile(recordPath(env, hash));
    } catch {
      return NO_UPLOAD;
    }
    const outcome = await addInput(
      runtime,
      new Uint8Array(bytes),
      seedTimeMs !== undefined ? { seedTimeMs } : {},
    );
    if (outcome === "invalid") return INVALID_TORRENT;
    return { status: 200, body: { ok: true, outcome, infoHash: hash } };
  } finally {
    closing.delete(hash);
  }
}

// DELETE /upload/<hash>. Forgets an upload that never became a torrent, and
// what was uploaded for it. One the queue has is the queue's to remove.
export async function deleteUpload(runtime: Runtime, hash: string, env: UploadEnv = {}): Promise<UploadResponse> {
  const record = await loadRecord(env, hash);
  if (!record) return NO_UPLOAD;
  const queue = runtime.queue;
  if (queue.has(hash) || queue.getSeed(hash) || queue.getHistory().some((h) => h.id === hash)) {
    return { status: 409, body: { error: "torrent is in the queue; use /control" } };
  }
  if (closing.has(hash) || writing.has(hash)) return BUSY;
  closing.add(hash);
  try {
    // The torrent's own top-level entry and nothing else, as deleteSeedData
    // does it, but by the exact name: that one trims, and " a" is not "a".
    // What sits there is another torrent's if that torrent has the name.
    const root = rootOf(runtime);
    const first = record.files[0]!;
    if (!nameTaken(runtime, record) && diskPath(root, first) !== null) {
      await fs.rm(path.join(root, first.disk[0]!), { recursive: true, force: true }).catch(() => {});
    }
    await fs.rm(recordPath(env, hash), { force: true }).catch(() => {});
    records.delete(cacheKey(env, hash));
    return { status: 200, body: { ok: true } };
  } finally {
    closing.delete(hash);
  }
}
