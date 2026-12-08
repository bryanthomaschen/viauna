// Two-step sign-in (design/mailbox-administration.md): after the password, a six-digit
// code from an authenticator app (TOTP, RFC 6238), or one of the mailbox's backup codes
// (recovery.ts), which also get people back in under Forgot password?.
//
// TWO_STEP is off, optional (the default: anyone can turn it on), admins (required for
// admins) or everyone (required for all). Where it's required and not set up, the sign-in
// sets it up before it lets the person in. Only for mailboxes on this server's own mail
// server, like recovery. It protects signing in to Viauna, not the mailbox: mail apps sign
// in with the password alone, since IMAP and SMTP can't ask for a code.
//
// The authenticator's secret has to be read to check a code, so it's kept encrypted with
// the server's secret, bound to its mailbox. Each code is taken once: the time step it was
// for is kept, and only later ones are taken after it. Between the password and the code,
// the sign-in waits in pending_sign_ins for ten minutes and five tries, with the password
// encrypted by a key that only the browser has (the second half of the token it's given).
import crypto from "node:crypto";
import { renderSVG } from "uqr";
import { giveBack, take } from "./attempts.ts";
import { type Endpoint, config, endpointKey, onOwnServer, setting } from "./config.ts";
import { type Credentials, decryptCredentials, encryptCredentials, getServerSecret, randomToken, sha256 } from "./crypto.ts";
import type { AccountInfo } from "./imap/runtime.ts";
import { COMMAND_LINE, isAdmin } from "./instance.ts";
import { log } from "./log.ts";
import {
  STRAIGHT_AWAY,
  backupCodesLeft,
  confirmedRecoveryAddress,
  issueBackupCodes,
  mail,
  mailboxAddress,
  notify,
  provePassword,
  useBackupCode,
} from "./recovery.ts";
import { state } from "./state/db.ts";

export class TwoStepError extends Error {
  status: 400 | 401 | 403 | 404 | 410 | 429;
  constructor(message: string, status: 400 | 401 | 403 | 404 | 410 | 429 = 400) {
    super(message);
    this.status = status;
  }
}

export const TWO_STEP_LIMITS = {
  digits: 6,
  period: 30, // seconds
  window: 1, // steps either side of now, for a phone's clock a little off
  waitMinutes: 10, // a sign-in waiting for its code
  tries: 5, // codes per waiting sign-in
  setupMinutes: 15, // a new secret waiting for its first code
};

const WRONG = "That code isn't right. Try the newest one your app shows.";
const GONE = "This sign-in took too long. Start again with your password.";

// ------------------------------------------------------------ codes

/** HOTP (RFC 4226), SHA-1: the code for one counter. */
export function hotp(secret: Buffer, counter: number): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", secret).update(message).digest();
  const at = h[h.length - 1] & 0x0f;
  const n = ((h[at] & 0x7f) << 24) | (h[at + 1] << 16) | (h[at + 2] << 8) | h[at + 3];
  return String(n % 10 ** TWO_STEP_LIMITS.digits).padStart(TWO_STEP_LIMITS.digits, "0");
}

/** The time step (RFC 6238) a moment falls in. */
export const stepAt = (ms: number) => Math.floor(ms / 1000 / TWO_STEP_LIMITS.period);

/** The step `code` is the code for, now or one step either side, and later than `after`; else null. */
export function matchCode(secret: Buffer, code: string, now: number, after: number | null): number | null {
  if (!new RegExp(`^\\d{${TWO_STEP_LIMITS.digits}}$`).test(code)) return null;
  const at = stepAt(now);
  let found: number | null = null;
  for (let step = at - TWO_STEP_LIMITS.window; step <= at + TWO_STEP_LIMITS.window; step++) {
    // Every candidate is compared, so the time taken says nothing about which matched.
    if (crypto.timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(code)) && (after === null || step > after)) found ??= step;
  }
  return found;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function toBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** What an authenticator app needs: the otpauth:// address (in a QR code), and the key to type in. */
function forApp(secret: Buffer, email: string) {
  const key = toBase32(secret);
  const issuer = setting("appName");
  const label = encodeURIComponent(`${issuer}:${email}`);
  const uri = `otpauth://totp/${label}?secret=${key}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TWO_STEP_LIMITS.digits}&period=${TWO_STEP_LIMITS.period}`;
  return { key: key.match(/.{1,4}/g)!.join(" "), uri, qr: renderSVG(uri, { border: 2 }) };
}

// ------------------------------------------------------------ the secret, at rest

const sealKey = () => crypto.createHmac("sha256", getServerSecret()).update("viauna:two-step-secret:v1").digest();

/** The secret, encrypted with the server's secret and bound to `bound` (its mailbox). */
function seal(secret: Buffer, bound: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", sealKey(), iv);
  cipher.setAAD(Buffer.from(bound));
  const body = Buffer.concat([cipher.update(secret), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")}`;
}

function unseal(sealed: string | null, bound: string): Buffer | null {
  if (!sealed?.startsWith("v1.")) return null;
  const buf = Buffer.from(sealed.slice(3), "base64");
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", sealKey(), buf.subarray(0, 12));
    decipher.setAAD(Buffer.from(bound));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
  } catch {
    return null;
  }
}

const boundTo = (accountId: number) => `account:${accountId}`;

// ------------------------------------------------------------ who has it

export type TwoStepPolicy = "off" | "optional" | "admins" | "everyone";

/** Whether this server requires it of a mailbox (by its login, on this server's own mail server). */
export function required(account: Pick<AccountInfo, "login" | "imap">): boolean {
  const policy = setting("twoStep");
  if (policy === "off" || !onOwnServer(account)) return false;
  return policy === "everyone" || (policy === "admins" && isAdmin(account as AccountInfo));
}

export interface TwoStepStatus {
  /** It can be turned on for this mailbox here. */
  offered: boolean;
  on: boolean;
  since: number | null;
  /** This server requires it of this mailbox, so it can't be turned off. */
  required: boolean;
  backupCodesLeft: number;
}

async function row(accountId: number) {
  return state().selectFrom("two_step").selectAll().where("account_id", "=", accountId).executeTakeFirst();
}

export async function twoStepStatus(account: AccountInfo): Promise<TwoStepStatus> {
  const offered = setting("twoStep") !== "off" && onOwnServer(account);
  const r = await row(account.id);
  const on = offered && !!r?.secret;
  return { offered, on, since: on ? r!.on_since : null, required: required(account), backupCodesLeft: on ? await backupCodesLeft(account.id) : 0 };
}

function mustBeOffered(account: AccountInfo) {
  if (setting("twoStep") === "off" || !onOwnServer(account)) throw new TwoStepError("Two-step sign-in isn't available here.", 404);
}

// ------------------------------------------------------------ setting it up, in Settings

/** Step 1, after the password: a new secret, waiting for its first code. */
export async function beginSetup(account: AccountInfo, input: { password?: unknown }, meta: { ip: string }) {
  mustBeOffered(account);
  await provePassword(account, input.password, meta.ip);
  const secret = crypto.randomBytes(20);
  const now = Date.now();
  const pending = { pending_secret: seal(secret, boundTo(account.id)), pending_at: now };
  const updated = await state().updateTable("two_step").set(pending).where("account_id", "=", account.id).executeTakeFirst();
  if (!Number(updated.numUpdatedRows)) {
    await state().insertInto("two_step").values({ account_id: account.id, secret: null, on_since: null, last_step: null, ...pending }).execute();
  }
  return forApp(secret, account.email);
}

/**
 * Step 2: the first code from the app, which proves it's set up. Then it's on (or uses
 * the new app, if it was on). Backup codes are made if the mailbox has none left: they're
 * the way in without the phone.
 */
export async function finishSetup(account: AccountInfo, input: { code?: unknown }): Promise<{ status: TwoStepStatus; codes?: string[] }> {
  mustBeOffered(account);
  if (!take(`two-step-setup:${account.id}`, 10)) throw new TwoStepError("Too many tries. Wait a few minutes and try again.", 429);
  const r = await row(account.id);
  const secret = r?.pending_at && r.pending_at > Date.now() - TWO_STEP_LIMITS.setupMinutes * 60_000 ? unseal(r.pending_secret, boundTo(account.id)) : null;
  if (!r || !secret) throw new TwoStepError("Start again: scan the new code in your app first.", 410);
  const step = matchCode(secret, String(input.code ?? "").replace(/\s+/g, ""), Date.now(), null);
  if (step === null) throw new TwoStepError(WRONG);
  const changing = !!r.secret;
  await state()
    .updateTable("two_step")
    .set({ secret: r.pending_secret, on_since: changing ? r.on_since : Date.now(), last_step: step, pending_secret: null, pending_at: null })
    .where("account_id", "=", account.id)
    .execute();
  giveBack(`two-step-setup:${account.id}`);
  const codes = (await backupCodesLeft(account.id)) ? undefined : await issueBackupCodes(account);
  log.info(changing ? "two-step app changed" : "two-step on", { account: account.id });
  await tell(account.id, changing ? "A new authenticator app was set up" : "Two-step sign-in was turned on", [
    changing
      ? `A new authenticator app was set up for signing in to ${account.email}. Codes from the old one no longer work.`
      : `Signing in to ${account.email} on ${setting("appName")} now asks for a code from your authenticator app after the password. Your mail apps keep signing in with the password alone.`,
    STRAIGHT_AWAY,
  ]);
  return { status: await twoStepStatus(account), codes };
}

/** Turns it off, with the password and a code (or a backup code), unless it's required. */
export async function turnOff(account: AccountInfo, input: { password?: unknown; code?: unknown }, meta: { ip: string }): Promise<TwoStepStatus> {
  mustBeOffered(account);
  if (required(account)) throw new TwoStepError("This server requires two-step sign-in, so it can't be turned off. You can set up another authenticator app instead.", 403);
  await provePassword(account, input.password, meta.ip);
  if (!take(`two-step:${account.login.toLowerCase()}`, 10)) throw new TwoStepError("Too many tries. Wait a few minutes and try again.", 429);
  if (!(await takeSecondStep(account.id, String(input.code ?? "")))) throw new TwoStepError("That code isn't right. Enter one from your app, or a backup code.");
  await state().deleteFrom("two_step").where("account_id", "=", account.id).execute();
  log.info("two-step off", { account: account.id });
  await tell(account.id, "Two-step sign-in was turned off", [
    `Signing in to ${account.email} on ${setting("appName")} no longer asks for a code after the password.`,
    STRAIGHT_AWAY,
  ]);
  return twoStepStatus(account);
}

// ------------------------------------------------------------ the second step

/**
 * Takes a code from the app, or a backup code: "app", "backup", or null. A code from the
 * app is taken once, even by two requests at the same moment: only one moves last_step on.
 */
async function takeSecondStep(accountId: number, input: string): Promise<"app" | "backup" | null> {
  const code = input.replace(/\s+/g, "");
  if (/^\d+$/.test(code)) {
    const r = await row(accountId);
    const secret = unseal(r?.secret ?? null, boundTo(accountId));
    if (!r || !secret) return null;
    const step = matchCode(secret, code, Date.now(), r.last_step === null ? null : Number(r.last_step));
    if (step === null) return null;
    const moved = await state()
      .updateTable("two_step")
      .set({ last_step: step })
      .where("account_id", "=", accountId)
      .where((eb) => eb.or([eb("last_step", "is", null), eb("last_step", "<", step)]))
      .executeTakeFirst();
    return Number(moved.numUpdatedRows) ? "app" : null;
  }
  return (await useBackupCode(accountId, code)) ? "backup" : null;
}

/** What a sign-in needs after its password: "code", "setup" (required, not set up), or nothing. */
export async function secondStepFor(who: { login: string; imap: Endpoint }): Promise<"code" | "setup" | null> {
  if (setting("twoStep") === "off" || !onOwnServer(who)) return null;
  const imapHash = sha256(endpointKey(config.imap!));
  const account = await state().selectFrom("accounts").select("id").where("login", "=", who.login).where("imap_hash", "=", imapHash).executeTakeFirst();
  const r = account ? await row(account.id) : undefined;
  if (r?.secret) return "code";
  return required(who) ? "setup" : null;
}

/** The account a waiting sign-in is for, as signIn() makes or refreshes it. */
export interface WaitingAccount {
  login: string;
  email: string;
  imap: string;
  smtp: string;
}

export interface Waiting {
  token: string;
  kind: "code" | "setup";
  email: string;
  /** For "setup": what the authenticator app needs. */
  app?: { key: string; uri: string; qr: string };
}

/** Holds a sign-in whose password was right until its second step. */
export async function holdSignIn(account: WaitingAccount, creds: Credentials, kind: "code" | "setup"): Promise<Waiting> {
  const id = randomToken();
  const key = randomToken();
  const now = Date.now();
  const secret = kind === "setup" ? crypto.randomBytes(20) : null;
  await state()
    .insertInto("pending_sign_ins")
    .values({
      id: sha256(id),
      account: JSON.stringify(account),
      credential: encryptCredentials(creds, key, sha256(id), 0).toString("base64"),
      purpose: kind,
      setup_secret: secret ? seal(secret, `pending:${sha256(id)}`) : null,
      created_at: now,
      expires_at: now + TWO_STEP_LIMITS.waitMinutes * 60_000,
    })
    .execute();
  return { token: `${id}.${key}`, kind, email: account.email, ...(secret ? { app: forApp(secret, account.email) } : {}) };
}

/** What the code proved, and the waiting sign-in's account and password, to finish it with. */
export interface Proven {
  account: WaitingAccount;
  creds: Credentials;
  method: "app" | "backup" | "setup";
  /** For "setup": the new secret and the step its first code was for, to store once the account exists. */
  setup?: { secret: Buffer; step: number };
}

/**
 * Checks the second step of a waiting sign-in. Right, the waiting sign-in is gone and
 * what it holds comes back; wrong, it's counted, and after five it's gone too.
 */
export async function proveSecondStep(input: { token?: unknown; code?: unknown }, meta: { ip: string }): Promise<Proven> {
  const [id, key] = typeof input.token === "string" ? input.token.split(".") : [];
  if (!id || !key) throw new TwoStepError(GONE, 410);
  const hash = sha256(id);
  const waiting = await state().selectFrom("pending_sign_ins").selectAll().where("id", "=", hash).executeTakeFirst();
  if (!waiting || waiting.expires_at < Date.now() || waiting.tries >= TWO_STEP_LIMITS.tries) throw new TwoStepError(GONE, 410);
  const creds = decryptCredentials(Buffer.from(waiting.credential, "base64"), key, hash, 0);
  if (!creds) throw new TwoStepError(GONE, 410);
  const account = JSON.parse(waiting.account) as WaitingAccount;
  if (!take(`ip:${meta.ip}`, 20) || !take(`two-step:${account.login.toLowerCase()}`, 10)) {
    throw new TwoStepError("Too many tries. Wait a few minutes and try again.", 429);
  }
  const code = String(input.code ?? "").replace(/\s+/g, "");
  let proven: Proven | null = null;
  if (waiting.purpose === "setup") {
    const secret = unseal(waiting.setup_secret, `pending:${hash}`);
    const step = secret ? matchCode(secret, code, Date.now(), null) : null;
    if (secret && step !== null) proven = { account, creds, method: "setup", setup: { secret, step } };
  } else {
    const imapHash = sha256(account.imap);
    const found = await state().selectFrom("accounts").select("id").where("login", "=", account.login).where("imap_hash", "=", imapHash).executeTakeFirst();
    const method = found ? await takeSecondStep(found.id, code) : null;
    if (method) proven = { account, creds, method };
  }
  if (!proven) {
    await state().updateTable("pending_sign_ins").set({ tries: waiting.tries + 1 }).where("id", "=", hash).execute();
    if (waiting.tries + 1 >= TWO_STEP_LIMITS.tries) {
      await state().deleteFrom("pending_sign_ins").where("id", "=", hash).execute();
      throw new TwoStepError("That code isn't right, and that was the last try. Start again with your password.", 410);
    }
    throw new TwoStepError(waiting.purpose === "setup" ? WRONG : "That code isn't right. Enter the newest one from your app, or a backup code.", 401);
  }
  await state().deleteFrom("pending_sign_ins").where("id", "=", hash).execute();
  giveBack(`two-step:${account.login.toLowerCase()}`);
  giveBack(`ip:${meta.ip}`);
  return proven;
}

/**
 * After the sign-in is finished (auth.ts): for a setup, stores the new secret against the
 * account and makes backup codes if it has none; for a backup code, tells the mailbox.
 */
export async function afterSecondStep(proven: Proven, account: AccountInfo): Promise<{ codes?: string[] }> {
  if (proven.method === "setup" && proven.setup) return { codes: await activate(account, proven.setup) };
  if (proven.method === "backup") {
    const left = await backupCodesLeft(account.id);
    log.info("signed in with a backup code", { account: account.id, left });
    await tell(account.id, "A backup code was used to sign in", [
      `Someone signed in to ${account.email} on ${setting("appName")} with one of its backup codes, in place of a code from the authenticator app. ${left} ${left === 1 ? "code is" : "codes are"} left.`,
      `${STRAIGHT_AWAY} If you've lost your phone, set up a new authenticator app in Settings > Accounts.`,
    ]);
  }
  return {};
}

/** A setup made at sign-in: sealed for its now-known mailbox and turned on, with backup codes if it has none left. */
async function activate(account: AccountInfo, setup: { secret: Buffer; step: number }): Promise<string[] | undefined> {
  const values = { secret: seal(setup.secret, boundTo(account.id)), on_since: Date.now(), last_step: setup.step, pending_secret: null, pending_at: null };
  const updated = await state().updateTable("two_step").set(values).where("account_id", "=", account.id).executeTakeFirst();
  if (!Number(updated.numUpdatedRows)) await state().insertInto("two_step").values({ account_id: account.id, ...values }).execute();
  log.info("two-step on, at sign-in", { account: account.id });
  await tell(account.id, "Two-step sign-in was turned on", [
    `Signing in to ${account.email} on ${setting("appName")} now asks for a code from your authenticator app after the password. Your mail apps keep signing in with the password alone.`,
    STRAIGHT_AWAY,
  ]);
  return (await backupCodesLeft(account.id)) ? undefined : issueBackupCodes(account);
}

// ------------------------------------------------------------ an admin turns it off

/** For the admin page and the command line: whether a mailbox has it on. */
export async function twoStepOf(login: string): Promise<{ on: boolean; since: number | null } | null> {
  if (!config.imap) return null;
  const imapHash = sha256(endpointKey(config.imap));
  const account = await state().selectFrom("accounts").select("id").where("login", "=", login).where("imap_hash", "=", imapHash).executeTakeFirst();
  if (!account) return { on: false, since: null };
  const r = await row(account.id);
  return { on: !!r?.secret, since: r?.secret ? r.on_since : null };
}

/**
 * For someone who lost their phone and their backup codes: they then sign in with the
 * password alone (or set it up again, where it's required). Recorded in Recent changes,
 * and the mailbox and its recovery address are told. `by` is the admin's login, or
 * COMMAND_LINE.
 */
export async function adminTurnOff(login: string, by: string): Promise<boolean> {
  if (!config.imap) return false;
  const imapHash = sha256(endpointKey(config.imap));
  const accounts = await state().selectFrom("accounts").select(["id", "email"]).where("login", "=", login).where("imap_hash", "=", imapHash).execute();
  let turnedOff = false;
  for (const a of accounts) {
    const removed = await state().deleteFrom("two_step").where("account_id", "=", a.id).where("secret", "is not", null).executeTakeFirst();
    if (!Number(removed.numDeletedRows)) continue;
    turnedOff = true;
    await tell(a.id, "Two-step sign-in was turned off by an admin", [
      `${by === COMMAND_LINE ? "Whoever runs this server" : `An admin (${by})`} turned off two-step sign-in for ${a.email}, so signing in to ${setting("appName")} asks only for the password${required({ login, imap: config.imap }) ? ", and then to set up an authenticator app again" : ""}.`,
      STRAIGHT_AWAY,
    ], true, true);
  }
  if (turnedOff) {
    await state()
      .insertInto("admin_log")
      .values({ at: Date.now(), actor: by, setting: `Two-step sign-in for ${login}`, old_value: JSON.stringify("On"), new_value: JSON.stringify("Off") })
      .execute();
    log.info("two-step turned off by an admin", { by });
  }
  return turnedOff;
}

// ------------------------------------------------------------ notices

/**
 * A notice to the mailbox, and also to its recovery address when `both`. Sent in the
 * background, unless `wait` (the command line, which would exit before it went).
 */
async function tell(accountId: number, subject: string, paragraphs: string[], both = false, wait = false) {
  const content = mail(subject, paragraphs);
  const sends = [notify(await mailboxAddress(accountId), content, subject)];
  if (both) sends.push(notify(await confirmedRecoveryAddress(accountId), content, `${subject}, to the recovery address`));
  if (wait) await Promise.all(sends);
}

/** Waiting sign-ins that can no longer finish are cleared away every few minutes. */
setInterval(() => {
  state()
    .deleteFrom("pending_sign_ins")
    .where("expires_at", "<", Date.now())
    .execute()
    .catch((err) => log.warn("waiting sign-in cleanup failed", { error: (err as Error).message }));
}, 300_000).unref();
