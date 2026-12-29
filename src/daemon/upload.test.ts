import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { promises as fs, existsSync } from "node:fs";
import {
  STALE_UPLOAD_MS,
  RESERVE_BYTES,
  deleteUpload,
  diskPath,
  finishUpload,
  getUpload,
  putUpload,
  readUpload,
  registerUpload,
  uploadState,
  type UploadEnv,
  type UploadResponse,
} from "./upload";
import { handleApi, handleUploadPut } from "./serve";
import type { Runtime } from "./runtime";
import { buildTorrent } from "../download/create";
import { deleteTorrentMeta, saveTorrentMeta, torrentMetaExists, torrentMetaPath } from "../download/persist";
import { uploadsDir } from "../config/paths";

// --- helpers ----------------------------------------------------------------

type Bencodable = number | string | Uint8Array | Bencodable[] | { [key: string]: Bencodable };

// Enough of bencode to write a torrent no honest tool would.
function bencode(value: Bencodable): Buffer {
  if (typeof value === "number") return Buffer.from(`i${value}e`);
  if (typeof value === "string" || value instanceof Uint8Array) {
    const bytes = Buffer.from(value as string);
    return Buffer.concat([Buffer.from(`${bytes.length}:`), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([Buffer.from("l"), ...value.map(bencode), Buffer.from("e")]);
  const keys = Object.keys(value).sort();
  return Buffer.concat([
    Buffer.from("d"),
    ...keys.flatMap((key) => [bencode(key), bencode(value[key]!)]),
    Buffer.from("e"),
  ]);
}

type CraftedFile = { path: Bencodable; length: number } & Record<string, Bencodable>;

// A torrent with whatever paths it is told to have. The piece hashes are
// filler: nothing here checks data against them.
function craft(name: string, files: CraftedFile[] | number, extra: Record<string, Bencodable> = {}): Uint8Array {
  const total = typeof files === "number" ? files : files.reduce((sum, f) => sum + f.length, 0);
  const pieceLength = typeof extra["piece length"] === "number" ? extra["piece length"] : 16384;
  const pieces = Buffer.alloc(20 * Math.max(1, Math.ceil(total / pieceLength)), 7);
  const info: Record<string, Bencodable> = { name, "piece length": pieceLength, pieces, ...extra };
  if (typeof files === "number") info.length = files;
  else info.files = files.map((f) => ({ ...f }));
  return new Uint8Array(bencode({ announce: "http://tracker.invalid/announce", info }));
}

async function* chunks(...parts: (Uint8Array | string)[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield typeof part === "string" ? Buffer.from(part) : part;
}

interface FakeItem {
  id: string;
  name: string;
  dir: string;
  status: string;
  progress: number;
  files?: number;
}

function fakeRuntime(dir: string) {
  const items: FakeItem[] = [];
  const seeds: { id: string; name: string; dir: string; status: string }[] = [];
  const history: { id: string; name: string; dir: string; magnet: string }[] = [];
  const queue = {
    has: (id: string) => items.some((it) => it.id === id),
    getItems: () => items,
    getSeed: (id: string) => seeds.find((s) => s.id === id),
    getSeeds: () => seeds,
    getHistory: () => history,
    add: vi.fn((input: { id: string; name: string }, to: string) => {
      items.push({ id: input.id, name: input.name, dir: to, status: "downloading", progress: 0 });
    }),
    remove: vi.fn(async (id: string) => {
      const at = items.findIndex((it) => it.id === id);
      if (at !== -1) items.splice(at, 1);
      deleteTorrentMeta(id);
      return at !== -1;
    }),
    setSeedTime: vi.fn(() => true),
    startSeeding: vi.fn(),
  };
  const runtime = { queue: queue as unknown as Runtime["queue"], downloadDir: dir };
  return { runtime, queue, items, seeds, history };
}

const ROOMY = async (): Promise<{ bavail: number; bsize: number }> => ({ bavail: 1e9, bsize: 4096 });

interface Listing {
  ok: boolean;
  infoHash: string;
  name: string;
  totalBytes: number;
  state: string;
  progress: number;
  files: { index: number; path: string; length: number; have: number }[];
}

const listingOf = (res: UploadResponse | null): Listing => res!.body as unknown as Listing;

describe("uploads", () => {
  let tmp: string;
  let dir: string;
  let env: UploadEnv;
  let fake: ReturnType<typeof fakeRuntime>;
  let runtime: Runtime;
  const kept: string[] = [];

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "torlink-upload-"));
    dir = path.join(tmp, "downloads");
    env = { dir: path.join(tmp, "records"), statfs: ROOMY };
    fake = fakeRuntime(dir);
    runtime = fake.runtime;
  });
  afterEach(async () => {
    for (const id of kept.splice(0)) deleteTorrentMeta(id);
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  async function register(bytes: Uint8Array): Promise<Listing> {
    const res = await registerUpload(runtime, bytes, env);
    expect(res.status).toBe(200);
    return listingOf(res);
  }

  const put = (hash: string, index: number, offset: number, body: AsyncIterable<Uint8Array>, length?: number) =>
    putUpload(runtime, hash, index, offset, body, length, env);

  const onDisk = (...segments: string[]): Promise<string> =>
    fs.readFile(path.join(dir, ...segments), "utf8");

  // --- registration ---------------------------------------------------------

  describe("POST /upload", () => {
    it("lists a single-file torrent made by create-torrent, and keeps its .torrent apart from the queue's", async () => {
      const source = path.join(tmp, "solo.bin");
      await fs.writeFile(source, "x".repeat(3000));
      const bytes = await buildTorrent(source, ["http://tracker.invalid/announce"]);

      const list = await register(bytes);
      expect(list).toMatchObject({ ok: true, name: "solo.bin", totalBytes: 3000, state: "open", progress: 0 });
      expect(list.infoHash).toMatch(/^[0-9a-f]{40}$/);
      expect(list.files).toEqual([{ index: 0, path: "solo.bin", length: 3000, have: 0 }]);

      expect(await fs.readFile(path.join(env.dir!, `${list.infoHash}.torrent`))).toEqual(Buffer.from(bytes));
      // queue.remove deletes from torrentsDir; a record there would go with it.
      expect(torrentMetaExists(list.infoHash)).toBe(false);
      expect(fake.queue.add).not.toHaveBeenCalled();
    });

    it("lists a multi-file torrent under its name, with forward slashes and what is already on disk", async () => {
      const source = path.join(tmp, "album");
      await fs.mkdir(path.join(source, "disc 1"), { recursive: true });
      await fs.writeFile(path.join(source, "disc 1", "one.flac"), "1".repeat(500));
      await fs.writeFile(path.join(source, "cover.jpg"), "c".repeat(40));
      await fs.writeFile(path.join(source, "empty.txt"), "");
      const bytes = await buildTorrent(source, ["http://tracker.invalid/announce"]);

      // Part of one file is already there, and more of another than it holds.
      await fs.mkdir(path.join(dir, "album", "disc 1"), { recursive: true });
      await fs.writeFile(path.join(dir, "album", "disc 1", "one.flac"), "1".repeat(120));
      await fs.writeFile(path.join(dir, "album", "cover.jpg"), "c".repeat(99));

      const list = await register(bytes);
      expect(list).toMatchObject({ name: "album", totalBytes: 540, state: "open", progress: 0 });
      const byPath = new Map(list.files.map((f) => [f.path, f]));
      expect([...byPath.keys()].sort()).toEqual(["album/cover.jpg", "album/disc 1/one.flac", "album/empty.txt"]);
      expect(byPath.get("album/disc 1/one.flac")).toMatchObject({ length: 500, have: 120 });
      // Capped at the file's length.
      expect(byPath.get("album/cover.jpg")).toMatchObject({ length: 40, have: 40 });
      expect(byPath.get("album/empty.txt")).toMatchObject({ length: 0, have: 0 });
      expect(list.files.map((f) => f.index)).toEqual([0, 1, 2]);
      // Never where it is on this machine.
      expect(JSON.stringify(list)).not.toContain(tmp);
    });

    it("answers the same listing when the same torrent is registered again", async () => {
      const bytes = craft("again", [{ path: ["a.bin"], length: 10 }]);
      const first = await register(bytes);
      await put(first.infoHash, 0, 0, chunks("12345"));
      const second = await register(bytes);
      expect(second).toEqual({ ...first, files: [{ ...first.files[0]!, have: 5 }] });
      expect(await getUpload(runtime, first.infoHash, env)).toEqual({ status: 200, body: second });
    });

    it("400s what is not a torrent", async () => {
      for (const bytes of [
        new Uint8Array(),
        Buffer.from("not a torrent"),
        Buffer.from("d4:spam4:eggse"),
        // A torrent with a files list and nothing in it.
        craft("none", []),
        craft("negative", [{ path: ["a"], length: -1 }]),
        // A path segment that is not a string at all.
        craft("notbytes", [{ path: [["nested"]], length: 1 }]),
      ]) {
        const res = await registerUpload(runtime, new Uint8Array(bytes), env);
        expect(res).toEqual({ status: 400, body: { error: "invalid .torrent" } });
      }
      expect(existsSync(env.dir!)).toBe(false);
    });

    it("refuses the whole torrent when any path could leave the download dir", async () => {
      const ok = { path: ["fine.txt"], length: 1 };
      const hostile: Uint8Array[] = [
        craft("up", [ok, { path: ["..", "evil"], length: 1 }]),
        craft("up", [ok, { path: ["sub", "..", "..", "evil"], length: 1 }]),
        craft("abs", [ok, { path: ["/etc/cron.d/evil"], length: 1 }]),
        craft("abs", [ok, { path: ["", "etc", "evil"], length: 1 }]),
        craft("slash", [ok, { path: ["a/b"], length: 1 }]),
        craft("backslash", [ok, { path: ["..\\evil"], length: 1 }]),
        craft("backslash", [ok, { path: ["sub\\evil"], length: 1 }]),
        craft("dot", [ok, { path: ["."], length: 1 }]),
        craft("nul", [ok, { path: ["a\0b"], length: 1 }]),
        craft("nopath", [ok, { path: [], length: 1 }]),
        craft("long", [ok, { path: ["n".repeat(256)], length: 1 }]),
        // The name is a path segment too.
        craft("..", [ok]),
        craft(".", [ok]),
        craft("../evil", [ok]),
        craft("/abs", [ok]),
        craft("a\\b", [ok]),
        craft("..", 5),
        craft("/etc/evil", 5),
        craft("..\\evil", 5),
        // The store strips these from a file's name, and nothing is left.
        craft("???", 5),
        craft("ok", [{ path: ["..?"], length: 1 }]),
        // The same key parse-torrent prefers, so the one the engine would use.
        craft("fine", [ok], { "name.utf-8": "../evil" }),
        craft("fine", [{ path: ["fine.txt"], "path.utf-8": ["..", "evil"], length: 1 }]),
        // A name parse-torrent reads differently (it drops the byte order
        // mark), so the engine would look somewhere the upload did not go.
        craft("\uFEFFbom.bin", 5),
        // Two files in one place, and a file where a folder has to be.
        craft("twice", [ok, ok]),
        craft("twice", [{ path: ["a:b"], length: 1 }, { path: ["ab"], length: 1 }]),
        craft("clash", [{ path: ["a"], length: 1 }, { path: ["a", "b"], length: 1 }]),
        craft("clash", [{ path: ["a", "b"], length: 1 }, { path: ["a"], length: 1 }]),
      ];
      for (const bytes of hostile) {
        const res = await registerUpload(runtime, bytes, env);
        expect(res).toEqual({ status: 400, body: { error: "unsafe file path in torrent" } });
      }
      // Nothing was kept, and nothing was made anywhere.
      expect(existsSync(env.dir!)).toBe(false);
      expect(await fs.readdir(tmp)).toEqual([]);
    });

    it("takes a file name the store rewrites, and writes it where the store will look", async () => {
      const bytes = craft("talks", [{ path: ["Q&A: what now?.txt"], length: 4 }]);
      const list = await register(bytes);
      // The torrent's own spelling in the listing.
      expect(list.files[0]!.path).toBe("talks/Q&A: what now?.txt");
      expect(await put(list.infoHash, 0, 0, chunks("data"))).toMatchObject({ status: 200 });
      expect(await onDisk("talks", "Q&A what now.txt")).toBe("data");

      // Held to the store itself, which is what opens the file for the check.
      const mod = (await import("fs-chunk-store" as string)) as {
        default: new (
          chunkLength: number,
          opts: { path: string; files: { path: string; length: number }[] },
        ) => { files: { path: string }[] };
      };
      const read = await readUpload(bytes);
      if (!read.ok) throw new Error("unreadable");
      const store = new mod.default(16384, {
        path: dir,
        files: read.record.files.map((f) => ({ path: path.join(...f.segments), length: f.length })),
      });
      expect(store.files.map((f) => f.path)).toEqual(read.record.files.map((f) => diskPath(path.resolve(dir), f)));
    });

    it("507s when the files would not fit with 2 GiB to spare, counting what is already there", async () => {
      const GIB = 1024 ** 3;
      const bytes = craft("big.bin", 3 * GIB, { "piece length": 4 * 1024 * 1024 });
      const free = (n: number) => async () => ({ bavail: n, bsize: 1 });

      const tight = await registerUpload(runtime, bytes, { ...env, statfs: free(RESERVE_BYTES + 3 * GIB - 1) });
      expect(tight).toEqual({ status: 507, body: { error: "not enough free disk space" } });
      expect(existsSync(env.dir!)).toBe(false);

      expect((await registerUpload(runtime, bytes, { ...env, statfs: free(RESERVE_BYTES + 3 * GIB) })).status).toBe(200);

      // A filesystem that cannot be asked does not refuse anyone.
      const blind = async (): Promise<never> => {
        throw new Error("ENOSYS");
      };
      expect((await registerUpload(runtime, bytes, { ...env, statfs: blind })).status).toBe(200);

      // What is on disk already needs no room.
      const small = craft("part.bin", 1000);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "part.bin"), "p".repeat(600));
      expect((await registerUpload(runtime, small, { ...env, statfs: free(RESERVE_BYTES + 399) })).status).toBe(507);
      expect((await registerUpload(runtime, small, { ...env, statfs: free(RESERVE_BYTES + 400) })).status).toBe(200);
    });

    it("409s a torrent named like another the queue keeps in the same folder", async () => {
      fake.history.push({ id: "b".repeat(40), name: "shared", dir, magnet: "" });
      const res = await registerUpload(runtime, craft("shared", [{ path: ["a"], length: 1 }]), env);
      expect(res).toEqual({ status: 409, body: { error: "name already in use by another torrent" } });

      // Its own entry in the queue is not another torrent, and nor is one
      // kept somewhere else.
      fake.history[0]!.dir = path.join(tmp, "elsewhere");
      expect((await registerUpload(runtime, craft("shared", [{ path: ["a"], length: 1 }]), env)).status).toBe(200);
    });
  });

  // --- PUT ------------------------------------------------------------------

  describe("PUT /upload/<hash>/<index>", () => {
    let hash: string;

    beforeEach(async () => {
      const list = await register(
        craft("set", [
          { path: ["a.bin"], length: 10 },
          { path: ["deep", "er", "b.bin"], length: 6 },
        ]),
      );
      hash = list.infoHash;
    });

    it("writes at the offset, and resumes from have", async () => {
      expect(await put(hash, 0, 0, chunks("0123"), 4)).toEqual({ status: 200, body: { ok: true, index: 0, have: 4 } });
      expect(await onDisk("set", "a.bin")).toBe("0123");

      const seen = listingOf(await getUpload(runtime, hash, env));
      expect(seen.files[0]).toMatchObject({ have: 4 });

      // In several chunks, with no Content-Length.
      expect(await put(hash, 0, 4, chunks("45", "", "6789"))).toEqual({
        status: 200,
        body: { ok: true, index: 0, have: 10 },
      });
      expect(await onDisk("set", "a.bin")).toBe("0123456789");

      // Folders are made on the way down.
      expect(await put(hash, 1, 0, chunks("bbbbbb"), 6)).toMatchObject({ status: 200, body: { have: 6 } });
      expect(await onDisk("set", "deep", "er", "b.bin")).toBe("bbbbbb");
    });

    it("rewrites bytes it already has without truncating what follows", async () => {
      await put(hash, 0, 0, chunks("0123456789"));
      expect(await put(hash, 0, 2, chunks("XY"))).toMatchObject({ status: 200, body: { have: 10 } });
      expect(await onDisk("set", "a.bin")).toBe("01XY456789");
    });

    it("409s a hole and says where the file ends", async () => {
      await put(hash, 0, 0, chunks("012"));
      expect(await put(hash, 0, 5, chunks("56"), 2)).toEqual({
        status: 409,
        body: { error: "offset beyond what is on disk", have: 3 },
      });
      expect(await put(hash, 1, 1, chunks("b"), 1)).toEqual({
        status: 409,
        body: { error: "offset beyond what is on disk", have: 0 },
      });
      expect(await onDisk("set", "a.bin")).toBe("012");
    });

    it("413s a body that would run past the end, before reading it when the length is declared", async () => {
      await put(hash, 0, 0, chunks("01234"));
      let read = false;
      const body = (async function* () {
        read = true;
        yield Buffer.from("567890");
      })();
      expect(await put(hash, 0, 5, body, 6)).toEqual({ status: 413, body: { error: "past the end of the file" } });
      expect(read).toBe(false);
      expect(await put(hash, 0, 11, chunks(), 0)).toMatchObject({ status: 413 });
      expect(await onDisk("set", "a.bin")).toBe("01234");
    });

    it("413s while streaming too, and never writes past the end", async () => {
      // No declared length: the first chunk fits and is kept, the next does not.
      expect(await put(hash, 0, 0, chunks("01234567", "89X", "more"))).toEqual({
        status: 413,
        body: { error: "past the end of the file" },
      });
      expect(await onDisk("set", "a.bin")).toBe("01234567");
      // A declared length that understates the body is not believed either.
      expect(await put(hash, 0, 8, chunks("89", "X"), 2)).toMatchObject({ status: 413 });
      expect(await onDisk("set", "a.bin")).toBe("0123456789");
      expect((await fs.stat(path.join(dir, "set", "a.bin"))).size).toBe(10);
    });

    it("404s an unknown upload or index, 400s a bad offset", async () => {
      expect(await put("c".repeat(40), 0, 0, chunks("x"))).toEqual({ status: 404, body: { error: "no such upload" } });
      for (const index of [2, -1, 0.5, NaN]) {
        expect(await put(hash, index, 0, chunks("x"))).toEqual({ status: 404, body: { error: "no such file" } });
      }
      for (const offset of [-1, 1.5, NaN, Infinity, 2 ** 53]) {
        expect(await put(hash, 0, offset, chunks("x"))).toEqual({ status: 400, body: { error: "invalid offset" } });
      }
      expect(existsSync(path.join(dir, "set"))).toBe(false);
    });

    it("lets one writer at a file, and others at other files", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const slow = (async function* () {
        yield Buffer.from("01");
        await gate;
        yield Buffer.from("23");
      })();
      const first = put(hash, 0, 0, slow);
      // Until the first write has landed, so the lock is surely held.
      await vi.waitFor(async () => expect(await onDisk("set", "a.bin")).toBe("01"));

      expect(await put(hash, 0, 2, chunks("zz"))).toEqual({ status: 409, body: { error: "busy" } });
      expect(await put(hash, 1, 0, chunks("bb"))).toMatchObject({ status: 200 });
      // Nothing is finished or deleted under a write.
      expect(await finishUpload(runtime, hash, undefined, env)).toEqual({ status: 409, body: { error: "busy" } });
      expect(await deleteUpload(runtime, hash, env)).toEqual({ status: 409, body: { error: "busy" } });

      release();
      expect(await first).toEqual({ status: 200, body: { ok: true, index: 0, have: 4 } });
      // And the lock is let go.
      expect(await put(hash, 0, 4, chunks("45"))).toMatchObject({ status: 200, body: { have: 6 } });
    });

    it("keeps what arrived when the body is cut off, and answers nothing", async () => {
      const dropped = (async function* () {
        yield Buffer.from("0123");
        throw new Error("aborted");
      })();
      expect(await put(hash, 0, 0, dropped, 10)).toBeNull();
      expect(await onDisk("set", "a.bin")).toBe("0123");
      // The lock went with it, and the resume is a stat.
      expect(listingOf(await getUpload(runtime, hash, env)).files[0]).toMatchObject({ have: 4 });
      expect(await put(hash, 0, 4, chunks("456789"), 6)).toMatchObject({ status: 200, body: { have: 10 } });
    });

    it("409s once the queue has the torrent, but not while it is a magnet with no metadata", async () => {
      fake.items.push({ id: hash, name: "set", dir, status: "downloading", progress: 0 });
      expect(uploadState(runtime, hash)).toEqual({ state: "open", progress: 0 });
      expect(await put(hash, 0, 0, chunks("01"))).toMatchObject({ status: 200 });

      fake.items[0]!.files = 2;
      fake.items[0]!.progress = 37;
      expect(listingOf(await getUpload(runtime, hash, env))).toMatchObject({ state: "checking", progress: 37 });
      const refused = { status: 409, body: { error: "torrent already added" } };
      expect(await put(hash, 0, 2, chunks("23"))).toEqual(refused);

      // Finished: a seed, or only a line in history.
      fake.items.length = 0;
      fake.seeds.push({ id: hash, name: "set", dir, status: "seeding" });
      expect(listingOf(await getUpload(runtime, hash, env))).toMatchObject({ state: "seeding", progress: 100 });
      expect(await put(hash, 0, 2, chunks("23"))).toEqual(refused);
      fake.seeds.length = 0;
      fake.history.push({ id: hash, name: "set", dir, magnet: "" });
      expect(await put(hash, 0, 2, chunks("23"))).toEqual(refused);
      expect(await onDisk("set", "a.bin")).toBe("01");
    });

    it("counts a download whose .torrent the daemon holds as checking, before its metadata is reported", async () => {
      fake.items.push({ id: hash, name: "set", dir, status: "downloading", progress: 0 });
      kept.push(hash);
      await saveTorrentMeta(hash, Buffer.from("d4:infodee"));
      expect(uploadState(runtime, hash)).toEqual({ state: "checking", progress: 0 });
      expect(await put(hash, 0, 0, chunks("01"))).toMatchObject({ status: 409 });
    });

    it("refuses a link where the file goes, and a link standing in for a folder", async () => {
      const outside = path.join(tmp, "outside");
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, "target"), "untouched");
      await fs.mkdir(path.join(dir, "set"), { recursive: true });
      await fs.symlink(path.join(outside, "target"), path.join(dir, "set", "a.bin"));
      await fs.symlink(outside, path.join(dir, "set", "deep"));

      const refused = { status: 409, body: { error: "path on disk is not a regular file" } };
      expect(await put(hash, 0, 0, chunks("evil"))).toEqual(refused);
      expect(await put(hash, 1, 0, chunks("evil"))).toEqual(refused);
      expect(await fs.readFile(path.join(outside, "target"), "utf8")).toBe("untouched");
      expect(await fs.readdir(outside)).toEqual(["target"]);
      // A link is not a file that has arrived.
      expect(listingOf(await getUpload(runtime, hash, env)).files.map((f) => f.have)).toEqual([0, 0]);
      // And the locks were let go.
      expect(await put(hash, 0, 0, chunks("evil"))).toEqual(refused);
    });

    it("refuses to write into another torrent's folder that took the name since", async () => {
      fake.items.push({ id: "d".repeat(40), name: "set", dir, status: "downloading", progress: 5, files: 2 });
      expect(await put(hash, 0, 0, chunks("01"))).toEqual({
        status: 409,
        body: { error: "name already in use by another torrent" },
      });
      expect(existsSync(path.join(dir, "set"))).toBe(false);
    });
  });

  // --- finish ---------------------------------------------------------------

  describe("POST /upload/<hash>/finish", () => {
    let hash: string;
    let bytes: Uint8Array;

    beforeEach(async () => {
      bytes = craft("done", [
        { path: ["a.bin"], length: 4 },
        { path: ["sub", "empty.txt"], length: 0 },
        { path: ["b.bin"], length: 2 },
      ]);
      hash = (await register(bytes)).infoHash;
      kept.push(hash);
    });

    it("404s an unknown upload", async () => {
      expect(await finishUpload(runtime, "c".repeat(40), undefined, env)).toEqual({
        status: 404,
        body: { error: "no such upload" },
      });
    });

    it("409s while a file is short, naming each one, and makes the empty files", async () => {
      await put(hash, 0, 0, chunks("01"));
      const res = await finishUpload(runtime, hash, undefined, env);
      expect(res).toEqual({
        status: 409,
        body: {
          error: "incomplete",
          missing: [
            { index: 0, path: "done/a.bin", length: 4, have: 2 },
            { index: 2, path: "done/b.bin", length: 2, have: 0 },
          ],
        },
      });
      // Not missing: there was nothing to send for it, so it was made.
      expect((await fs.stat(path.join(dir, "done", "sub", "empty.txt"))).size).toBe(0);
      expect(fake.queue.add).not.toHaveBeenCalled();
    });

    it("409s a file that is longer than the torrent says", async () => {
      await put(hash, 0, 0, chunks("0123"));
      await fs.writeFile(path.join(dir, "done", "b.bin"), "too long");
      const res = await finishUpload(runtime, hash, undefined, env);
      expect(res.body).toMatchObject({ error: "incomplete", missing: [{ index: 2, length: 2, have: 2 }] });
    });

    it("hands the .torrent to the queue once every file is whole", async () => {
      await put(hash, 0, 0, chunks("0123"));
      await put(hash, 2, 0, chunks("ab"));
      const res = await finishUpload(runtime, hash, undefined, env);
      expect(res).toEqual({ status: 200, body: { ok: true, outcome: "added", infoHash: hash } });
      expect(fake.queue.remove).not.toHaveBeenCalled();
      expect(fake.queue.add).toHaveBeenCalledTimes(1);
      const [input, to] = fake.queue.add.mock.calls[0]!;
      expect(input).toMatchObject({ id: hash, name: "done" });
      expect(input).not.toHaveProperty("seedTimeMs");
      expect(to).toBe(dir);
      // The file itself, where the queue starts a download from: that is what
      // makes the engine check the disk instead of asking a swarm of nobody.
      expect(await fs.readFile(torrentMetaPath(hash))).toEqual(Buffer.from(bytes));

      // The record stays, and the listing follows the queue.
      expect(listingOf(await getUpload(runtime, hash, env))).toMatchObject({ state: "checking", progress: 0 });
      expect(await put(hash, 0, 0, chunks("zzzz"))).toMatchObject({ status: 409 });
      expect(await onDisk("done", "a.bin")).toBe("0123");

      // Sent again while the check runs: left alone.
      expect(await finishUpload(runtime, hash, 60_000, env)).toEqual({
        status: 200,
        body: { ok: true, outcome: "duplicate", infoHash: hash },
      });
      expect(fake.queue.remove).not.toHaveBeenCalled();
      expect(fake.queue.add).toHaveBeenCalledTimes(1);
      expect(fake.queue.setSeedTime).toHaveBeenCalledWith(hash, 60_000);
    });

    it("takes a magnet that never got its metadata out of the queue first, and carries the seed time", async () => {
      fake.items.push({ id: hash, name: "done", dir, status: "downloading", progress: 0 });
      await put(hash, 0, 0, chunks("0123"));
      await put(hash, 2, 0, chunks("ab"));

      const order: string[] = [];
      fake.queue.remove.mockImplementationOnce(async (id: string) => {
        order.push(`remove ${id}`);
        fake.items.length = 0;
        return true;
      });
      fake.queue.add.mockImplementationOnce((input: { id: string; name: string }, to: string) => {
        order.push(`add ${input.id}`);
        fake.items.push({ id: input.id, name: input.name, dir: to, status: "downloading", progress: 0 });
      });

      const res = await finishUpload(runtime, hash, 30 * 86_400_000, env);
      expect(res).toEqual({ status: 200, body: { ok: true, outcome: "added", infoHash: hash } });
      expect(order).toEqual([`remove ${hash}`, `add ${hash}`]);
      expect(fake.queue.remove).toHaveBeenCalledWith(hash, { deleteFiles: false });
      expect(fake.queue.add.mock.calls[0]![0]).toMatchObject({ id: hash, seedTimeMs: 30 * 86_400_000 });
      expect(await onDisk("done", "a.bin")).toBe("0123");
    });

    it("starts over a download that failed or was paused before the files were here", async () => {
      await put(hash, 0, 0, chunks("0123"));
      await put(hash, 2, 0, chunks("ab"));
      fake.items.push({ id: hash, name: "done", dir, status: "failed", progress: 0, files: 3 });
      expect(await finishUpload(runtime, hash, undefined, env)).toMatchObject({ body: { outcome: "added" } });
      expect(fake.queue.remove).toHaveBeenCalledWith(hash, { deleteFiles: false });
      expect(fake.queue.add).toHaveBeenCalledTimes(1);
    });

    it("answers duplicate for a finished torrent, setting its seed time and seeding it again", async () => {
      await put(hash, 0, 0, chunks("0123"));
      await put(hash, 2, 0, chunks("ab"));
      const entry = { id: hash, name: "done", dir, magnet: `magnet:?xt=urn:btih:${hash}` };
      fake.history.push(entry);
      fake.seeds.push({ id: hash, name: "done", dir, status: "paused" });

      const res = await finishUpload(runtime, hash, 7_200_000, env);
      expect(res).toEqual({ status: 200, body: { ok: true, outcome: "duplicate", infoHash: hash } });
      expect(fake.queue.setSeedTime).toHaveBeenCalledWith(hash, 7_200_000);
      expect(fake.queue.startSeeding).toHaveBeenCalledWith(entry);
      expect(fake.queue.add).not.toHaveBeenCalled();
      expect(fake.queue.remove).not.toHaveBeenCalled();

      // No seed time given: the one it has is left as it is.
      fake.queue.setSeedTime.mockClear();
      await finishUpload(runtime, hash, undefined, env);
      expect(fake.queue.setSeedTime).not.toHaveBeenCalled();
    });
  });

  // --- DELETE ---------------------------------------------------------------

  describe("DELETE /upload/<hash>", () => {
    it("drops the upload, its files and its record", async () => {
      const multi = await register(craft("folder", [{ path: ["in", "a.bin"], length: 4 }]));
      const single = await register(craft("lone.bin", 4));
      await put(multi.infoHash, 0, 0, chunks("0123"));
      await put(single.infoHash, 0, 0, chunks("0123"));
      await fs.writeFile(path.join(dir, "bystander.txt"), "mine");

      expect(await deleteUpload(runtime, multi.infoHash, env)).toEqual({ status: 200, body: { ok: true } });
      expect(await deleteUpload(runtime, single.infoHash, env)).toEqual({ status: 200, body: { ok: true } });
      expect(await fs.readdir(dir)).toEqual(["bystander.txt"]);
      expect(await fs.readdir(env.dir!)).toEqual([]);
      const gone = { status: 404, body: { error: "no such upload" } };
      expect(await getUpload(runtime, multi.infoHash, env)).toEqual(gone);
      expect(await deleteUpload(runtime, multi.infoHash, env)).toEqual(gone);
      expect(await put(multi.infoHash, 0, 0, chunks("x"))).toEqual(gone);
    });

    it("409s a torrent the queue has, in any of its three places", async () => {
      const { infoHash } = await register(craft("held", 4));
      await put(infoHash, 0, 0, chunks("0123"));
      const refused = { status: 409, body: { error: "torrent is in the queue; use /control" } };

      fake.items.push({ id: infoHash, name: "held", dir, status: "downloading", progress: 0 });
      expect(await deleteUpload(runtime, infoHash, env)).toEqual(refused);
      fake.items.length = 0;
      fake.seeds.push({ id: infoHash, name: "held", dir, status: "seeding" });
      expect(await deleteUpload(runtime, infoHash, env)).toEqual(refused);
      fake.seeds.length = 0;
      fake.history.push({ id: infoHash, name: "held", dir, magnet: "" });
      expect(await deleteUpload(runtime, infoHash, env)).toEqual(refused);

      expect(await onDisk("held")).toBe("0123");
      expect((await getUpload(runtime, infoHash, env)).status).toBe(200);
    });

    it("leaves the files alone when another torrent has taken the name", async () => {
      const { infoHash } = await register(craft("taken", 4));
      await fs.writeFile(path.join(dir, "taken"), "theirs");
      fake.seeds.push({ id: "e".repeat(40), name: "taken", dir, status: "seeding" });
      expect(await deleteUpload(runtime, infoHash, env)).toEqual({ status: 200, body: { ok: true } });
      expect(await onDisk("taken")).toBe("theirs");
      expect((await getUpload(runtime, infoHash, env)).status).toBe(404);
    });
  });

  // --- over the router ------------------------------------------------------

  describe("through the API router", () => {
    const api = (method: string, urlPath: string, auth: string | undefined, body = "") =>
      handleApi(runtime, "tok", method, urlPath, auth, body, env);
    const AUTH = "Bearer tok";

    it("runs an upload from register to finish", async () => {
      const bytes = craft("routed.bin", 6);
      const torrent = Buffer.from(bytes).toString("base64");
      const created = await api("POST", "/upload", AUTH, JSON.stringify({ torrent }));
      expect(created.status).toBe(200);
      const hash = created.body.infoHash as string;
      kept.push(hash);
      // Either case of the hash names the same upload.
      const upper = hash.toUpperCase();

      expect((await api("GET", `/upload/${upper}`, AUTH)).body).toEqual(created.body);
      expect((await api("POST", `/upload/${hash}/finish`, AUTH)).body).toMatchObject({ error: "incomplete" });

      const sent = await handleUploadPut(runtime, "tok", `/upload/${upper}/0`, "offset=0", AUTH, chunks("abcdef"), 6, env);
      expect(sent).toEqual({ status: 200, body: { ok: true, index: 0, have: 6 } });

      const bad = await api("POST", `/upload/${hash}/finish`, AUTH, JSON.stringify({ seedTime: "soon" }));
      expect(bad).toEqual({ status: 400, body: { error: "invalid seedTime" } });
      expect(fake.queue.add).not.toHaveBeenCalled();

      const done = await api("POST", `/upload/${hash}/finish`, AUTH, JSON.stringify({ seedTime: "30d" }));
      expect(done).toEqual({ status: 200, body: { ok: true, outcome: "added", infoHash: hash } });
      expect(fake.queue.add.mock.calls[0]![0]).toMatchObject({ id: hash, seedTimeMs: 30 * 86_400_000 });

      expect(await api("DELETE", `/upload/${hash}`, AUTH)).toMatchObject({ status: 409 });
    });

    it("400s a register body with no torrent in it", async () => {
      for (const body of ["", "{}", `{"torrent":""}`, `{"torrent":"bm90IGEgdG9ycmVudA=="}`, "magnet:?xt=urn:btih:abc"]) {
        expect(await api("POST", "/upload", AUTH, body)).toEqual({ status: 400, body: { error: "invalid .torrent" } });
      }
    });

    it("reads the offset strictly: a chunk with none must not land at the start", async () => {
      const { infoHash } = await register(craft("strict.bin", 6));
      const send = (query: string) =>
        handleUploadPut(runtime, "tok", `/upload/${infoHash}/0`, query, AUTH, chunks("ab"), 2, env);
      for (const query of ["", "offset=", "offset=-1", "offset=1.5", "offset=0x2", "offset=1e3", "offset=+1", "offs=0"]) {
        expect(await send(query)).toEqual({ status: 400, body: { error: "invalid offset" } });
      }
      expect(existsSync(path.join(dir, "strict.bin"))).toBe(false);
      expect(await send("offset=0")).toMatchObject({ status: 200 });
    });

    it("requires the token on every upload route", async () => {
      const { infoHash } = await register(craft("locked.bin", 4));
      const denied = { status: 401, body: { error: "unauthorized" } };
      const torrent = Buffer.from(craft("other.bin", 4)).toString("base64");
      for (const auth of [undefined, "Bearer nope"]) {
        expect(await api("POST", "/upload", auth, JSON.stringify({ torrent }))).toEqual(denied);
        expect(await api("GET", `/upload/${infoHash}`, auth)).toEqual(denied);
        expect(await api("POST", `/upload/${infoHash}/finish`, auth)).toEqual(denied);
        expect(await api("DELETE", `/upload/${infoHash}`, auth)).toEqual(denied);
        let read = false;
        const body = (async function* () {
          read = true;
          yield Buffer.from("data");
        })();
        expect(await handleUploadPut(runtime, "tok", `/upload/${infoHash}/0`, "offset=0", auth, body, 4, env)).toEqual(
          denied,
        );
        expect(read).toBe(false);
      }
      // Nothing was written, registered, queued or removed.
      expect(await fs.readdir(dir)).toEqual([]);
      expect(await fs.readdir(env.dir!)).toEqual([`${infoHash}.torrent`]);
      expect(fake.queue.add).not.toHaveBeenCalled();
      expect((await api("GET", `/upload/${infoHash}`, AUTH)).status).toBe(200);
    });

    it("404s everything else under /upload", async () => {
      const { infoHash } = await register(craft("routes.bin", 4));
      const missing = { status: 404, body: { error: "not found" } };
      const cases: [string, string][] = [
        ["GET", "/upload"],
        ["DELETE", "/upload"],
        ["PUT", "/upload"],
        ["POST", `/upload/${infoHash}`],
        ["PATCH", `/upload/${infoHash}`],
        ["GET", `/upload/${infoHash}/finish`],
        ["GET", `/upload/${infoHash}/0`],
        ["POST", `/upload/${infoHash}/0`],
        // A PUT that reaches the JSON router has no body to give it.
        ["PUT", `/upload/${infoHash}/0`],
        ["GET", `/upload/${infoHash}/0/extra`],
        ["GET", "/upload/abc"],
        ["GET", `/upload/${"g".repeat(40)}`],
        ["GET", `/upload/${infoHash}0`],
        ["GET", "/uploads"],
      ];
      for (const [method, urlPath] of cases) expect(await api(method, urlPath, AUTH)).toEqual(missing);

      const sendTo = (urlPath: string) =>
        handleUploadPut(runtime, "tok", urlPath, "offset=0", AUTH, chunks("data"), 4, env);
      for (const urlPath of ["/upload/abc/0", `/upload/${infoHash}`, `/upload/${infoHash}/finish`, `/upload/${infoHash}/-1`]) {
        expect(await sendTo(urlPath)).toEqual(missing);
      }
      expect(await sendTo(`/upload/${infoHash}/7`)).toEqual({ status: 404, body: { error: "no such file" } });
      expect(await sendTo(`/upload/${infoHash}/${"9".repeat(30)}`)).toMatchObject({ status: 404 });
    });

    it("keeps its records under the state dir by default", async () => {
      const bytes = craft("default-dir.bin", 4);
      const torrent = Buffer.from(bytes).toString("base64");
      // No dir given: the real default, inside the test run's state dir.
      const res = await handleApi(runtime, null, "POST", "/upload", undefined, JSON.stringify({ torrent }), {
        statfs: ROOMY,
      });
      const hash = res.body.infoHash as string;
      const file = path.join(uploadsDir, `${hash}.torrent`);
      try {
        expect(res.status).toBe(200);
        expect(uploadsDir.startsWith(process.env.TORLINK_STATE_DIR!)).toBe(true);
        expect(await fs.readFile(file)).toEqual(Buffer.from(bytes));
      } finally {
        await deleteUpload(runtime, hash);
      }
      expect(existsSync(file)).toBe(false);
    });
  });
});

describe("two uploads under one name", () => {
  let tmp: string;
  let dir: string;
  let env: UploadEnv;
  let runtime: Runtime;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "torlink-upload-"));
    dir = path.join(tmp, "downloads");
    env = { dir: path.join(tmp, "records"), statfs: ROOMY };
    runtime = fakeRuntime(dir).runtime;
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  const first = craft("album", [{ path: ["one.bin"], length: 4 }]);
  const second = craft("album", [{ path: ["one.bin"], length: 4 }], { "piece length": 32768 });
  const elsewhere = craft("other", [{ path: ["one.bin"], length: 4 }]);

  it("gives the name to the first, so the second cannot write into its folder", async () => {
    const a = await registerUpload(runtime, first, env);
    expect(a.status).toBe(200);
    const b = await registerUpload(runtime, second, env);
    expect(b).toEqual({ status: 409, body: { error: "name already in use by another torrent" } });
    // The second was never recorded, so it has nothing to PUT to.
    const hashes = await fs.readdir(env.dir!);
    expect(hashes).toHaveLength(1);
    // A different name is nobody's business, and the first can register again.
    expect((await registerUpload(runtime, elsewhere, env)).status).toBe(200);
    expect((await registerUpload(runtime, first, env)).status).toBe(200);
  });

  it("frees the name when the first upload is deleted", async () => {
    const a = listingOf(await registerUpload(runtime, first, env));
    expect((await deleteUpload(runtime, a.infoHash, env)).status).toBe(200);
    expect((await registerUpload(runtime, second, env)).status).toBe(200);
  });

  it("stops holding a name for an upload nobody came back to, unless its bytes are still there", async () => {
    const a = listingOf(await registerUpload(runtime, first, env));
    const record = path.join(env.dir!, `${a.infoHash}.torrent`);
    const old = new Date(Date.now() - STALE_UPLOAD_MS - 60_000);

    // Old, but it wrote something: the folder is its.
    await putUpload(runtime, a.infoHash, 0, 0, chunks("ab"), 2, env);
    await fs.utimes(record, old, old);
    expect((await registerUpload(runtime, second, env)).status).toBe(409);

    // Old and empty-handed: the name is free again.
    await fs.rm(path.join(dir, "album"), { recursive: true, force: true });
    expect((await registerUpload(runtime, second, env)).status).toBe(200);
  });
});
