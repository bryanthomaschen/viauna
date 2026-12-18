// The browsers signed in to a mailbox (Settings > Accounts): each session holding it, with
// the browser and address it signed in from and was last used from, and signing one, or
// every other, out of the mailbox. That needs no password, since it only takes a way in
// away. A session's key in the state store never leaves the server: the page gets a
// handle made from it. Details: docs/how-it-works/sessions.md.
import { type AuthContext, dropFromSessions } from "./auth.ts";
import { sha256 } from "./crypto.ts";
import { log } from "./log.ts";
import { state, toNumber } from "./state/db.ts";

export interface SignedInBrowser {
  id: string;
  /** The browser asking. */
  current: boolean;
  /** "Chrome on Mac", from the browser it was last used with. */
  device: string;
  signedIn: { at: number; ip: string | null; device: string };
  /** `at` moves on at most hourly (auth.ts), except for the browser asking. */
  lastUsed: { at: number; ip: string | null };
}

const handle = (sessionHash: string) => sha256(`viauna:browser:${sessionHash}`).slice(0, 32);

/** "Chrome on Mac", "Safari on iPhone": what a person would call the browser. */
export function describeBrowser(userAgent: string | null): string {
  const ua = userAgent ?? "";
  // Order matters: Edge, Opera and Samsung Internet also say Chrome, and Chrome says Safari.
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? "Edge"
    : /OPR\/|Opera/.test(ua) ? "Opera"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet"
    : /Firefox\/|FxiOS\//.test(ua) ? "Firefox"
    : /Chrome\/|CriOS\/|Chromium\//.test(ua) ? "Chrome"
    : /Version\/[\d.]+.*Safari\//.test(ua) ? "Safari"
    : null;
  const system = /iPad/.test(ua) ? "iPad"
    : /iPhone|iPod/.test(ua) ? "iPhone"
    : /Android/.test(ua) ? "Android"
    : /CrOS/.test(ua) ? "ChromeOS"
    : /Macintosh|Mac OS X/.test(ua) ? "Mac"
    : /Windows/.test(ua) ? "Windows"
    : /Linux/.test(ua) ? "Linux"
    : null;
  if (browser && system) return `${browser} on ${system}`;
  if (browser) return browser;
  return system ? `A browser on ${system}` : "An unknown browser or app";
}

async function sessionsOf(accountId: number) {
  return state()
    .selectFrom("session_accounts as sa")
    .innerJoin("sessions as s", "s.id", "sa.session_id")
    .select(["s.id", "s.created_at", "s.seen_at", "s.ip", "s.user_agent", "s.last_ip", "s.last_user_agent"])
    .where("sa.account_id", "=", accountId)
    .where("s.expires_at", ">", Date.now())
    .execute();
}

/** The browsers signed in to the mailbox: the one asking first, then the most recently used. */
export async function signedInBrowsers(ctx: AuthContext, accountId: number): Promise<SignedInBrowser[]> {
  return (await sessionsOf(accountId))
    .map((r) => {
      const current = r.id === ctx.sessionHash;
      return {
        id: handle(r.id),
        current,
        device: describeBrowser(r.last_user_agent ?? r.user_agent),
        signedIn: { at: toNumber(r.created_at), ip: r.ip, device: describeBrowser(r.user_agent) },
        lastUsed: { at: current ? Date.now() : toNumber(r.seen_at), ip: r.last_ip ?? r.ip },
      };
    })
    .sort((a, b) => Number(b.current) - Number(a.current) || b.lastUsed.at - a.lastUsed.at);
}

/** Signs the mailbox out of another browser. False if no other browser has that handle. */
export async function signOutBrowser(ctx: AuthContext, accountId: number, id: string): Promise<boolean> {
  const target = (await sessionsOf(accountId)).find((r) => r.id !== ctx.sessionHash && handle(r.id) === id);
  if (!target) return false;
  await state().transaction().execute((trx) => dropFromSessions(trx, accountId, [target.id]));
  log.info("browser signed out", { account: accountId, browsers: 1 });
  return true;
}

/** Signs the mailbox out of every browser but the one asking. Returns how many. */
export async function signOutOtherBrowsers(ctx: AuthContext, accountId: number): Promise<number> {
  const others = (await sessionsOf(accountId)).map((r) => r.id).filter((id) => id !== ctx.sessionHash);
  const signedOut = await state().transaction().execute((trx) => dropFromSessions(trx, accountId, others));
  if (signedOut) log.info("browser signed out", { account: accountId, browsers: signedOut });
  return signedOut;
}
