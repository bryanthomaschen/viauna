// The server's own icon and the web app manifest (server/branding.ts), and the `viauna icon`
// commands (server/cli.ts).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ICON_SETTING, checkIcon, iconFile, iconInfo, manifest, resetIcon, setIcon } from "../server/branding.ts";
import { setOverrides } from "../server/config.ts";
import { recentChanges } from "../server/instance.ts";
import { openState, setState, state } from "../server/state/db.ts";

/** A real PNG of one colour, `width` by `height`. */
function png(width: number, height = width): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x40)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const BUILT = JSON.stringify({ name: "Viauna", short_name: "Viauna", start_url: "/", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }] });

beforeEach(async () => setState(await openState(undefined, ":memory:")));
afterEach(() => {
  setState(null);
  setOverrides(new Map());
});

describe("an icon", () => {
  it("is a square PNG of a sensible size", () => {
    expect(checkIcon(png(512))).toEqual({ width: 512, height: 512 });
    expect(checkIcon(png(180))).toEqual({ width: 180, height: 180 });
    expect(() => checkIcon(png(512, 256))).toThrow(/square: this one is 512×256/);
    expect(() => checkIcon(png(64))).toThrow(/at least 180×180/);
    expect(() => checkIcon(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toThrow(/must be a PNG/);
    expect(() => checkIcon(Buffer.alloc(2 * 1024 * 1024))).toThrow(/at most 1 MB/);
  });

  it("is kept in the state store, served by its bytes, and its changes recorded", async () => {
    expect(await iconInfo()).toBeNull();
    expect(await iconFile()).toBeNull();
    const first = png(512);
    const info = await setIcon(first, "ann@example.test");
    expect(info).toMatchObject({ width: 512, height: 512, bytes: first.length, updatedBy: "ann@example.test" });
    expect(await iconInfo()).toMatchObject({ width: 512, hash: info.hash, bytes: first.length });
    expect((await iconFile())!.data.equals(first)).toBe(true);

    // Another replaces it, and what's served follows.
    const second = png(256);
    await setIcon(second, "command line");
    expect((await iconFile())!.data.equals(second)).toBe(true);

    expect(await resetIcon("ann@example.test")).toBe(true);
    expect(await resetIcon("ann@example.test")).toBe(false);
    expect(await iconFile()).toBeNull();

    const changes = (await recentChanges()).filter((c) => c.setting === ICON_SETTING);
    expect(changes.map((c) => [c.label, c.actor, c.oldValue, c.newValue])).toEqual([
      ["Icon", "ann@example.test", `256×256 PNG (${(await hashOf(second)).slice(0, 8)})`, null],
      ["Icon", "command line", `512×512 PNG (${info.hash.slice(0, 8)})`, `256×256 PNG (${(await hashOf(second)).slice(0, 8)})`],
      ["Icon", "ann@example.test", null, `512×512 PNG (${info.hash.slice(0, 8)})`],
    ]);
  });

  it("isn't stored when it's refused", async () => {
    await expect(setIcon(png(300, 200), "ann@example.test")).rejects.toThrow(/square/);
    expect(await state().selectFrom("instance_files").selectAll().execute()).toEqual([]);
    expect(await state().selectFrom("admin_log").selectAll().execute()).toEqual([]);
  });
});

const hashOf = async (data: Buffer) => (await import("node:crypto")).createHash("sha256").update(data).digest("hex");

describe("the manifest", () => {
  it("names the app with APP_NAME, and shows the server's icon when it has one", () => {
    setOverrides(new Map([["appName", "Mail"]]));
    expect(JSON.parse(manifest(BUILT, null))).toMatchObject({ name: "Mail", short_name: "Mail", icons: [{ src: "/icon-192.png" }] });
    expect(JSON.parse(manifest(BUILT, { width: 512, hash: "ab".repeat(32) })).icons).toEqual([
      { src: `/icon.png?v=${"ab".repeat(8)}`, sizes: "512x512", type: "image/png", purpose: "any" },
    ]);
  });
});

describe("viauna icon", () => {
  it("sets, shows and resets the icon from a file", async () => {
    const { main } = await import("../server/cli.ts");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viauna-icon-"));
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) }, { dataDir: dir, databaseUrl: undefined });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    try {
      fs.writeFileSync(path.join(dir, "mail.png"), png(512));
      fs.writeFileSync(path.join(dir, "wide.png"), png(512, 300));
      expect(await run("icon")).toMatchObject({ code: 0, out: "Viauna's own icon (none set)" });
      expect(await run("icon", "set", path.join(dir, "wide.png"))).toMatchObject({ code: 1, err: expect.stringMatching(/square/) });
      expect(await run("icon", "set", path.join(dir, "mail.png"))).toMatchObject({ code: 0, out: expect.stringMatching(/^The icon is now 512×512 PNG/) });
      expect((await run("icon")).out).toMatch(/^512×512 PNG \([0-9a-f]{8}\), \d+ KB, set by command line/);
      expect(await run("icon", "reset")).toMatchObject({ code: 0, out: "The icon is Viauna's again." });
      expect(await run("icon", "set")).toMatchObject({ code: 2 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
