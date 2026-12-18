// Sign-in is the mailbox's own IMAP login — Viauna has no user database of its own.
// A browser session can hold several mailboxes (Gmail's account switcher), each
// proven with its own password at sign-in.
import { type Transaction, sql } from "kysely";
import { type Endpoint, type Security, config, endpointKey, setting } from "./config.ts";
import {
  type Credentials,
  decryptCredentials,
  encryptCredentials,
  newSessionCookie,
  parseSessionCookie,
  sha256,
} from "./crypto.ts";
import { verifyLogin } from "./imap/connection.ts";
import { markProven, stopRuntime } from "./imap/pool.ts";
import { ensureIndexAccount } from "./imap/store.ts";
import { checkCustomHost } from "./netpolicy.ts";
import type { AccountInfo } from "./imap/runtime.ts";
import { log } from "./log.ts";
import { MIN_PASSWORD, newPasswordProblem } from "./breach.ts";
import { passwordChangeFor, runPasswordChange } from "./password.ts";
import { TwoStepError, type Waiting, type WaitingAccount, afterSecondStep, holdSignIn, proveSecondStep, secondStepFor } from "./twostep.ts";
import { type StateSchema, state, stateStore, toNumber } from "./state/db.ts";
import { giveBack, take } from "./attempts.ts";

export { giveBack, take };

export const COOKIE_NAME = "viauna_session";
const DAY = 86_400_000;
/** Wrong passwords for one login in a day, from anywhere (docs/how-it-works/limits.md). */
export const SIGN_IN_PER_DAY = 50;

export interface SessionAccount {
  index: number;
  account: AccountInfo;
  credential: Uint8Array;
}

export interface AuthContext {
  sessionHash: string;
  cookieKey: string;
  accounts: SessionAccount[];
  /** The expiry moved on just now: the browser's cookie should too. */
  extended?: boolean;
}

interface AccountRecord {
  id: number;
  login: string;
  email: string;
  imap: string;
  smtp: string;
}

export function accountInfo(row: AccountRecord): AccountInfo {
  return { id: row.id, login: row.login, email: row.email, imap: JSON.parse(row.imap), smtp: JSON.parse(row.smtp) };
}

/**
 * The browser's session, from its cookie. With `from` (the request's address and user
 * agent), a session used from an address or browser other than the one it was last used
 * from records it, so the mailbox's list of browsers (browsers.ts) shows where it is used.
 */
export async function loadSession(cookie: string | undefined, from?: { ip: string; userAgent: string }): Promise<AuthContext | null> {
  const parsed = parseSessionCookie(cookie);
  if (!parsed) return null;
  const hash = sha256(parsed.sid);
  const now = Date.now();
  const session = await state()
    .selectFrom("sessions")
    .select(["id", "seen_at", "expires_at", "ip", "user_agent", "last_ip", "last_user_agent"])
    .where("id", "=", hash)
    .executeTakeFirst();
  if (!session || toNumber(session.expires_at) < now) return null;
  const extended = now - toNumber(session.seen_at) > 3600_000;
  const userAgent = from?.userAgent.slice(0, 300) ?? "";
  const moved = !!from && (from.ip !== (session.last_ip ?? session.ip) || userAgent !== (session.last_user_agent ?? session.user_agent ?? ""));
  if (extended || moved) {
    // Sliding expiry, written at most hourly; where it's used from, when that changes.
    await state()
      .updateTable("sessions")
      .set({
        ...(extended ? { seen_at: now, expires_at: now + config.sessionDays * DAY } : {}),
        ...(moved && from ? { last_ip: from.ip, last_user_agent: userAgent } : {}),
      })
      .where("id", "=", hash)
      .execute();
  }
  const rows = await state()
    .selectFrom("session_accounts as sa")
    .innerJoin("accounts as a", "a.id", "sa.account_id")
    .select(["a.id", "a.login", "a.email", "a.imap", "a.smtp", "sa.credential"])
    .where("sa.session_id", "=", hash)
    .orderBy("sa.position")
    .execute();
  for (const r of rows) ensureIndexAccount(r);
  return {
    sessionHash: hash,
    cookieKey: parsed.key,
    accounts: rows.map((r, index) => ({ index, account: accountInfo(r), credential: r.credential })),
    extended,
  };
}

export function credentialsFor(ctx: AuthContext, sa: SessionAccount): Credentials | null {
  return decryptCredentials(sa.credential, ctx.cookieKey, ctx.sessionHash, sa.account.id);
}

/**
 * Keeps the password for an address's own mail server (identities.ts) with the mailbox's in
 * this session, encrypted the same way, so only this browser can use it and it goes when
 * the session does; null forgets it. Returns the session's credentials as they now are.
 */
export async function keepServerPassword(ctx: AuthContext, sa: SessionAccount, identityId: number, server: Credentials | null): Promise<Credentials> {
  const creds = credentialsFor(ctx, sa);
  if (!creds) throw new Error("This session's sign-in for the mailbox can't be read.");
  const servers = { ...creds.servers };
  if (server) servers[identityId] = { user: server.user, pass: server.pass };
  else delete servers[identityId];
  const next: Credentials = { ...creds, servers };
  const credential = encryptCredentials(next, ctx.cookieKey, ctx.sessionHash, sa.account.id);
  await state()
    .updateTable("session_accounts")
    .set({ credential })
    .where("session_id", "=", ctx.sessionHash)
    .where("account_id", "=", sa.account.id)
    .execute();
  sa.credential = credential;
  return next;
}

// ------------------------------------------------------------------ rate limiting

// ------------------------------------------------------------------ sign-in

export interface ServerInput {
  host: string;
  port: number;
  security: Security;
}

export interface SignInInput {
  email: string;
  password: string;
  /** Login name when it isn't the email address. */
  username?: string;
  imap?: ServerInput;
  smtp?: ServerInput;
}

export type SignInResult =
  | { ok: true; cookie?: string; index: number; codes?: string[] }
  /** The password was right; the second step (twostep.ts) comes next, with this token. */
  | { ok: true; twoStep: Waiting }
  | { ok: false; status: number; error: string };

/** A user-supplied server must be a public host, or it is a way to probe our network. */
function validPort(p: unknown): p is number {
  return typeof p === "number" && Number.isInteger(p) && p > 0 && p < 65536;
}

async function resolveEndpoints(input: SignInInput): Promise<{ imap: Endpoint; smtp: Endpoint } | { error: string }> {
  const custom = input.imap?.host || input.smtp?.host;
  if (custom) {
    if (!config.allowCustomServers) return { error: "This server only signs in to its own mail server." };
    const imap = input.imap;
    const smtp = input.smtp;
    if (!imap?.host || !smtp?.host || !validPort(imap.port) || !validPort(smtp.port)) {
      return { error: "Enter both the IMAP and SMTP server." };
    }
    for (const host of [imap.host, smtp.host]) {
      const problem = await checkCustomHost(host);
      if (problem) return { error: problem };
    }
    const sec = (s: Security): Security => (["tls", "starttls", "none"].includes(s) ? s : "tls");
    return {
      imap: { host: imap.host, port: imap.port, security: sec(imap.security), verify: true, custom: true },
      smtp: { host: smtp.host, port: smtp.port, security: sec(smtp.security), verify: true, custom: true },
    };
  }
  if (!config.imap || !config.smtp) {
    return { error: "No mail server is configured. Set IMAP_HOST and SMTP_HOST, or ALLOW_CUSTOM_SERVERS." };
  }
  return { imap: config.imap, smtp: config.smtp };
}

/**
 * The login an account on this mail server already has that differs from the one typed
 * only in case, if there is one to prefer: most mail servers (Dovecot, by default) read
 * Ann@example.com and ann@example.com as one mailbox, and accounts here are told apart
 * by login exactly. One with two-step sign-in on comes first, so a login in another case
 * can't go round it; then the login as typed, if it has an account; then the oldest.
 */
async function knownLogin(login: string, imap: Endpoint): Promise<string | null> {
  const lower = login.toLowerCase();
  const onServer = state()
    .selectFrom("accounts as a")
    .leftJoin("two_step as t", "t.account_id", "a.id")
    .select(["a.login", "t.secret"])
    .where("a.imap_hash", "=", sha256(endpointKey(imap)))
    .orderBy("a.id");
  // Every state store lowers ASCII letters the same way. Others they don't (SQLite leaves
  // them), so a login with any is compared here, among the accounts with two-step on.
  const ascii = /^[\x00-\x7f]*$/.test(lower);
  const rows = ascii
    ? await onServer.where(sql<string>`lower(a.login)`, "=", lower).execute()
    : await onServer.where((eb) => eb.or([eb("t.secret", "is not", null), eb("a.login", "=", login)])).execute();
  const same = rows.filter((r) => r.login.toLowerCase() === lower);
  return (same.find((r) => r.secret) ?? same.find((r) => r.login === login) ?? same[0])?.login ?? null;
}

export async function signIn(
  input: SignInInput,
  existing: AuthContext | null,
  meta: { ip: string; userAgent: string },
): Promise<SignInResult> {
  const email = String(input.email ?? "").trim().toLowerCase();
  const password = String(input.password ?? "");
  let login = String(input.username ?? "").trim() || email;
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || !password) {
    return { ok: false, status: 400, error: "Enter your email address and password." };
  }
  if (config.allowedDomains.length) {
    // The login is what the mail server authenticates, so that is what must be in
    // an allowed domain — not just the address typed in the email box.
    const loginDomain = login.includes("@") ? login.split("@").pop()!.toLowerCase() : null;
    const ok = (d: string | null) => !!d && config.allowedDomains.includes(d);
    if (!ok(email.split("@")[1]) || !ok(loginDomain)) {
      return { ok: false, status: 403, error: "That address can't sign in here." };
    }
  }
  const loginKey = `login:${login.toLowerCase()}`;
  if (!take(`ip:${meta.ip}`, 20) || !take(loginKey, 8)) {
    return { ok: false, status: 429, error: "Too many attempts. Wait a few minutes and try again." };
  }
  if (existing && existing.accounts.length >= config.maxAccountsPerSession) {
    return { ok: false, status: 400, error: `You can be signed in to at most ${config.maxAccountsPerSession} accounts.` };
  }

  const endpoints = await resolveEndpoints(input);
  if ("error" in endpoints) return { ok: false, status: 400, error: endpoints.error };

  // The slower limit: guesses spread over many client addresses and kept under the one
  // of 15 minutes would otherwise add up to hundreds a day for one mailbox.
  const dayKey = `login-day:${login.toLowerCase()}`;
  if (!take(dayKey, SIGN_IN_PER_DAY, DAY)) {
    giveBack(loginKey);
    giveBack(`ip:${meta.ip}`);
    return { ok: false, status: 429, error: "Too many wrong passwords for this address today. Try again tomorrow." };
  }

  const creds: Credentials = { user: login, pass: password };
  const result = await verifyLogin(endpoints.imap, creds);
  if (!result.ok) {
    // A server we couldn't reach says nothing about the password.
    if (result.reason !== "auth") {
      giveBack(loginKey);
      giveBack(dayKey);
    } else {
      // The one place a wrong password is recorded with where it came from, for the
      // operator and for a tool that bans guessers (fail2ban). The address comes first:
      // the login is whatever was typed, and nothing typed can come before it.
      log.warn("sign-in failed", { ip: meta.ip, login: login.slice(0, 320) });
    }
    return { ok: false, status: result.reason === "auth" ? 401 : 502, error: result.message };
  }
  giveBack(loginKey);
  giveBack(dayKey);
  giveBack(`ip:${meta.ip}`);

  // The same mailbox under a login written in another case is the account it already
  // has, with its two-step sign-in, not a new one without.
  const known = await knownLogin(login, endpoints.imap);
  if (known && known !== login) {
    const same = await verifyLogin(endpoints.imap, { user: known, pass: password });
    if (same.ok) {
      login = known;
      creds.user = known;
    } else if (same.reason !== "auth") {
      return { ok: false, status: 502, error: same.message };
    }
    // Refused: a mail server that tells the two apart, so they are two mailboxes.
  }

  const who: WaitingAccount = { login, email, imap: endpointKey(endpoints.imap), smtp: endpointKey(endpoints.smtp) };
  const second = await secondStepFor({ login, imap: endpoints.imap });
  if (second) return { ok: true, twoStep: await holdSignIn(who, creds, second) };
  const done = await startSession(who, creds, existing, meta);
  return { ok: true, cookie: done.cookie, index: done.index };
}

/**
 * The second step of a sign-in that needed one: a code from the authenticator app, a
 * backup code, or, where it's required and wasn't set up, the first code from a new app.
 * Then the session, as signIn() makes it without one.
 */
export async function finishSignIn(input: { token?: unknown; code?: unknown }, existing: AuthContext | null, meta: { ip: string; userAgent: string }): Promise<SignInResult> {
  let proven;
  try {
    proven = await proveSecondStep(input, meta);
  } catch (err) {
    if (err instanceof TwoStepError) return { ok: false, status: err.status, error: err.message };
    throw err;
  }
  const done = await startSession(proven.account, proven.creds, existing, meta);
  const { codes } = await afterSecondStep(proven, accountInfo(done.account));
  return { ok: true, cookie: done.cookie, index: done.index, codes };
}

/** Makes or refreshes the account, and signs it in to the browser's session (a new one if it has none). */
async function startSession(who: WaitingAccount, creds: Credentials, existing: AuthContext | null, meta: { ip: string; userAgent: string }) {
  const now = Date.now();
  const { account, cookie, index } = await state().transaction().execute(async (trx) => {
    const account = await upsertAccount(trx, {
      login: who.login, email: who.email, imap: who.imap, imap_hash: sha256(who.imap), smtp: who.smtp, settings: "{}", created_at: now,
    });

    let cookie: string | undefined;
    let sessionHash: string;
    let cookieKey: string;
    if (existing) {
      sessionHash = existing.sessionHash;
      cookieKey = existing.cookieKey;
    } else {
      const fresh = newSessionCookie();
      cookie = fresh.value;
      sessionHash = sha256(fresh.sid);
      cookieKey = fresh.key;
      await trx
        .insertInto("sessions")
        .values({ id: sessionHash, created_at: now, seen_at: now, expires_at: now + config.sessionDays * DAY, user_agent: meta.userAgent.slice(0, 300), ip: meta.ip })
        .execute();
    }
    const credential = encryptCredentials(creds, cookieKey, sessionHash, account.id);
    const current = await trx
      .selectFrom("session_accounts")
      .select("position")
      .where("session_id", "=", sessionHash)
      .where("account_id", "=", account.id)
      .executeTakeFirst();
    if (current) {
      await trx
        .updateTable("session_accounts")
        .set({ credential })
        .where("session_id", "=", sessionHash)
        .where("account_id", "=", account.id)
        .execute();
    } else {
      const max = await trx
        .selectFrom("session_accounts")
        .select((eb) => eb.fn.max("position").as("p"))
        .where("session_id", "=", sessionHash)
        .executeTakeFirst();
      const position = max?.p === null || max?.p === undefined ? 0 : toNumber(max.p) + 1;
      await trx.insertInto("session_accounts").values({ session_id: sessionHash, account_id: account.id, position, credential }).execute();
    }
    const ordered = await trx
      .selectFrom("session_accounts")
      .select("account_id")
      .where("session_id", "=", sessionHash)
      .orderBy("position")
      .execute();
    return { account, cookie, index: ordered.findIndex((r) => r.account_id === account.id) };
  });
  ensureIndexAccount(account);
  markProven(account.id, creds);
  return { account, cookie, index };
}

/** Creates the account, or refreshes its address and SMTP server if it exists. */
async function upsertAccount(trx: Transaction<StateSchema>, values: Omit<AccountRecord, "id"> & { imap_hash: string; settings: string; created_at: number }) {
  const insert = trx.insertInto("accounts").values(values);
  const update = { email: values.email, smtp: values.smtp };
  await (stateStore().dialect === "mysql"
    ? insert.onDuplicateKeyUpdate(update)
    : insert.onConflict((oc) => oc.columns(["login", "imap_hash"]).doUpdateSet(update))
  ).execute();
  return trx
    .selectFrom("accounts")
    .select(["id", "login", "email", "imap", "smtp"])
    .where("login", "=", values.login)
    .where("imap_hash", "=", values.imap_hash)
    .executeTakeFirstOrThrow();
}

// ------------------------------------------------------------------ password change

export type PasswordChangeResult = { ok: true; signedOut: number } | { ok: false; status: number; error: string };

/**
 * Changes the mailbox password through the operator's command or webhook (password.ts),
 * after checking the current one with the mail server. Then this session keeps working
 * with the new password, and every other session signed in to the mailbox is signed out
 * of it, as after a password change anywhere else.
 */
export async function changePassword(
  ctx: AuthContext,
  sa: SessionAccount,
  input: { current?: unknown; next?: unknown },
  meta: { ip: string },
): Promise<PasswordChangeResult> {
  const how = await passwordChangeFor(sa.account);
  if (!how || how.method !== "form") return { ok: false, status: 400, error: "Password changes aren't available here." };
  const current = typeof input.current === "string" ? input.current : "";
  const next = typeof input.next === "string" ? input.next : "";
  if (!current) return { ok: false, status: 400, error: "Enter your current password." };
  if (next.length < MIN_PASSWORD) return { ok: false, status: 400, error: `Use at least ${MIN_PASSWORD} characters.` };
  if (next.length > 1024) return { ok: false, status: 400, error: "That password is too long." };
  if (next === current) return { ok: false, status: 400, error: "Choose a password different from your current one." };

  const { login, email } = sa.account;
  const key = `password:${login.toLowerCase()}`;
  if (!take(`ip:${meta.ip}`, 20) || !take(key, 5)) {
    return { ok: false, status: 429, error: "Too many attempts. Wait a few minutes and try again." };
  }
  const check = await verifyLogin(sa.account.imap, { user: login, pass: current });
  if (!check.ok) {
    if (check.reason !== "auth") giveBack(key);
    return check.reason === "auth"
      ? { ok: false, status: 400, error: "Your current password isn't right." }
      : { ok: false, status: 502, error: check.message };
  }

  // After the current password is proven, so a wrong guess never asks the breach list.
  const problem = await newPasswordProblem(next);
  if (problem) return { ok: false, status: 400, error: problem };

  const result = await runPasswordChange({ login, email, currentPassword: current, newPassword: next });
  if (!result.ok) return { ok: false, status: 400, error: result.error };
  giveBack(key);
  giveBack(`ip:${meta.ip}`);

  // Other addresses' server passwords stay with this session; the others are signed out.
  const creds: Credentials = { ...credentialsFor(ctx, sa), user: login, pass: next };
  const credential = encryptCredentials(creds, ctx.cookieKey, ctx.sessionHash, sa.account.id);
  const signedOut = await state().transaction().execute(async (trx) => {
    await trx
      .updateTable("session_accounts")
      .set({ credential })
      .where("session_id", "=", ctx.sessionHash)
      .where("account_id", "=", sa.account.id)
      .execute();
    const others = (
      await trx
        .selectFrom("session_accounts")
        .select("session_id")
        .where("account_id", "=", sa.account.id)
        .where("session_id", "!=", ctx.sessionHash)
        .execute()
    ).map((r) => r.session_id);
    return dropFromSessions(trx, sa.account.id, others);
  });
  // The running sync still logs in with the old password; start it afresh. The new
  // one is proven on first use, like any other.
  await stopRuntime(sa.account.id);
  log.info("password changed", { account: sa.account.id, method: setting("mailboxAdmin"), otherSessionsSignedOut: signedOut });
  return { ok: true, signedOut };
}

/**
 * Signs a mailbox out of these sessions: its saved password goes from each, and a session
 * left holding no mailbox ends. Other mailboxes signed in beside it stay. Returns how many.
 */
export async function dropFromSessions(trx: Transaction<StateSchema>, accountId: number, sessions: string[]): Promise<number> {
  if (!sessions.length) return 0;
  await trx.deleteFrom("session_accounts").where("account_id", "=", accountId).where("session_id", "in", sessions).execute();
  const left = new Set(
    (await trx.selectFrom("session_accounts").select("session_id").where("session_id", "in", sessions).execute()).map((r) => r.session_id),
  );
  const empty = sessions.filter((id) => !left.has(id));
  if (empty.length) await trx.deleteFrom("sessions").where("id", "in", empty).execute();
  return sessions.length;
}

/** Signs one account out of the session; returns true if the session is now empty. */
export async function signOutAccount(ctx: AuthContext, accountId: number): Promise<boolean> {
  return state().transaction().execute(async (trx) => {
    await trx.deleteFrom("session_accounts").where("session_id", "=", ctx.sessionHash).where("account_id", "=", accountId).execute();
    const left = await trx
      .selectFrom("session_accounts")
      .select((eb) => eb.fn.countAll().as("n"))
      .where("session_id", "=", ctx.sessionHash)
      .executeTakeFirst();
    if (toNumber(left?.n) > 0) return false;
    await trx.deleteFrom("sessions").where("id", "=", ctx.sessionHash).execute();
    return true;
  });
}

export async function signOutAll(ctx: AuthContext) {
  await state().deleteFrom("sessions").where("id", "=", ctx.sessionHash).execute();
}

/** Whether this session is still signed in to the account and unexpired. */
export async function isSignedIn(sessionHash: string, accountId: number): Promise<boolean> {
  const row = await state()
    .selectFrom("session_accounts as sa")
    .innerJoin("sessions as s", "s.id", "sa.session_id")
    .select("sa.account_id")
    .where("sa.session_id", "=", sessionHash)
    .where("sa.account_id", "=", accountId)
    .where("s.expires_at", ">", Date.now())
    .executeTakeFirst();
  return !!row;
}

setInterval(() => {
  state()
    .deleteFrom("sessions")
    .where("expires_at", "<", Date.now())
    .execute()
    .catch((err) => log.warn("expired session cleanup failed", { error: (err as Error).message }));
}, 3600_000).unref();
