import fs from "node:fs";
import path from "node:path";
import type { HttpBindings } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import {
  type AuthContext,
  COOKIE_NAME,
  type SessionAccount,
  changePassword,
  credentialsFor,
  isSignedIn,
  keepServerPassword,
  finishSignIn,
  loadSession,
  signIn,
  signOutAccount,
  signOutAll,
  take,
} from "./auth.ts";
import {
  CalendarError,
  calendarEvents,
  createCalendar,
  createEvent,
  deleteCalendar,
  deleteEvent,
  eventObject,
  eventsBetween,
  exportCalendar,
  getEvent,
  importEvents,
  dropSecret,
  listCalendars,
  makeSecret,
  refreshFeed,
  secretCalendar,
  setSecretMode,
  searchEvents,
  subscribe,
  undoChange,
  updateCalendar,
  updateEvent,
} from "./calendar.ts";
import { VERSION, config, parseSetting, setting, settingDef } from "./config.ts";
import {
  ContactError,
  contactLabels,
  contactWithAddress,
  contactsToTidy,
  createContact,
  deleteContacts,
  exportVCards,
  getContact,
  importVCards,
  listContacts,
  removeLabel,
  renameLabel,
  suggest,
  tidyContacts,
  updateContact,
} from "./contacts.ts";
import { type Credentials, sha256 } from "./crypto.ts";
import { db } from "./db.ts";
import { contactEvents, syncContacts, syncSoon, syncStatus, syncsContacts } from "./contacts-sync.ts";
import { FeedError } from "./feeds.ts";
import { type InvitationAction, actOnInvitation, answerEvent, calendarPart, notifyGuests, readItip, viewInvitation } from "./invitations.ts";
import { FilterError, cleanFilter, cleanVacation, loadFilters, refreshVacation, saveFilters, unavailable } from "./filters.ts";
import {
  IdentityError,
  addIdentity,
  checkAgain,
  checkServerPassword,
  confirmCode,
  listIdentities,
  myAddresses,
  removeIdentity,
  renameIdentity,
  sendCode,
} from "./identities.ts";
import { MailboxAuthError, runtimeFor, stillProven } from "./imap/pool.ts";
import { type AccountInfo, type AccountRuntime, type ChangeEvent, syncable } from "./imap/runtime.ts";
import { type MailboxRow, getMailbox, getMailboxes, specialUseName } from "./imap/store.ts";
import { changeSettings, describeSettings, isAdmin, recentChanges, serverFacts, settingsEvents } from "./instance.ts";
import { log } from "./log.ts";
import { ActionError, type ActionInput, ensureSpecial, perform, undo } from "./mail/actions.ts";
import { ComposeError, type ComposeInput, discardDraft, saveDraft, saveUpload, sendMessage } from "./mail/compose.ts";
import { getParsed, getRaw } from "./mail/fetch.ts";
import { LabelError, createLabel, deleteLabel, listLabels, updateLabel } from "./mail/labels.ts";
import { attachmentList, editorHtml, render } from "./mail/render.ts";
import { parseQuery, searchThreads } from "./mail/search.ts";
import { type View, conversation, listThreads, parseView } from "./mail/views.ts";
import { lookUpMailbox, setOpen } from "./mailboxes.ts";
import { TwoStepError, adminTurnOff, beginSetup, finishSetup, required as twoStepRequired, turnOff, twoStepOf, twoStepStatus } from "./twostep.ts";
import { canClose, canReset, passwordChangeFor } from "./password.ts";
import {
  RecoveryError,
  adminTarget,
  confirmRecoveryAddress,
  createResetLink,
  finishReset,
  newBackupCodes,
  provePassword,
  recoveryOffered,
  recoveryStatus,
  removeRecoveryAddress,
  resendConfirmation,
  resetTokenInfo,
  setRecoveryAddress,
  startRecovery,
  verifyRecovery,
} from "./recovery.ts";
import { PushError, addSubscription, pushTo, removeSubscription, vapidPublicKey } from "./push.ts";
import { signOutBrowser, signOutOtherBrowsers, signedInBrowsers } from "./browsers.ts";
import { ICON_BYTES, IconError, iconFile, iconInfo, manifest, resetIcon, setIcon } from "./branding.ts";
import { type Notice, reminderEvents } from "./reminders.ts";
import { emailReminders } from "./sender.ts";
import { accountSettingsEvents, getSettings, isTrustedSender, noteSeenZone, trustSender, updateSettings } from "./settings.ts";

type Env = {
  Bindings: HttpBindings;
  Variables: {
    auth: AuthContext | null;
    sa: SessionAccount;
    rt: AccountRuntime;
    creds: Credentials;
  };
};

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // Remote images inside messages are allowed here and restricted per message by the
  // iframe's own CSP (srcdoc documents inherit this policy, so it must be the looser one).
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data: https: http:",
  "connect-src 'self'",
  "frame-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function clientIp(c: Context<Env>): string {
  if (config.trustProxy) {
    // The last entry is the one our own proxy appended; anything to its left came
    // from the client and can say whatever it likes.
    const fwd = c.req.header("x-forwarded-for");
    if (fwd) return fwd.split(",").pop()!.trim();
  }
  return c.env?.incoming?.socket?.remoteAddress ?? "unknown";
}

/**
 * Whether a state-changing request came from our own pages. With PUBLIC_URL set
 * the origin must match it exactly; without it, the origin's host must be the host
 * the request was addressed to (the scheme isn't knowable behind a TLS proxy).
 */
function sameOrigin(c: Context<Env>, origin: string | null): boolean {
  if (!origin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (config.publicUrl) return parsed.origin === new URL(config.publicUrl).origin;
  const host = (config.trustProxy && c.req.header("x-forwarded-host")) || c.req.header("host") || "";
  return !!host && parsed.host === host;
}

/**
 * The host our pages are at, as sameOrigin() judges it, when it can be written in a
 * content policy (a name or IPv4 address, with or without a port); else null.
 */
function pageHost(c: Context<Env>): string | null {
  const host = config.publicUrl
    ? new URL(config.publicUrl).host
    : (config.trustProxy && c.req.header("x-forwarded-host")) || c.req.header("host") || "";
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(host) ? host : null;
}

/**
 * What a browser is loading the answer as (Sec-Fetch-Dest) that the API never is, but that
 * a message can ask for: its CSS may name any address of ours (`background: url(/api/...)`),
 * and the browser fetches it with the reader's cookie. Only a message's own pictures are
 * loaded that way. A browser that doesn't say is let through, as before.
 */
const LOADED_AS_CONTENT = new Set(["image", "style", "font", "audio", "video", "track", "script", "object", "embed", "manifest", "xslt"]);
const PICTURE_PATH = /^\/api\/u\/\d+\/messages\/\d+\/\d+\/(cid\/[^/]+|attachments\/\d+)$/;

function setSessionCookie(c: Context<Env>, value: string) {
  setCookie(c, COOKIE_NAME, value, {
    path: "/",
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: "Lax",
    maxAge: config.sessionDays * 86_400,
  });
}

function int(value: string | undefined, fallback = NaN): number {
  const n = Number(value);
  return Number.isInteger(n) ? n : fallback;
}

function mailboxJson(mb: MailboxRow, accountId: number) {
  const use = specialUseName(mb.special_use);
  const unread = db().get<{ n: number }>(
    "SELECT COUNT(DISTINCT thread_id) AS n FROM messages WHERE mailbox_id = ? AND seen = 0",
    mb.id,
  )!.n;
  const total = db().get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE mailbox_id = ?", mb.id)!.n;
  return {
    id: mb.id,
    path: mb.path,
    name: mb.name,
    parentPath: mb.parent_path,
    delimiter: mb.delimiter,
    specialUse: use,
    selectable: !!mb.selectable,
    subscribed: !!mb.subscribed,
    // Before the folder is fully indexed, the server's count is the honest one.
    unread: mb.backfill_done ? unread : Math.max(unread, mb.unseen ?? 0),
    total: mb.backfill_done ? total : (mb.total ?? total),
    indexed: total,
    syncing: !!mb.selectable && !mb.backfill_done,
    accountId,
  };
}

function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain"]);

export function createApp() {
  const app = new Hono<Env>();

  app.onError((err, c) => {
    if (err instanceof MailboxAuthError) return c.json({ error: err.message, reauth: true }, 401);
    if (err instanceof ActionError || err instanceof ComposeError) return c.json({ error: err.message }, err.status as 400);
    if (err instanceof LabelError) return c.json({ error: err.message }, 400);
    if (err instanceof ContactError) return c.json({ error: err.message }, err.status as 400);
    if (err instanceof FilterError) return c.json({ error: err.message, ...(err.needsPassword ? { needsPassword: true } : {}) }, err.status as 400);
    if (err instanceof IdentityError) return c.json({ error: err.message }, err.status);
    if (err instanceof IconError) return c.json({ error: err.message }, err.status);
    if (err instanceof RecoveryError || err instanceof TwoStepError) return c.json({ error: err.message }, err.status);
    if (err instanceof CalendarError) return c.json({ error: err.message }, err.status as 400);
    if (err instanceof FeedError || err instanceof PushError) return c.json({ error: err.message }, 400);
    log.error("request failed", { path: c.req.path, error: (err as Error).message, stack: (err as Error).stack });
    const message = /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|Connection not available|closed/i.test((err as Error).message)
      ? "The mail server isn't responding. Try again in a moment."
      : "Something went wrong.";
    return c.json({ error: message }, 500);
  });

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "DENY");
    c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()");
    if (!c.res.headers.get("Content-Security-Policy")) c.header("Content-Security-Policy", APP_CSP);
  });

  // CSRF: state-changing requests must come from our own pages.
  app.use("/api/*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      const origin = c.req.header("origin") ?? c.req.header("referer") ?? null;
      if (!sameOrigin(c, origin)) return c.json({ error: "Cross-origin request refused." }, 403);
    }
    const dest = c.req.header("sec-fetch-dest");
    if (dest && LOADED_AS_CONTENT.has(dest) && !(dest === "image" && c.req.method === "GET" && PICTURE_PATH.test(c.req.path))) {
      return c.json({ error: "Not found." }, 404);
    }
    const cookie = getCookie(c, COOKIE_NAME);
    const auth = await loadSession(cookie, { ip: clientIp(c), userAgent: c.req.header("user-agent") ?? "" });
    c.set("auth", auth);
    // The browser keeps the cookie for SESSION_DAYS from when it was last sent, so it's
    // sent again each time the session is extended: a session in use doesn't lapse.
    if (auth?.extended && auth.accounts.length && cookie) setSessionCookie(c, cookie);
    c.header("Cache-Control", "no-store");
    await next();
  });

  app.get("/api/config", async (c) =>
    c.json({
      appName: config.appName,
      version: VERSION,
      customServers: config.allowCustomServers,
      configured: !!config.imap,
      contacts: setting("contacts"),
      calendar: setting("calendar"),
      calendarFeeds: setting("calendar") && setting("calendarFeeds"),
      calendarSecrets: setting("calendar") && setting("calendarSecrets"),
      // The key a browser subscribes to this server's pushes with; null while they're off.
      pushKey: setting("calendar") && setting("browserNotifications") ? vapidPublicKey() : null,
      filters: setting("filters") && !!config.managesieve,
      vacation: setting("vacation") && !!config.managesieve,
      // "Forgot password?" on the sign-in page, and whether it can email a code.
      recovery: await recoveryOffered(),
      // New passwords are checked against known breaches.
      breachCheck: setting("passwordBreachCheck"),
      // The server's own icon, if an admin gave it one: its version, for /icon?v= (branding.ts).
      icon: (await iconInfo())?.hash.slice(0, 16) ?? null,
    }),
  );

  app.get("/api/session", async (c) => {
    const auth = c.get("auth");
    if (!auth || !auth.accounts.length) return c.json({ accounts: [] });
    return c.json({
      accounts: await Promise.all(
        auth.accounts.map(async (sa) => ({
          index: sa.index,
          email: sa.account.email,
          name: (await getSettings(sa.account.id)).name,
          admin: isAdmin(sa.account),
          // Reminders can be emailed to this mailbox, from the server's own sender.
          emailReminders: emailReminders(sa.account),
        })),
      ),
    });
  });

  app.post("/api/auth/login", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const auth = c.get("auth");
    const result = await signIn(body, body.add && auth ? auth : null, {
      ip: clientIp(c),
      userAgent: c.req.header("user-agent") ?? "",
    });
    if (!result.ok) return c.json({ error: result.error }, result.status as 400);
    // The password was right, and a second step comes next (twostep.ts).
    if ("twoStep" in result) return c.json({ twoStep: result.twoStep });
    if (result.cookie) setSessionCookie(c, result.cookie);
    return c.json({ index: result.index });
  });

  // The second step: a code from the authenticator app or a backup code, or the first code
  // from a new app where two-step sign-in is required. `codes`: new backup codes, shown once.
  app.post("/api/auth/two-step", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const auth = c.get("auth");
    const result = await finishSignIn(body, body.add && auth ? auth : null, { ip: clientIp(c), userAgent: c.req.header("user-agent") ?? "" });
    if (!result.ok) return c.json({ error: result.error }, result.status as 400);
    if ("twoStep" in result) return c.json({ error: "Sign in again." }, 400);
    if (result.cookie) setSessionCookie(c, result.cookie);
    return c.json({ index: result.index, codes: result.codes });
  });

  app.post("/api/auth/logout", async (c) => {
    const auth = c.get("auth");
    if (!auth) return c.json({ ok: true });
    const body = await c.req.json().catch(() => ({}));
    const index = typeof body.index === "number" ? body.index : null;
    const sa = index !== null ? auth.accounts[index] : null;
    if (sa) {
      if (await signOutAccount(auth, sa.account.id)) deleteCookie(c, COOKIE_NAME, { path: "/" });
    } else {
      await signOutAll(auth);
      deleteCookie(c, COOKIE_NAME, { path: "/" });
    }
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- Forgot password?

  // Public, like signing in (recovery.ts). The token travels only in request bodies, never
  // in an address a log or another site could keep.
  app.post("/api/recovery/start", async (c) => {
    await startRecovery(await c.req.json().catch(() => ({})), { ip: clientIp(c) });
    return c.json({ ok: true });
  });

  app.post("/api/recovery/verify", async (c) => c.json(await verifyRecovery(await c.req.json().catch(() => ({})), { ip: clientIp(c) })));

  app.post("/api/recovery/token", async (c) => c.json(await resetTokenInfo((await c.req.json().catch(() => ({}))).token)));

  app.post("/api/recovery/reset", async (c) => c.json({ ok: true, ...(await finishReset(await c.req.json().catch(() => ({})), { ip: clientIp(c) })) }));

  // ---------------------------------------------------------------- per-account

  const acct = new Hono<Env>();
  const vacationChecked = new Set<number>();
  /** The vacation responder's addresses brought in line with the confirmed ones; never fails the request. */
  const vacationAddresses = async (account: AccountInfo, creds: Credentials, onlyIfUnconfirmed = false) => {
    try {
      if (onlyIfUnconfirmed && (await listIdentities(account, null)).every((i) => i.usable)) return;
      if (await refreshVacation(account, creds)) log.info("vacation addresses brought up to date", { account: account.id });
    } catch (err) {
      log.warn("vacation addresses not brought up to date", { account: account.id, error: (err as Error).message });
    }
  };

  acct.use("*", async (c, next) => {
    const auth = c.get("auth");
    const index = int(c.req.param("a"));
    const sa = auth?.accounts[index];
    if (!auth || !sa) return c.json({ error: "Not signed in.", reauth: true }, 401);
    const creds = credentialsFor(auth, sa);
    if (!creds) return c.json({ error: "Your session has expired. Sign in again.", reauth: true }, 401);
    c.set("sa", sa);
    c.set("creds", creds);
    c.set("rt", await runtimeFor(sa.account, creds));
    // A vacation script saved before addresses were confirmed may still answer as any of
    // them: once an account is in use, put that right (identities.ts, filters.ts).
    if (!vacationChecked.has(sa.account.id)) {
      vacationChecked.add(sa.account.id);
      void vacationAddresses(sa.account, creds, true);
    }
    await next();
  });

  acct.get("/mailboxes", async (c) => {
    const rt = c.get("rt");
    const boxes = getMailboxes(rt.account.id).filter((m) => syncable(m) || !m.selectable);
    return c.json({
      mailboxes: boxes.map((m) => mailboxJson(m, rt.account.id)),
      labels: await listLabels(rt.account.id),
      status: { error: rt.lastError, ready: boxes.some((b) => b.synced_uidnext > 0) },
    });
  });

  acct.post("/mailboxes", async (c) => {
    const rt = c.get("rt");
    const body = await c.req.json();
    const name = String(body.name ?? "").trim();
    if (!name || name.length > 200 || /[\x00-\x1f]/.test(name)) throw new ActionError("Enter a folder name.");
    const parent = body.parentId ? getMailbox(rt.account.id, Number(body.parentId)) : null;
    const delimiter = parent?.delimiter ?? getMailboxes(rt.account.id)[0]?.delimiter ?? "/";
    const full = parent ? `${parent.path}${delimiter}${name}` : name;
    const client = await rt.fg.get();
    await client.mailboxCreate(full);
    await client.mailboxSubscribe(full).catch(() => {});
    rt.schedule("list");
    return c.json({ path: full });
  });

  acct.patch("/mailboxes/:id", async (c) => {
    const rt = c.get("rt");
    const mb = getMailbox(rt.account.id, int(c.req.param("id")));
    if (!mb || mb.special_use) throw new ActionError("That folder can't be renamed.");
    const body = await c.req.json();
    const name = String(body.name ?? "").trim();
    if (!name) throw new ActionError("Enter a folder name.");
    const target = mb.parent_path ? `${mb.parent_path}${mb.delimiter ?? "/"}${name}` : name;
    // RENAME moves the folder's subfolders too, but not every server moves the
    // subscriptions (Dovecot leaves them on the old names), and only subscribed
    // folders are shown: carry them over, or the renamed folders vanish.
    const inside = `${mb.path}${mb.delimiter ?? "/"}`;
    const subscribed = getMailboxes(rt.account.id).filter((m) => m.subscribed && (m.path === mb.path || m.path.startsWith(inside)));
    const client = await rt.fg.get();
    await client.mailboxRename(mb.path, target);
    for (const m of subscribed) {
      await client.mailboxSubscribe(target + m.path.slice(mb.path.length)).catch(() => {});
      await client.mailboxUnsubscribe(m.path).catch(() => {});
    }
    // The renamed folder is a new mailbox to us; its contents resync under the new path.
    db().run("DELETE FROM mailboxes WHERE id = ?", mb.id);
    rt.schedule("list");
    return c.json({ path: target });
  });

  acct.delete("/mailboxes/:id", async (c) => {
    const rt = c.get("rt");
    const mb = getMailbox(rt.account.id, int(c.req.param("id")));
    if (!mb || mb.special_use) throw new ActionError("That folder can't be deleted.");
    const client = await rt.fg.get();
    await client.mailboxDelete(mb.path);
    db().run("DELETE FROM mailboxes WHERE id = ?", mb.id);
    rt.notify([]);
    return c.json({ ok: true });
  });

  function viewFrom(c: Context<Env>): View {
    const rt = c.get("rt");
    const view = parseView(rt.account.id, c.req.query("view") ?? "inbox");
    if (!view) throw new ActionError("Unknown view.");
    return view;
  }

  acct.get("/threads", async (c) => {
    const rt = c.get("rt");
    const settings = await getSettings(rt.account.id);
    const size = [25, 50, 100].includes(int(c.req.query("size"))) ? int(c.req.query("size")) : settings.pageSize;
    const page = Math.max(0, int(c.req.query("page"), 0));
    const me = await myAddresses(rt.account.id, rt.account.email);
    const q = (c.req.query("q") ?? "").trim();
    let view: View;
    if (q) {
      const parsed = parseQuery(q);
      const ids = await searchThreads(rt, q);
      const all = parsed.scope === "anywhere" || ["trash", "bin", "spam", "junk"].includes(parsed.scope ?? "");
      view = { kind: "threads", ids, includeHidden: all };
    } else {
      view = viewFrom(c);
    }
    const result = listThreads(rt.account.id, view, page, size, me);
    return c.json({ ...result, page, size });
  });

  acct.get("/threads/:id", (c) => {
    const rt = c.get("rt");
    const qView = c.req.query("view") ?? "inbox";
    const view = qView.startsWith("search") ? ({ kind: "threads", ids: [], includeHidden: true } as View) : viewFrom(c);
    const conv = conversation(rt.account.id, int(c.req.param("id")), view);
    if (!conv) return c.json({ error: "This conversation no longer exists." }, 404);
    return c.json({ id: int(c.req.param("id")), ...conv });
  });

  async function messageParts(c: Context<Env>) {
    const rt = c.get("rt");
    const mb = getMailbox(rt.account.id, int(c.req.param("mb")));
    const uid = int(c.req.param("uid"));
    if (!mb || !Number.isInteger(uid)) return null;
    const parsed = await getParsed(rt, mb, uid);
    if (!parsed) return null;
    return { rt, mb, uid, parsed };
  }

  acct.get("/messages/:mb/:uid", async (c) => {
    const found = await messageParts(c);
    if (!found) return c.json({ error: "This message no longer exists." }, 404);
    const { rt, mb, uid, parsed } = found;
    const settings = await getSettings(rt.account.id);
    const sender = parsed.from?.value[0]?.address?.toLowerCase();
    const trusted = !!sender && (await isTrustedSender(rt.account.id, sender));
    const allowRemote = settings.images === "always" || trusted || c.req.query("images") === "1";
    const a = c.req.param("a");
    // The message's own policy lets it load from us only this mailbox's messages (its
    // inline pictures), not everything at our address; see LOADED_AS_CONTENT.
    const host = pageHost(c);
    const rendered = render(parsed, {
      allowRemote,
      origin: host ? `${host}/api/u/${int(a)}/messages/` : "'self'",
      cidUrl: (cid) => `/api/u/${a}/messages/${mb.id}/${uid}/cid/${encodeURIComponent(cid)}`,
    });
    // An invitation (or an event to add) in it: the page asks for it on its own, in its zone.
    const part = setting("calendar") ? calendarPart(parsed) : null;
    const invitation = part ? (readItip(part)?.method ?? null) : null;
    return c.json({ ...rendered, imagesAllowed: allowRemote, trustedSender: trusted, invitation });
  });

  // A message's invitation, as the page shows it: in the reader's zone, with what's in their calendar.
  acct.get("/messages/:mb/:uid/invitation", async (c) => {
    if (!setting("calendar")) return c.json({ error: "The calendar is turned off on this server." }, 404);
    const found = await messageParts(c);
    const part = found && calendarPart(found.parsed);
    const invitation = part ? await viewInvitation(found.rt.account.id, part, c.req.query("zone") ?? "UTC") : null;
    return invitation ? c.json({ invitation }) : c.json({ error: "There's no invitation in this message." }, 404);
  });

  // { action: accepted | declined | tentative | add | update | remove | apply-reply, calendarId? }
  acct.post("/messages/:mb/:uid/invitation", async (c) => {
    if (!setting("calendar")) return c.json({ error: "The calendar is turned off on this server." }, 404);
    const found = await messageParts(c);
    const part = found && calendarPart(found.parsed);
    if (!part) return c.json({ error: "There's no invitation in this message." }, 404);
    const b = await c.req.json().catch(() => ({}));
    const calendarId = Number.isInteger(b.calendarId) ? (b.calendarId as number) : null;
    const { sent } = await actOnInvitation(found.rt, c.get("creds"), part, b.action as InvitationAction, calendarId);
    return c.json({ sent, invitation: await viewInvitation(found.rt.account.id, part, c.req.query("zone") ?? "UTC") });
  });

  acct.get("/messages/:mb/:uid/raw", async (c) => {
    const rt = c.get("rt");
    const mb = getMailbox(rt.account.id, int(c.req.param("mb")));
    const raw = mb ? await getRaw(rt, mb, int(c.req.param("uid"))) : null;
    if (!raw) return c.json({ error: "This message no longer exists." }, 404);
    const download = c.req.query("download") === "1";
    return new Response(new Uint8Array(raw), {
      headers: {
        "Content-Type": download ? "message/rfc822" : "text/plain; charset=utf-8",
        "Content-Disposition": contentDisposition(download ? "attachment" : "inline", "message.eml"),
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cache-Control": "private, max-age=3600",
      },
    });
  });

  acct.get("/messages/:mb/:uid/attachments/:index", async (c) => {
    const found = await messageParts(c);
    const att = found?.parsed.attachments[int(c.req.param("index"))];
    if (!found || !att) return c.json({ error: "Attachment not found." }, 404);
    const filename = attachmentList(found.parsed, null)[int(c.req.param("index"))].filename;
    const type = att.contentType.toLowerCase();
    const inline = c.req.query("inline") === "1" && INLINE_TYPES.has(type);
    const headers: Record<string, string> = {
      "Content-Type": inline ? (type === "text/plain" ? "text/plain; charset=utf-8" : type) : "application/octet-stream",
      "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", filename),
      "Cache-Control": "private, max-age=86400",
    };
    if (type !== "application/pdf") headers["Content-Security-Policy"] = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";
    return new Response(new Uint8Array(att.content), { headers });
  });

  acct.get("/messages/:mb/:uid/cid/:cid", async (c) => {
    const found = await messageParts(c);
    const cid = decodeURIComponent(c.req.param("cid"));
    const att = found?.parsed.attachments.find((x) => x.cid?.replace(/^<|>$/g, "") === cid);
    if (!found || !att || !att.contentType.startsWith("image/") || att.contentType.includes("svg")) {
      return c.body(null, 404);
    }
    return new Response(new Uint8Array(att.content), {
      headers: { "Content-Type": att.contentType, "Cache-Control": "private, max-age=86400", "Content-Security-Policy": "sandbox; default-src 'none'" },
    });
  });

  /** What the composer needs to reopen a draft, or to forward a message with its attachments. */
  acct.get("/messages/:mb/:uid/compose", async (c) => {
    const found = await messageParts(c);
    if (!found) return c.json({ error: "This message no longer exists." }, 404);
    const { parsed, mb, uid, rt } = found;
    const list = (v: typeof parsed.to) =>
      (Array.isArray(v) ? v : v ? [v] : []).flatMap((x) => x.value).filter((a) => a.address).map((a) => ({ name: a.name, address: a.address!.toLowerCase() }));
    let replyTo: { mailboxId: number; uid: number } | null = null;
    if (parsed.inReplyTo) {
      const row = db().get<{ mailbox_id: number; uid: number }>(
        "SELECT mailbox_id, uid FROM messages WHERE account_id = ? AND message_id = ? LIMIT 1",
        rt.account.id,
        parsed.inReplyTo.toLowerCase(),
      );
      if (row) replyTo = { mailboxId: row.mailbox_id, uid: row.uid };
    }
    const html = editorHtml(parsed);
    return c.json({
      from: parsed.from?.value[0]?.address?.toLowerCase() ?? null,
      to: list(parsed.to),
      cc: list(parsed.cc),
      bcc: list(parsed.bcc),
      subject: parsed.subject ?? "",
      html,
      replyTo,
      attachments: attachmentList(parsed, typeof parsed.html === "string" ? parsed.html : null)
        .filter((a) => !a.inline)
        .map((a) => ({ mailboxId: mb.id, uid, index: a.index, filename: a.filename, size: a.size, contentType: a.contentType })),
    });
  });

  acct.post("/actions", async (c) => {
    const rt = c.get("rt");
    const body = await c.req.json();
    const view = parseView(rt.account.id, String(body.view ?? "inbox")) ?? ({ kind: "all" } as View);
    const input: ActionInput = {
      action: body.action,
      threads: Array.isArray(body.threads) ? body.threads.filter(Number.isInteger) : undefined,
      messages: Array.isArray(body.messages)
        ? body.messages.filter((m: { mailboxId: unknown; uid: unknown }) => Number.isInteger(m?.mailboxId) && Number.isInteger(m?.uid))
        : undefined,
      view,
      target: Number.isInteger(body.target) ? body.target : undefined,
      keyword: typeof body.keyword === "string" ? body.keyword : undefined,
    };
    return c.json(await perform(rt, input));
  });

  acct.post("/undo", async (c) => {
    const body = await c.req.json();
    const ok = await undo(c.get("rt"), String(body.token ?? ""));
    return ok ? c.json({ ok }) : c.json({ error: "That can no longer be undone." }, 410);
  });

  function composeInput(body: Record<string, unknown>): ComposeInput {
    const ref = (v: unknown) => {
      const r = v as { mailboxId?: unknown; uid?: unknown } | null;
      return r && Number.isInteger(r.mailboxId) && Number.isInteger(r.uid) ? { mailboxId: r.mailboxId as number, uid: r.uid as number } : null;
    };
    return {
      from: String(body.from ?? ""),
      to: Array.isArray(body.to) ? body.to : [],
      cc: Array.isArray(body.cc) ? body.cc : [],
      bcc: Array.isArray(body.bcc) ? body.bcc : [],
      subject: String(body.subject ?? ""),
      html: String(body.html ?? ""),
      attachments: Array.isArray(body.attachments) ? body.attachments.slice(0, 100) : [],
      replyTo: ref(body.replyTo),
      forwardOf: ref(body.forwardOf),
      draft: ref(body.draft),
      quote: (() => {
        const q = body.quote as { kind?: unknown; header?: unknown } | null;
        const r = ref(q);
        if (!r || (q?.kind !== "reply" && q?.kind !== "forward")) return null;
        return { ...r, kind: q.kind, header: String(q.header ?? "") };
      })(),
    };
  }

  acct.post("/send", async (c) => {
    const body = await c.req.json();
    return c.json(await sendMessage(c.get("rt"), c.get("auth")!.sessionHash, composeInput(body), c.get("creds")));
  });

  acct.put("/drafts", async (c) => {
    const body = await c.req.json();
    return c.json(await saveDraft(c.get("rt"), c.get("auth")!.sessionHash, composeInput(body)));
  });

  acct.delete("/drafts/:mb/:uid", async (c) => {
    await discardDraft(c.get("rt"), { mailboxId: int(c.req.param("mb")), uid: int(c.req.param("uid")) });
    return c.json({ ok: true });
  });

  acct.post("/uploads", async (c) => {
    const declared = int(c.req.header("content-length"), 0);
    if (declared > config.maxUploadBytes) {
      return c.json({ error: `Attachments can be at most ${Math.round(config.maxUploadBytes / 1048576)} MB.` }, 413);
    }
    let filename = "attachment";
    try {
      filename = decodeURIComponent(c.req.header("x-filename") ?? "attachment");
    } catch {
      // a malformed name: keep the default
    }
    const result = await saveUpload(c.get("auth")!.sessionHash, c.req.raw.body, filename, c.req.header("content-type") ?? "");
    return c.json(result);
  });

  // Suggestions while writing: saved contacts, then the people this mailbox writes to.
  acct.get("/suggestions", async (c) =>
    c.json({ contacts: await suggest(c.get("rt").account.id, c.req.query("q") ?? "", setting("contacts")) }),
  );

  // ---------------------------------------------------------------- browser notifications

  // This browser, for this mailbox's reminders with Viauna closed: { subscription } as the
  // browser's PushManager gives it; DELETE with { endpoint } forgets it.
  acct.post("/push", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    await addSubscription(c.get("rt").account.id, body.subscription, c.req.header("user-agent") ?? "");
    return c.json({ ok: true });
  });

  acct.delete("/push", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    await removeSubscription(c.get("rt").account.id, body.endpoint);
    return c.json({ ok: true });
  });

  // A test notification, to this browser only.
  acct.post("/push/test", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.endpoint !== "string") throw new PushError("Say which browser.");
    const sent = await pushTo(c.get("rt").account.id, { type: "test", title: config.appName, body: "Notifications work in this browser." }, 300, body.endpoint);
    return sent ? c.json({ ok: true }) : c.json({ error: "Your browser's push service didn't take it. Turn notifications off and on again." }, 502);
  });

  // ---------------------------------------------------------------- filters and vacation

  // Kept in the mailbox's Sieve script on its mail server (filters.ts).
  acct.get("/filters", async (c) => c.json(await loadFilters(c.get("rt").account, c.get("creds"))));

  acct.put("/filters", async (c) => {
    if (!setting("filters")) throw new FilterError("Filters are turned off on this server.", 404);
    const body = await c.req.json().catch(() => ({}));
    if (!Array.isArray(body.filters)) throw new FilterError("Send the filters.");
    // "Skip the Inbox" files into Archive: make it now if the mailbox has none (Mailu
    // doesn't), so it's in the menu from the start rather than when mail first arrives.
    const archives = (f: { actions?: Record<string, unknown> }) => f?.actions?.skipInbox === true && !f.actions.moveTo && f.actions.delete !== true;
    if (!unavailable(c.get("rt").account) && body.filters.some(archives)) await ensureSpecial(c.get("rt"), "archive");
    // Forwarding to a new address needs the password again (filters.ts, newForwards).
    const confirm = async (added: string[]) => {
      if (typeof body.password !== "string" || !body.password) {
        throw new FilterError(`Forwarding to ${added.join(", ")} sends copies of your mail there, so it needs your password.`, 403, true);
      }
      await provePassword(c.get("rt").account, body.password, clientIp(c));
    };
    return c.json(
      await saveFilters(c.get("rt").account, c.get("creds"), (model, folders) => ({ ...model, filters: body.filters.map((f: unknown) => cleanFilter(f, folders)) }), confirm),
    );
  });

  acct.put("/vacation", async (c) => {
    if (!setting("vacation")) throw new FilterError("The vacation responder is turned off on this server.", 404);
    const body = await c.req.json().catch(() => ({}));
    return c.json(await saveFilters(c.get("rt").account, c.get("creds"), (model) => ({ ...model, vacation: cleanVacation(body.vacation) })));
  });

  // ---------------------------------------------------------------- the address book

  const contacts = new Hono<Env>();

  contacts.use("*", async (c, next) => {
    if (!setting("contacts")) return c.json({ error: "Contacts are turned off on this server." }, 404);
    await next();
  });

  // After a change here: send it to the CardDAV server, if contacts sync.
  const changed = (c: Context<Env>) => syncSoon(c.get("rt").account, c.get("creds"));

  contacts.get("/", async (c) => {
    const { account } = c.get("rt");
    const list = await listContacts(account.id, c.req.query("q") ?? "", Math.max(0, int(c.req.query("offset"), 0)), 200, c.req.query("label") ?? "");
    const sync = await syncStatus(account);
    // Opening the list fetches what changed on the server, if it's been a minute.
    if (sync.server && !sync.syncing && (!sync.at || Date.now() - sync.at > 60_000)) void syncContacts(account, c.get("creds"), { join: true });
    return c.json({ ...list, sync });
  });

  contacts.post("/sync", async (c) => {
    const { account } = c.get("rt");
    if (!syncsContacts(account)) return c.json({ error: "Contacts don't sync with a server here." }, 400);
    await syncContacts(account, c.get("creds"), { rediscover: true });
    return c.json({ sync: await syncStatus(account) });
  });

  contacts.post("/", async (c) => {
    const contact = await createContact(c.get("rt").account.id, await c.req.json().catch(() => null));
    changed(c);
    return c.json({ contact });
  });

  // Before /:id, so "lookup", "export", "labels" and "tidy" aren't taken for ids.
  contacts.get("/lookup", async (c) => c.json({ id: await contactWithAddress(c.get("rt").account.id, c.req.query("address") ?? "") }));

  contacts.get("/labels", async (c) => c.json({ labels: await contactLabels(c.get("rt").account.id) }));

  // ?label=Church, with { to: "Church friends" }: renames it on every contact that has it.
  contacts.patch("/labels", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const n = await renameLabel(c.get("rt").account.id, c.req.query("label") ?? "", body.to);
    if (n) changed(c);
    return c.json({ changed: n });
  });

  contacts.delete("/labels", async (c) => {
    const n = await removeLabel(c.get("rt").account.id, c.req.query("label") ?? "");
    if (n) changed(c);
    return c.json({ changed: n });
  });

  // Names with context after them ("Bryan - church"), and moving it into labels. Only when asked.
  contacts.get("/tidy", async (c) => c.json({ contacts: await contactsToTidy(c.get("rt").account.id) }));

  contacts.post("/tidy", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const n = await tidyContacts(c.get("rt").account.id, body.contacts);
    if (n) changed(c);
    return c.json({ changed: n });
  });

  contacts.get("/export", async (c) => {
    const ids = (c.req.query("ids") ?? "").split(",").filter(Boolean).map((s) => int(s)).filter(Number.isInteger);
    const body = await exportVCards(c.get("rt").account.id, ids);
    return new Response(body, {
      headers: { "Content-Type": "text/vcard; charset=utf-8", "Content-Disposition": contentDisposition("attachment", "contacts.vcf") },
    });
  });

  contacts.post("/import", async (c) => {
    if (int(c.req.header("content-length"), 0) > 20 * 1024 * 1024) return c.json({ error: "That file is too large: import at most 20 MB at a time." }, 413);
    const text = await c.req.text();
    if (text.length > 20 * 1024 * 1024) return c.json({ error: "That file is too large: import at most 20 MB at a time." }, 413);
    const result = await importVCards(c.get("rt").account.id, text);
    changed(c);
    return c.json(result);
  });

  contacts.post("/delete", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.filter(Number.isInteger).slice(0, 10_000) : [];
    const deleted = await deleteContacts(c.get("rt").account.id, ids);
    changed(c);
    return c.json({ deleted });
  });

  contacts.get("/:id", async (c) => {
    const contact = await getContact(c.get("rt").account.id, int(c.req.param("id")));
    return contact ? c.json({ contact }) : c.json({ error: "This contact no longer exists." }, 404);
  });

  contacts.put("/:id", async (c) => {
    const contact = await updateContact(c.get("rt").account.id, int(c.req.param("id")), await c.req.json().catch(() => null));
    changed(c);
    return c.json({ contact });
  });

  contacts.delete("/:id", async (c) => {
    const n = await deleteContacts(c.get("rt").account.id, [int(c.req.param("id"))]);
    if (n) changed(c);
    return n ? c.json({ ok: true }) : c.json({ error: "This contact no longer exists." }, 404);
  });

  acct.route("/contacts", contacts);

  // ---------------------------------------------------------------- calendars

  // Times go both ways in the reader's time zone (?zone=Europe/London), which the page
  // sends with every request: the mailbox's setting, or the browser's.
  const calendar = new Hono<Env>();

  calendar.use("*", async (c, next) => {
    if (!setting("calendar")) return c.json({ error: "The calendar is turned off on this server." }, 404);
    await next();
  });

  const zoneOf = (c: Context<Env>) => c.req.query("zone") ?? "";
  const body = async (c: Context<Env>) => {
    const b = await c.req.json().catch(() => null);
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new CalendarError("Send the event.");
    return b as Record<string, unknown>;
  };

  calendar.get("/calendars", async (c) => {
    const { account } = c.get("rt");
    const owner = (await getSettings(account.id)).name || account.email;
    return c.json({ calendars: await listCalendars(account.id, owner) });
  });

  calendar.post("/calendars", async (c) => c.json({ calendar: await createCalendar(c.get("rt").account.id, await body(c)) }));

  // A calendar from the web: { url, name? }, fetched at once.
  calendar.post("/feeds", async (c) => {
    if (!setting("calendarFeeds")) return c.json({ error: "Calendars from the web are turned off on this server." }, 404);
    return c.json({ calendar: await subscribe(c.get("rt").account.id, await body(c)) });
  });

  calendar.post("/calendars/:id/refresh", async (c) => c.json({ calendar: await refreshFeed(c.get("rt").account.id, int(c.req.param("id"))) }));

  // A secret address: { mode: "all" | "busy" }. POST makes one (or a new one in place of the
  // old) and answers with its token, this once; PATCH changes what it shows; DELETE ends it.
  calendar.post("/calendars/:id/secret", async (c) => c.json(await makeSecret(c.get("rt").account.id, int(c.req.param("id")), (await body(c)).mode)));
  calendar.patch("/calendars/:id/secret", async (c) =>
    c.json({ calendar: await setSecretMode(c.get("rt").account.id, int(c.req.param("id")), (await body(c)).mode) }),
  );
  calendar.delete("/calendars/:id/secret", async (c) => c.json({ calendar: await dropSecret(c.get("rt").account.id, int(c.req.param("id"))) }));

  calendar.patch("/calendars/:id", async (c) =>
    c.json({ calendar: await updateCalendar(c.get("rt").account.id, int(c.req.param("id")), await body(c)) }),
  );

  calendar.get("/calendars/:id/export", async (c) => {
    const { name, text } = await exportCalendar(c.get("rt").account.id, int(c.req.param("id")), zoneOf(c));
    return new Response(text, {
      headers: { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": contentDisposition("attachment", `${name}.ics`) },
    });
  });

  // ?calendar=12, or ?calendar=new for a new one named as the file names its calendar.
  calendar.post("/import", async (c) => {
    if (int(c.req.header("content-length"), 0) > 20 * 1024 * 1024) return c.json({ error: "That file is too large: import at most 20 MB at a time." }, 413);
    const to = c.req.query("calendar") === "new" ? "new" : int(c.req.query("calendar"));
    return c.json(await importEvents(c.get("rt").account.id, to, await c.req.text()));
  });

  calendar.delete("/calendars/:id", async (c) => {
    await deleteCalendar(c.get("rt").account.id, int(c.req.param("id")));
    return c.json({ ok: true });
  });

  calendar.get("/events", async (c) => {
    const { account } = c.get("rt");
    const events = await eventsBetween(account.id, c.req.query("from") ?? "", c.req.query("to") ?? "", zoneOf(c));
    // The zone the calendar is shown in, for reminders of all-day events when the mailbox has none set.
    void noteSeenZone(account.id, zoneOf(c)).catch(() => {});
    return c.json({ events });
  });

  // Before /events/:id, so "search" isn't taken for an id.
  calendar.get("/events/search", async (c) => c.json({ events: await searchEvents(c.get("rt").account.id, c.req.query("q") ?? "", zoneOf(c)) }));

  // ?occurrence=20261021T090000 for one occurrence of an event that repeats.
  calendar.get("/events/:id", async (c) =>
    c.json({ event: await getEvent(c.get("rt").account.id, int(c.req.param("id")), zoneOf(c), c.req.query("occurrence")) }),
  );

  // An invitation kept here, answered from its card: { response: accepted | declined | tentative }.
  calendar.post("/events/:id/respond", async (c) => {
    const b = await body(c);
    return c.json(await answerEvent(c.get("rt"), c.get("creds"), int(c.req.param("id")), b.response));
  });

  // The event's text now, or null once it's gone: for telling its guests what changed.
  const icsOf = (accountId: number, id: number) => eventObject(accountId, id).then((e) => e.row.ics, () => null);

  // With { notify: true }, an event the mailbox organises is emailed to its guests.
  calendar.post("/events", async (c) => {
    const b = await body(c);
    const { account } = c.get("rt");
    const event = await createEvent(account.id, int(String(b.calendarId)), b, zoneOf(c));
    const emailed = b.notify === true ? await notifyGuests(c.get("rt"), c.get("creds"), null, await icsOf(account.id, event.id)) : 0;
    return c.json({ event, emailed });
  });

  calendar.patch("/events/:id", async (c) => {
    const b = await body(c);
    const { account } = c.get("rt");
    const id = int(c.req.param("id"));
    const before = b.notify === true ? await icsOf(account.id, id) : null;
    const result = await updateEvent(account.id, id, b, zoneOf(c));
    let emailed = 0;
    if (b.notify === true) {
      emailed += await notifyGuests(c.get("rt"), c.get("creds"), before, await icsOf(account.id, id));
      // This and following: the new series is new to everyone.
      if (result.event.id !== id) emailed += await notifyGuests(c.get("rt"), c.get("creds"), null, await icsOf(account.id, result.event.id));
    }
    return c.json({ ...result, emailed });
  });

  // ?occurrence=…&scope=this|following|all for an event that repeats; &notify=1 to email its guests.
  calendar.delete("/events/:id", async (c) => {
    const { account } = c.get("rt");
    const id = int(c.req.param("id"));
    const notify = c.req.query("notify") === "1";
    const before = notify ? await icsOf(account.id, id) : null;
    const undo = await deleteEvent(account.id, id, c.req.query("occurrence"), c.req.query("scope"));
    const emailed = notify ? await notifyGuests(c.get("rt"), c.get("creds"), before, await icsOf(account.id, id)) : 0;
    return c.json({ undo, emailed });
  });

  calendar.post("/undo", async (c) => {
    const b = await c.req.json().catch(() => ({}));
    const ok = await undoChange(c.get("rt").account.id, String(b.token ?? ""));
    return ok ? c.json({ ok }) : c.json({ error: "That can no longer be undone." }, 410);
  });

  acct.route("/calendar", calendar);

  // The apps menu's links (LINKS): everyone's, and the admins' in an admin's mailbox.
  acct.get("/links", (c) => {
    const admin = isAdmin(c.get("rt").account);
    return c.json({ links: setting("links").filter((l) => l.for === "everyone" || admin) });
  });

  acct.get("/settings", async (c) => {
    const rt = c.get("rt");
    return c.json({ settings: await getSettings(rt.account.id), email: rt.account.email, password: await passwordChangeFor(rt.account) });
  });

  acct.post("/password", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await changePassword(c.get("auth")!, c.get("sa"), body, { ip: clientIp(c) });
    if (!result.ok) return c.json({ error: result.error }, result.status as 400);
    return c.json({ ok: true, signedOut: result.signedOut });
  });

  // The browsers signed in to this mailbox (browsers.ts). Signing them out needs no
  // password: it only takes a way in away.
  acct.get("/browsers", async (c) => c.json({ browsers: await signedInBrowsers(c.get("auth")!, c.get("sa").account.id) }));

  acct.post("/browsers/sign-out-others", async (c) => {
    const signedOut = await signOutOtherBrowsers(c.get("auth")!, c.get("sa").account.id);
    return c.json({ signedOut, browsers: await signedInBrowsers(c.get("auth")!, c.get("sa").account.id) });
  });

  acct.post("/browsers/:id/sign-out", async (c) => {
    if (!(await signOutBrowser(c.get("auth")!, c.get("sa").account.id, c.req.param("id")))) {
      return c.json({ error: "That browser isn't signed in to this mailbox any more." }, 404);
    }
    return c.json({ browsers: await signedInBrowsers(c.get("auth")!, c.get("sa").account.id) });
  });

  // Recovery, set up while signed in (recovery.ts): changes need the password again.
  acct.get("/recovery", async (c) => c.json(await recoveryStatus(c.get("rt").account)));

  acct.put("/recovery/address", async (c) =>
    c.json(await setRecoveryAddress(c.get("rt").account, await c.req.json().catch(() => ({})), { ip: clientIp(c) })),
  );

  acct.post("/recovery/address/code", async (c) => c.json(await resendConfirmation(c.get("rt").account)));

  acct.post("/recovery/address/confirm", async (c) => c.json(await confirmRecoveryAddress(c.get("rt").account, await c.req.json().catch(() => ({})))));

  acct.post("/recovery/address/remove", async (c) =>
    c.json(await removeRecoveryAddress(c.get("rt").account, await c.req.json().catch(() => ({})), { ip: clientIp(c) })),
  );

  acct.post("/recovery/backup-codes", async (c) =>
    c.json(await newBackupCodes(c.get("rt").account, await c.req.json().catch(() => ({})), { ip: clientIp(c) })),
  );

  // Two-step sign-in (twostep.ts): set up with the password, then the app's first code.
  acct.get("/two-step", async (c) => c.json(await twoStepStatus(c.get("rt").account)));
  acct.post("/two-step/begin", async (c) => c.json(await beginSetup(c.get("rt").account, await c.req.json().catch(() => ({})), { ip: clientIp(c) })));
  acct.post("/two-step/finish", async (c) => c.json(await finishSetup(c.get("rt").account, await c.req.json().catch(() => ({})))));
  acct.post("/two-step/off", async (c) => c.json(await turnOff(c.get("rt").account, await c.req.json().catch(() => ({})), { ip: clientIp(c) })));

  acct.put("/settings", async (c) => {
    const result = await updateSettings(c.get("rt").account.id, await c.req.json());
    if ("error" in result) return c.json(result, 400);
    return c.json({ settings: result });
  });

  // The addresses this mailbox sends as (identities.ts). Other tabs hear of a change as
  // they do of the mailbox's settings.
  const identityId = (c: Context<Env>) => (c.req.param("id") === "own" ? "own" : int(c.req.param("id")));
  const identities = async (c: Context<Env>) => ({
    identities: await listIdentities(c.get("rt").account, c.get("creds")),
    sendAs: setting("sendAs"),
    servers: setting("sendAsServers"),
  });
  const identitiesChanged = (c: Context<Env>) => accountSettingsEvents.emit("changed", c.get("rt").account.id);

  acct.get("/identities", async (c) => c.json(await identities(c)));

  acct.post("/identities", async (c) => {
    const account = c.get("rt").account;
    // Each one opens a connection to a mail server.
    if (!take(`identity:${account.id}`, 10)) throw new IdentityError("Too many addresses tried. Wait a few minutes and try again.", 429);
    const { identity, server, warning } = await addIdentity(account, c.get("creds"), await c.req.json().catch(() => ({})));
    if (server && identity.id !== null) c.set("creds", await keepServerPassword(c.get("auth")!, c.get("sa"), identity.id, server));
    identitiesChanged(c);
    return c.json({ identity, warning, ...(await identities(c)) });
  });

  acct.post("/identities/:id/code", async (c) => {
    await sendCode(c.get("rt").account, c.get("creds"), identityId(c));
    identitiesChanged(c);
    return c.json(await identities(c));
  });

  acct.post("/identities/:id/confirm", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    await confirmCode(c.get("rt").account, identityId(c), body.code);
    identitiesChanged(c);
    void vacationAddresses(c.get("rt").account, c.get("creds"));
    return c.json(await identities(c));
  });

  acct.post("/identities/:id/check", async (c) => {
    const account = c.get("rt").account;
    if (!take(`identity:${account.id}`, 10)) throw new IdentityError("Too many checks. Wait a few minutes and try again.", 429);
    const confirmed = await checkAgain(account, c.get("creds"), identityId(c));
    if (confirmed) {
      identitiesChanged(c);
      void vacationAddresses(account, c.get("creds"));
    }
    return c.json({ confirmed, ...(await identities(c)) });
  });

  acct.put("/identities/:id/password", async (c) => {
    const account = c.get("rt").account;
    if (!take(`identity:${account.id}`, 10)) throw new IdentityError("Too many tries. Wait a few minutes and try again.", 429);
    const id = int(c.req.param("id"));
    const signIn = await checkServerPassword(account, id, (await c.req.json().catch(() => ({}))).password);
    c.set("creds", await keepServerPassword(c.get("auth")!, c.get("sa"), id, signIn));
    return c.json(await identities(c));
  });

  acct.patch("/identities/:id", async (c) => {
    await renameIdentity(c.get("rt").account, int(c.req.param("id")), (await c.req.json().catch(() => ({}))).name);
    identitiesChanged(c);
    return c.json(await identities(c));
  });

  acct.delete("/identities/:id", async (c) => {
    const id = int(c.req.param("id"));
    await removeIdentity(c.get("rt").account, id);
    c.set("creds", await keepServerPassword(c.get("auth")!, c.get("sa"), id, null));
    identitiesChanged(c);
    void vacationAddresses(c.get("rt").account, c.get("creds"));
    return c.json(await identities(c));
  });

  acct.post("/trusted-senders", async (c) => {
    const body = await c.req.json();
    const address = String(body.address ?? "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(address)) throw new ActionError("Invalid address.");
    await trustSender(c.get("rt").account.id, address);
    return c.json({ ok: true });
  });

  acct.get("/labels", async (c) => c.json({ labels: await listLabels(c.get("rt").account.id) }));

  acct.post("/labels", async (c) => {
    const body = await c.req.json();
    const label = await createLabel(c.get("rt").account.id, body.name, body.color);
    c.get("rt").notify([]);
    return c.json({ label });
  });

  acct.patch("/labels/:keyword", async (c) => {
    const label = await updateLabel(c.get("rt"), decodeURIComponent(c.req.param("keyword")), await c.req.json());
    c.get("rt").notify([]);
    return c.json({ label });
  });

  acct.delete("/labels/:keyword", async (c) => {
    await deleteLabel(c.get("rt"), decodeURIComponent(c.req.param("keyword")));
    c.get("rt").notify([]);
    return c.json({ ok: true });
  });

  app.route("/api/u/:a", acct);

  // ---------------------------------------------------------------- admin

  // As the session's account at /api/admin/:a, which isAdmin() must accept: another
  // account signed in beside it, admin or not, changes nothing. Its password is
  // re-proven every ten minutes, so admin rights end soon after the password changes or
  // the mailbox goes away. Not under /api/u/:a, whose runtime logs in to the mail
  // server: an unreachable one doesn't lock admins out.
  const admin = new Hono<Env>();

  admin.use("*", async (c, next) => {
    const auth = c.get("auth");
    const sa = auth?.accounts[int(c.req.param("a"))];
    if (!auth || !sa) return c.json({ error: "Not signed in.", reauth: true }, 401);
    if (!isAdmin(sa.account)) return c.json({ error: "Only admins can open this page." }, 403);
    // TWO_STEP=admins (or everyone): an admin without it set up turns it on in Settings first.
    if (twoStepRequired(sa.account) && !(await twoStepStatus(sa.account)).on) {
      return c.json({ error: "This server requires two-step sign-in for admins. Turn it on in Settings > Accounts, then come back.", needsTwoStep: true }, 403);
    }
    const creds = credentialsFor(auth, sa);
    if (!creds) return c.json({ error: "Your session has expired. Sign in again.", reauth: true }, 401);
    if ((await stillProven(sa.account, creds)) === false) {
      return c.json({ error: "The mail server rejected your saved password. Sign in again.", reauth: true }, 401);
    }
    c.set("sa", sa);
    return next();
  });

  admin.get("/", async (c) =>
    c.json({
      you: c.get("sa").account.login,
      settings: await describeSettings(),
      icon: await iconInfo(),
      changes: await recentChanges(),
      server: serverFacts(),
      // Reset links can be made: the backend can set a password without the current one.
      resets: await canReset(),
      // Mailboxes can be closed and reopened: the backend says whether one is open, and does both.
      closes: await canClose(),
    }),
  );

  admin.post("/reset-link", async (c) => {
    const link = await createResetLink(c.get("sa").account, await c.req.json().catch(() => ({})));
    return c.json({ ...link, changes: await recentChanges() });
  });

  // Two-step sign-in, for someone who lost their phone and their backup codes.
  admin.get("/two-step", async (c) => {
    const target = await adminTarget(c.req.query("address"));
    return c.json({ email: target.email, ...(await twoStepOf(target.login)) });
  });
  admin.post("/two-step/off", async (c) => {
    const target = await adminTarget((await c.req.json().catch(() => ({}))).address);
    if (!(await adminTurnOff(target.login, c.get("sa").account.login))) throw new TwoStepError(`${target.address} doesn't have two-step sign-in on.`, 404);
    return c.json({ email: target.email, on: false, since: null, changes: await recentChanges() });
  });

  admin.get("/mailbox", async (c) => c.json(await lookUpMailbox(c.get("sa").account, { address: c.req.query("address") })));
  admin.post("/mailbox/close", async (c) => c.json(await setOpen(c.get("sa").account, await c.req.json().catch(() => ({})), false)));
  admin.post("/mailbox/reopen", async (c) => c.json(await setOpen(c.get("sa").account, await c.req.json().catch(() => ({})), true)));

  admin.put("/settings", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ActionError("Send the settings to change.");
    if ("admins" in body) {
      // Removing the last admin from here would lock everyone out of this page.
      const parsed = body.admins === null ? { value: [] } : parseSetting(settingDef("admins")!, body.admins);
      if (!("error" in parsed) && !(parsed.value as string[]).length) {
        throw new ActionError("Keep at least one admin. The command line can remove the last one.");
      }
    }
    const result = await changeSettings(body, c.get("sa").account.login);
    if ("error" in result) return c.json(result, 400);
    return c.json({ changed: result.changed, settings: await describeSettings(), changes: await recentChanges() });
  });

  // The server's own icon, in place of Viauna's (branding.ts): a square PNG.
  admin.put("/icon", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > ICON_BYTES) throw new IconError("The icon can be at most 1 MB.", 413);
    const icon = await setIcon(new Uint8Array(await c.req.arrayBuffer()), c.get("sa").account.login);
    return c.json({ icon, changes: await recentChanges() });
  });
  admin.delete("/icon", async (c) => {
    await resetIcon(c.get("sa").account.login);
    return c.json({ icon: null, changes: await recentChanges() });
  });

  app.route("/api/admin/:a", admin);

  // ---------------------------------------------------------------- live updates

  app.get("/api/events", async (c) => {
    const auth = c.get("auth");
    if (!auth?.accounts.length) return c.json({ error: "Not signed in." }, 401);
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      type Sub = { rt: AccountRuntime; listener: (e: ChangeEvent) => void; onAuth: () => void };
      const subs = new Map<number, Sub>();
      const unsubscribe = (accountId: number) => {
        const s = subs.get(accountId);
        if (!s) return;
        subs.delete(accountId);
        s.rt.off("change", s.listener);
        s.rt.off("auth-failed", s.onAuth);
        s.rt.subscribers = Math.max(0, s.rt.subscribers - 1);
        s.rt.touch();
      };
      // Contacts synced from the CardDAV server: the page refetches its list.
      const indexOf = new Map(auth.accounts.map((sa) => [sa.account.id, sa.index]));
      const onContacts = (accountId: number) => {
        const index = indexOf.get(accountId);
        if (index !== undefined && !stream.aborted) void stream.writeSSE({ event: "contacts", data: JSON.stringify({ index }) });
      };
      contactEvents.on("changed", onContacts);
      // Calendars or events changed in another tab or browser: the page refetches them.
      const onCalendar = (accountId: number, events: boolean) => {
        const index = indexOf.get(accountId);
        if (index !== undefined && !stream.aborted) void stream.writeSSE({ event: "calendar", data: JSON.stringify({ index, events }) });
      };
      calendarEvents.on("changed", onCalendar);
      // A reminder due: the page shows it.
      const onReminder = (notice: Notice) => {
        const index = indexOf.get(notice.accountId);
        if (index !== undefined && !stream.aborted) void stream.writeSSE({ event: "reminder", data: JSON.stringify({ index, ...notice }) });
      };
      reminderEvents.on("reminder", onReminder);
      // A setting changed (the admin page, the command line, another instance), or this
      // session's mailbox settings in another tab: the page refreshes what depends on it.
      const onSettings = () => {
        if (!stream.aborted) void stream.writeSSE({ event: "settings", data: "{}" });
      };
      const onAccountSettings = (accountId: number) => {
        const index = indexOf.get(accountId);
        if (index !== undefined && !stream.aborted) void stream.writeSSE({ event: "account-settings", data: JSON.stringify({ index }) });
      };
      settingsEvents.on("changed", onSettings);
      accountSettingsEvents.on("changed", onAccountSettings);
      const closeAll = () => {
        contactEvents.off("changed", onContacts);
        calendarEvents.off("changed", onCalendar);
        reminderEvents.off("reminder", onReminder);
        settingsEvents.off("changed", onSettings);
        accountSettingsEvents.off("changed", onAccountSettings);
        [...subs.keys()].forEach(unsubscribe);
      };
      // Registered before any await, so a client that drops early never leaks a subscriber.
      stream.onAbort(closeAll);
      // Signing out (in any tab) or the session expiring ends the feed for that account
      // at once, so subjects of new mail stop flowing to a signed-out page.
      const stillSignedIn = (accountId: number) => isSignedIn(auth.sessionHash, accountId).catch(() => false);

      for (const sa of auth.accounts) {
        if (stream.aborted) break;
        const creds = credentialsFor(auth, sa);
        if (!creds) {
          await stream.writeSSE({ event: "reauth", data: JSON.stringify({ index: sa.index }) });
          continue;
        }
        try {
          const rt = await runtimeFor(sa.account, creds);
          if (stream.aborted) break;
          const id = sa.account.id;
          const listener = (e: ChangeEvent) => {
            void stillSignedIn(id).then((ok) => {
              if (!ok) return unsubscribe(id);
              if (!stream.aborted) void stream.writeSSE({ event: "change", data: JSON.stringify({ index: sa.index, mailboxIds: e.mailboxIds, arrived: e.arrived }) });
            });
          };
          const onAuth = () => void stream.writeSSE({ event: "reauth", data: JSON.stringify({ index: sa.index }) });
          rt.on("change", listener);
          rt.on("auth-failed", onAuth);
          rt.subscribers++;
          subs.set(id, { rt, listener, onAuth });
        } catch (err) {
          if (err instanceof MailboxAuthError) await stream.writeSSE({ event: "reauth", data: JSON.stringify({ index: sa.index }) });
        }
      }
      if (stream.aborted) return closeAll();
      await stream.writeSSE({ event: "ready", data: "{}" });
      while (!stream.aborted) {
        await stream.sleep(25_000);
        for (const id of [...subs.keys()]) if (!(await stillSignedIn(id))) unsubscribe(id);
        if (!subs.size) break;
        if (!stream.aborted) await stream.writeSSE({ event: "ping", data: String(Date.now()) });
      }
      closeAll();
    });
  });

  app.all("/api/*", (c) => c.json({ error: "Not found." }, 404));

  // ---------------------------------------------------------------- secret addresses

  // A calendar's secret address, /ical/<token>.ics, for another app to fetch without signing
  // in: the token is the only key. Answers 404 for any address that names nothing.
  app.get("/ical/:file", async (c) => {
    const m = /^(.+)\.ics$/.exec(c.req.param("file"));
    const found = m ? await secretCalendar(m[1]) : null;
    if (!found) return c.text("Not found.", 404);
    const etag = `"${sha256(found.text).slice(0, 32)}"`;
    const headers = {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": contentDisposition("inline", `${found.name}.ics`),
      "Cache-Control": "private, max-age=300",
      ETag: etag,
      "X-Robots-Tag": "noindex",
    };
    if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(found.text, { headers });
  });

  // ---------------------------------------------------------------- the web app

  const webRoot = path.resolve(process.env.WEB_ROOT ?? path.join(import.meta.dirname, "..", "web"));
  const indexFile = path.join(webRoot, "index.html");
  app.use(
    "/assets/*",
    serveStatic({
      root: path.relative(process.cwd(), webRoot),
      onFound: (_p, c) => {
        c.header("Cache-Control", "public, max-age=31536000, immutable");
      },
    }),
  );
  // The server's own icon, if an admin gave it one (branding.ts), wherever Viauna's is asked
  // for, and the manifest named with APP_NAME. Checked again on every load (ETag), so a new
  // icon shows at the next one.
  const ownIcon = async (c: Context<Env>) => {
    const icon = await iconFile();
    if (!icon) return null;
    const etag = `"${icon.hash.slice(0, 32)}"`;
    // A picture, never a page: nothing in it runs even if it's opened by itself.
    const headers = { "Content-Type": "image/png", "Cache-Control": "no-cache", ETag: etag, "Content-Security-Policy": "sandbox; default-src 'none'" };
    if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(new Uint8Array(icon.data), { headers });
  };
  // In the page and the browser's tab.
  app.get("/icon", async (c) => {
    const own = await ownIcon(c);
    if (own) return own;
    const file = path.join(webRoot, "favicon.svg");
    if (!fs.existsSync(file)) return c.redirect("/favicon.svg"); // `npm run dev`, where Vite has it
    return c.body(fs.readFileSync(file), 200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-cache" });
  });
  // On a phone's home screen and in notifications; /icon.png is only the server's own.
  for (const name of ["/icon.png", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"]) {
    app.get(name, async (c, next) => {
      const own = await ownIcon(c);
      if (own) return own;
      if (name === "/icon.png") return c.notFound();
      await next();
    });
  }
  app.get("/manifest.webmanifest", async (c, next) => {
    const file = path.join(webRoot, "manifest.webmanifest");
    if (!fs.existsSync(file)) return next();
    return c.body(manifest(fs.readFileSync(file, "utf8"), await iconInfo()), 200, { "Content-Type": "application/manifest+json", "Cache-Control": "no-cache" });
  });
  app.use(
    "*",
    serveStatic({
      root: path.relative(process.cwd(), webRoot),
      index: "__none__",
      // The service worker and the manifest are checked for changes every time.
      onFound: (p, c) => {
        if (/(^|\/)(sw\.js|manifest\.webmanifest)$/.test(p)) c.header("Cache-Control", "no-cache");
      },
    }),
  );
  app.get("*", (c) => {
    if (!fs.existsSync(indexFile)) return c.text("Web app not built. Run `npm run build`, or use `npm run dev`.", 503);
    c.header("Cache-Control", "no-cache");
    return c.html(fs.readFileSync(indexFile, "utf8"));
  });

  return app;
}

