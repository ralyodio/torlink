// The upload routes over a real socket: the part upload.test.ts cannot reach,
// where a body is a stream that can be large, refused early, or cut off.
// The runtime behind the listener is a fake; no torrent client is started.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { requestListener } from "./serve";
import type { Runtime } from "./runtime";

const TOKEN = "s3cret-token";

// One file of `length` bytes. The piece hashes are filler.
function torrentOf(name: string, length: number): Buffer {
  const pieces = Buffer.alloc(20 * Math.ceil(length / 262144), 7);
  return Buffer.concat([
    Buffer.from(`d4:infod6:lengthi${length}e4:name${Buffer.byteLength(name)}:${name}12:piece lengthi262144e`),
    Buffer.from(`6:pieces${pieces.length}:`),
    pieces,
    Buffer.from("ee"),
  ]);
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

describe("upload routes over HTTP", () => {
  let tmp: string;
  let dir: string;
  let server: http.Server;
  let port: number;
  let logged: string[];

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "torlink-upload-http-"));
    dir = path.join(tmp, "downloads");
    logged = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
    const runtime: Runtime = {
      queue: {
        has: () => false,
        getItems: () => [],
        getSeed: () => undefined,
        getSeeds: () => [],
        getHistory: () => [],
      } as unknown as Runtime["queue"],
      downloadDir: dir,
    };
    server = http.createServer(
      requestListener(runtime, TOKEN, {
        dir: path.join(tmp, "records"),
        statfs: async () => ({ bavail: 1e9, bsize: 4096 }),
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  // A request whose body is written by hand, so a test can stop part-way.
  function open(
    method: string,
    urlPath: string,
    headers: http.OutgoingHttpHeaders = {},
    agent?: http.Agent,
  ): { req: http.ClientRequest; answer: Promise<Answer> } {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: urlPath,
      headers: { Authorization: `Bearer ${TOKEN}`, ...headers },
      ...(agent ? { agent } : {}),
    });
    const answer = new Promise<Answer>((resolve, reject) => {
      req.on("error", reject);
      req.on("response", (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(parts).toString("utf8")) as Record<string, unknown>,
          }),
        );
        res.on("error", reject);
      });
    });
    return { req, answer };
  }

  function send(method: string, urlPath: string, body?: Buffer | string, headers?: http.OutgoingHttpHeaders, agent?: http.Agent): Promise<Answer> {
    const { req, answer } = open(method, urlPath, headers, agent);
    req.end(body);
    return answer;
  }

  async function register(name: string, length: number): Promise<string> {
    const torrent = torrentOf(name, length).toString("base64");
    const res = await send("POST", "/upload", JSON.stringify({ torrent }));
    expect(res.status).toBe(200);
    return res.body.infoHash as string;
  }

  const have = async (hash: string): Promise<number> => {
    const res = await send("GET", `/upload/${hash}`);
    return (res.body.files as { have: number }[])[0]!.have;
  };

  it("streams a body larger than the JSON cap straight to disk", async () => {
    // Past the 1 MiB that every other route's body is held to.
    const size = 1024 * 1024 + 4096;
    const data = Buffer.alloc(size);
    for (let i = 0; i < size; i++) data[i] = i % 251;
    const hash = await register("large.bin", size);

    // Its content type is nobody's business, and it arrives in two requests.
    const first = await send("PUT", `/upload/${hash}/0?offset=0`, data.subarray(0, 700_000), {
      "Content-Type": "application/octet-stream",
    });
    expect(first).toEqual({ status: 200, body: { ok: true, index: 0, have: 700_000 } });
    const second = await send("PUT", `/upload/${hash}/0?offset=700000`, data.subarray(700_000));
    expect(second).toEqual({ status: 200, body: { ok: true, index: 0, have: size } });
    expect((await fs.readFile(path.join(dir, "large.bin"))).equals(data)).toBe(true);

    expect(logged.some((line) => line.endsWith(`PUT /upload/${hash}/0 -> 200`))).toBe(true);
    expect(logged.join("\n")).not.toContain(TOKEN);
    // The JSON routes are still capped.
    const fat = await send("POST", "/upload", Buffer.alloc(1024 * 1024 + 1, 0x20));
    expect(fat.status).toBe(413);
  });

  it("answers a refused PUT where its sender can read it, and keeps the connection", async () => {
    const hash = await register("resume.bin", 400_000);
    await send("PUT", `/upload/${hash}/0?offset=0`, Buffer.alloc(1000, 1));

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let connections = 0;
    server.on("connection", () => connections++);
    try {
      // A hole. The whole chunk is on its way when the answer is decided, and
      // the answer is what tells the sender where to pick up.
      const hole = await send("PUT", `/upload/${hash}/0?offset=5000`, Buffer.alloc(300_000, 2), {}, agent);
      expect(hole).toEqual({ status: 409, body: { error: "offset beyond what is on disk", have: 1000 } });
      expect((await fs.stat(path.join(dir, "resume.bin"))).size).toBe(1000);

      // Same socket, next request.
      const next = await send("PUT", `/upload/${hash}/0?offset=1000`, Buffer.alloc(399_000, 3), {}, agent);
      expect(next).toEqual({ status: 200, body: { ok: true, index: 0, have: 400_000 } });

      const over = await send("PUT", `/upload/${hash}/0?offset=399999`, Buffer.alloc(2, 4), {}, agent);
      expect(over).toEqual({ status: 413, body: { error: "past the end of the file" } });
      const missing = await send("PUT", `/upload/${hash}/3?offset=0`, Buffer.alloc(10), {}, agent);
      expect(missing).toEqual({ status: 404, body: { error: "no such file" } });
      const strict = await send("PUT", `/upload/${hash}/0`, Buffer.alloc(10), {}, agent);
      expect(strict).toEqual({ status: 400, body: { error: "invalid offset" } });
      expect((await fs.stat(path.join(dir, "resume.bin"))).size).toBe(400_000);
      // Every one of those on the one connection: a refusal does not cost
      // the sender its socket.
      expect(connections).toBe(1);
    } finally {
      agent.destroy();
    }
  });

  it("413s a chunked body that runs past the end, with nothing written beyond it", async () => {
    const hash = await register("chunked.bin", 100_000);
    const { req, answer } = open("PUT", `/upload/${hash}/0?offset=0`, { "Transfer-Encoding": "chunked" });
    req.write(Buffer.alloc(60_000, 5));
    await vi.waitFor(async () => expect(await have(hash)).toBe(60_000));
    // The sender has not finished, and has more to say, when it is told.
    req.write(Buffer.alloc(60_000, 6));
    expect(await answer).toEqual({ status: 413, body: { error: "past the end of the file" } });
    req.end(Buffer.alloc(60_000, 6));
    expect((await fs.stat(path.join(dir, "chunked.bin"))).size).toBe(60_000);
    // Free again for the next request.
    expect((await send("PUT", `/upload/${hash}/0?offset=60000`, Buffer.alloc(40_000, 7))).status).toBe(200);
  });

  it("keeps what arrived when the connection drops part-way", async () => {
    const hash = await register("dropped.bin", 500_000);
    const { req, answer } = open("PUT", `/upload/${hash}/0?offset=0`, { "Content-Length": 500_000 });
    answer.catch(() => {});
    req.write(Buffer.alloc(200_000, 8));
    await vi.waitFor(async () => expect(await have(hash)).toBe(200_000));
    req.destroy();
    await expect(answer).rejects.toThrow();

    // The file is let go of, and the rest goes in from where it stopped.
    await vi.waitFor(() => expect(logged.some((line) => line.endsWith(`PUT /upload/${hash}/0 -> cut off`))).toBe(true));
    expect(await have(hash)).toBe(200_000);
    const rest = await send("PUT", `/upload/${hash}/0?offset=200000`, Buffer.alloc(300_000, 9));
    expect(rest).toEqual({ status: 200, body: { ok: true, index: 0, have: 500_000 } });
    const data = await fs.readFile(path.join(dir, "dropped.bin"));
    expect(data.subarray(0, 200_000).every((b) => b === 8)).toBe(true);
    expect(data.subarray(200_000).every((b) => b === 9)).toBe(true);
  });

  it("401s a PUT without the token before any of it is written", async () => {
    const hash = await register("guarded.bin", 1000);
    for (const headers of [{ Authorization: "" }, { Authorization: "Bearer wrong" }]) {
      const res = await send("PUT", `/upload/${hash}/0?offset=0`, Buffer.alloc(1000, 1), headers);
      expect(res).toEqual({ status: 401, body: { error: "unauthorized" } });
    }
    expect(await fs.readdir(dir)).toEqual([]);
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  it("serves the other upload routes with their methods", async () => {
    const hash = await register("routes.bin", 4);
    expect((await send("GET", `/upload/${hash.toUpperCase()}`)).body).toMatchObject({ infoHash: hash, state: "open" });
    expect(await send("POST", `/upload/${hash}/finish`)).toMatchObject({ status: 409, body: { error: "incomplete" } });
    expect(await send("PUT", "/upload/nope/0?offset=0", "data")).toEqual({ status: 404, body: { error: "not found" } });
    expect(await send("PUT", "/add", "data")).toEqual({ status: 404, body: { error: "not found" } });
    expect(await send("DELETE", `/upload/${hash}`)).toEqual({ status: 200, body: { ok: true } });
    expect(await send("GET", `/upload/${hash}`)).toEqual({ status: 404, body: { error: "no such upload" } });
  });
});
