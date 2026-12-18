// The server's own icon (admin page > Appearance), in place of Viauna's: a square PNG kept
// in the state store and served wherever Viauna's icon would be (in the page, the browser's
// tab, notifications, a phone's home screen); and the web app manifest, which names an
// installed app with APP_NAME. PNG only: an SVG is a document, which can run script when
// it's opened by itself. Details: docs/how-it-works/data.md and the admin page's docs.
import crypto from "node:crypto";
import { setting } from "./config.ts";
import { log } from "./log.ts";
import { state, toNumber } from "./state/db.ts";

const NAME = "icon";
/** Its key in the record of changes. */
export const ICON_SETTING = "appIcon";
export const ICON_MIN = 180;
export const ICON_MAX = 2048;
export const ICON_BYTES = 1024 * 1024;

export class IconError extends Error {
  status: 400 | 413;
  constructor(message: string, status: 400 | 413 = 400) {
    super(message);
    this.status = status;
  }
}

export interface IconInfo {
  width: number;
  height: number;
  bytes: number;
  hash: string;
  updatedAt: number;
  updatedBy: string;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A PNG's size from its header, or why it can't be the icon. */
export function checkIcon(data: Uint8Array): { width: number; height: number } {
  if (data.length > ICON_BYTES) throw new IconError("The icon can be at most 1 MB.", 413);
  const header = data.length >= 24 && PNG.every((b, i) => data[i] === b) && Buffer.from(data.subarray(12, 16)).toString("latin1") === "IHDR";
  if (!header) throw new IconError("The icon must be a PNG image.");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width !== height) throw new IconError(`The icon must be square: this one is ${width}×${height} pixels.`);
  if (width < ICON_MIN) throw new IconError(`The icon must be at least ${ICON_MIN}×${ICON_MIN} pixels (512×512 is best): this one is ${width}×${height}.`);
  if (width > ICON_MAX) throw new IconError(`The icon can be at most ${ICON_MAX}×${ICON_MAX} pixels: this one is ${width}×${height}.`);
  return { width, height };
}

/** How the record of changes shows an icon. */
export const describeIcon = (i: { width: number; height: number; hash: string } | null) =>
  i ? `${i.width}×${i.height} PNG (${i.hash.slice(0, 8)})` : null;

export async function iconInfo(): Promise<IconInfo | null> {
  const row = await state()
    .selectFrom("instance_files")
    .select(["width", "height", "hash", "updated_at", "updated_by", (eb) => eb.fn<number>("length", ["data"]).as("bytes")])
    .where("name", "=", NAME)
    .executeTakeFirst();
  if (!row) return null;
  return { width: row.width, height: row.height, bytes: toNumber(row.bytes), hash: row.hash, updatedAt: toNumber(row.updated_at), updatedBy: row.updated_by };
}

// The icon is asked for on every page load: its bytes are read from the store only when
// its hash has changed, which another server sharing the store may have done.
let cached: { hash: string; data: Buffer } | null = null;

export async function iconFile(): Promise<{ hash: string; data: Buffer } | null> {
  const row = await state().selectFrom("instance_files").select("hash").where("name", "=", NAME).executeTakeFirst();
  if (!row) return null;
  if (cached?.hash === row.hash) return cached;
  const full = await state().selectFrom("instance_files").select(["hash", "data"]).where("name", "=", NAME).executeTakeFirst();
  if (!full) return null;
  cached = { hash: full.hash, data: Buffer.from(full.data) };
  return cached;
}

/** Makes `data` the server's icon, recording who did it. */
export async function setIcon(data: Uint8Array, by: string): Promise<IconInfo> {
  const { width, height } = checkIcon(data);
  const hash = crypto.createHash("sha256").update(data).digest("hex");
  const before = await iconInfo();
  const now = Date.now();
  await state().transaction().execute(async (trx) => {
    await trx.deleteFrom("instance_files").where("name", "=", NAME).execute();
    await trx
      .insertInto("instance_files")
      .values({ name: NAME, content_type: "image/png", data: Buffer.from(data), width, height, hash, updated_at: now, updated_by: by })
      .execute();
    await trx
      .insertInto("admin_log")
      .values({ at: now, actor: by, setting: ICON_SETTING, old_value: JSON.stringify(describeIcon(before)), new_value: JSON.stringify(describeIcon({ width, height, hash })) })
      .execute();
  });
  log.info("icon changed", { by, width, hash: hash.slice(0, 8) });
  return { width, height, bytes: data.length, hash, updatedAt: now, updatedBy: by };
}

/** Puts Viauna's icon back. False if there was no other. */
export async function resetIcon(by: string): Promise<boolean> {
  const before = await iconInfo();
  if (!before) return false;
  await state().transaction().execute(async (trx) => {
    await trx.deleteFrom("instance_files").where("name", "=", NAME).execute();
    await trx.insertInto("admin_log").values({ at: Date.now(), actor: by, setting: ICON_SETTING, old_value: JSON.stringify(describeIcon(before)), new_value: null }).execute();
  });
  log.info("icon reset", { by });
  return true;
}

/**
 * The web app manifest: the built one, named with APP_NAME, and with the server's own icon
 * in place of Viauna's when it has one.
 */
export function manifest(built: string, icon: { width: number; hash: string } | null): string {
  const m = JSON.parse(built) as Record<string, unknown>;
  const name = setting("appName");
  m.name = name;
  m.short_name = name;
  if (icon) {
    m.icons = [{ src: `/icon.png?v=${icon.hash.slice(0, 16)}`, sizes: `${icon.width}x${icon.width}`, type: "image/png", purpose: "any" }];
  }
  return JSON.stringify(m, null, 2);
}
