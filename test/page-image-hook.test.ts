/**
 * The page image hook as the runtime calls it. Each bridge that works on its page images is put
 * through the core's own `processPageImage`, with an image as its source serves it. The core holds
 * a bridge to what it declares (bytes only from a bridge that asked for them, every rectangle of a
 * layout inside its image), so this is where a bridge and the contract are seen to agree.
 */
import { describe, expect, test } from "bun:test";
import { createCipheriv } from "node:crypto";
import type { HostCapabilities } from "@comical/contract";
import { processPageImage } from "@comical/core";
import asura from "../src/asurascans.ts";
import mangago from "../src/mangago.ts";
import mangaplus from "../src/mangaplus.ts";
import toonkotsu from "../src/toonkotsu.ts";

const caps: HostCapabilities = {
  network: { request: async (req) => ({ url: req.url, status: 404, statusText: "", headers: {}, body: "" }) },
  storage: { get: async () => undefined, set: async () => {}, delete: async () => {}, keys: async () => [], secure: { get: async () => undefined, set: async () => {}, delete: async () => {}, keys: async () => [] } },
  log: { debug() {}, info() {}, warn() {}, error() {} },
  settings: {},
};

/** A PNG's first bytes, enough for its size to be read, followed by `body` bytes of filler. */
function png(width: number, height: number, body = 0): Uint8Array {
  const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const head = [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, ...be(width), ...be(height), 8, 6, 0, 0, 0];
  return Uint8Array.from([...head, ...Array.from({ length: body }, (_, i) => (i * 29 + 11) & 0xff)]);
}

describe("bridges that answer with bytes", () => {
  test("MANGA Plus: the served bytes come back as the image", async () => {
    const bridge = mangaplus(caps);
    const image = png(800, 1200, 500);
    const key = Uint8Array.from({ length: 64 }, (_, i) => (i * 37 + 1) & 0xff);
    const served = image.map((b, i) => b ^ key[i % key.length]!);
    const before = Array.from(served);

    const out = await processPageImage({
      info: bridge.info,
      bridge,
      url: "https://jumpg-assets3.tokyo-cdn.com/p/1.jpg",
      bytes: served,
      headers: {},
      context: { xor: Buffer.from(key).toString("hex") },
    });
    expect(Array.from(out.bytes)).toEqual(Array.from(image));
    expect(out.format).toBe("png");
    expect(out.layout).toBeUndefined();
    expect(Array.from(served)).toEqual(before);
  });

  test("Toonkotsu: the served bytes come back as the image", async () => {
    const bridge = toonkotsu(caps);
    const image = png(720, 10240, 4099);
    const key = Uint8Array.from({ length: 32 }, (_, i) => (i * 53 + 7) & 0xff);
    const nonce = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const counter = new Uint8Array(16);
    counter.set(nonce);
    const cipher = createCipheriv("aes-256-ctr", key, counter);
    const served = new Uint8Array(Buffer.concat([cipher.update(image), cipher.final()]));

    const out = await processPageImage({
      info: bridge.info,
      bridge,
      url: "https://toonkotsu.com/cdn/e/x.bin",
      bytes: served,
      headers: {},
      context: { k: Buffer.from(key).toString("base64url"), n: Buffer.from(nonce).toString("base64url") },
    });
    expect(Array.from(out.bytes)).toEqual(Array.from(image));
    expect(out.format).toBe("png");
    expect(out.layout).toBeUndefined();
  });

  test("a page with nothing to go on is served as it came", async () => {
    const image = png(10, 10, 20);
    for (const bridge of [mangaplus(caps), toonkotsu(caps)]) {
      const out = await processPageImage({ info: bridge.info, bridge, url: "https://x.test/1", bytes: image, headers: {}, context: {} });
      expect(out).toEqual({ bytes: image, format: "png" });
    }
  });
});

describe("bridges that answer with a layout", () => {
  test("Asura Scans: a layout for the image as served, and the image untouched", async () => {
    const bridge = asura(caps);
    expect(bridge.info.images?.process).toEqual({});
    const image = png(100, 60);
    const out = await processPageImage({
      info: bridge.info,
      bridge,
      url: "https://cdn.asurascans.com/x.webp",
      bytes: image,
      headers: {},
      context: { tiles: "[1,2,3,0]", cols: "2", rows: "2" },
    });
    expect(out.bytes).toBe(image);
    expect(out.layout).toMatchObject({ width: 100, height: 60 });
    expect(out.layout!.ops).toHaveLength(4);
  });

  test("Mangago: a layout for the image as served, and the image untouched", async () => {
    const bridge = mangago(caps);
    expect(bridge.info.images?.process).toEqual({});
    const image = png(905, 1300);
    const out = await processPageImage({
      info: bridge.info,
      bridge,
      url: "https://iweb1.mangapicgallery.com/r/cspiclink/x/1/1.jpg",
      bytes: image,
      headers: {},
      context: { order: "3a2a1a0", cols: "2" },
    });
    expect(out.bytes).toBe(image);
    expect(out.layout).toMatchObject({ width: 905, height: 1300 });
    // Four tiles of 452×650, and the odd column of pixels on the right copied through.
    expect(out.layout!.ops).toHaveLength(5);
  });
});
