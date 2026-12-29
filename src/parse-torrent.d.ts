declare module "parse-torrent" {
  interface ParsedTorrent {
    infoHash: string;
    name?: string;
    announce?: string[];
    // BEP 27, present only when the info dictionary carries the key.
    private?: boolean;
    // A .torrent only. The info dictionary as it was decoded, byte strings
    // left as bytes, and what parse-torrent made of it: each file's path
    // joined from the name and its own segments, and the total length.
    info?: Record<string, unknown>;
    files?: { path: string; name: string; length: number; offset: number }[];
    length?: number;
  }
  export default function parseTorrent(
    torrentId: Uint8Array | string,
  ): Promise<ParsedTorrent>;
}
