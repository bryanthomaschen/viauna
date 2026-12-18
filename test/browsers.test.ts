// The browsers signed in to a mailbox (server/browsers.ts), and where a session is used
// from (server/auth.ts, loadSession).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AuthContext, loadSession } from "../server/auth.ts";
import { describeBrowser, signOutBrowser, signOutOtherBrowsers, signedInBrowsers } from "../server/browsers.ts";
import { config, endpointKey } from "../server/config.ts";
import { newSessionCookie, sha256 } from "../server/crypto.ts";
import { Database, setDatabase } from "../server/db.ts";
import { openState, setState, state } from "../server/state/db.ts";

const MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const WINDOWS_FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";
const IPHONE_SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

async function addAccount(login: string): Promise<number> {
  const imap = endpointKey(config.imap!);
  await state().insertInto("accounts").values({ login, email: login, imap, imap_hash: sha256(imap), smtp: "{}", settings: "{}", created_at: 1 }).execute();
  return (await state().selectFrom("accounts").select("id").where("login", "=", login).executeTakeFirstOrThrow()).id;
}

/** A browser's session holding these accounts; returns its cookie and its key in the store. */
async function browser(ua: string, ip: string, ...accounts: number[]) {
  const { sid, value } = newSessionCookie();
  const id = sha256(sid);
  const now = Date.now();
  await state().insertInto("sessions").values({ id, created_at: now - 86_400_000, seen_at: now - 7_200_000, expires_at: now + 86_400_000, user_agent: ua, ip }).execute();
  for (const [position, account] of accounts.entries()) {
    await state().insertInto("session_accounts").values({ session_id: id, account_id: account, position, credential: Buffer.from("x") }).execute();
  }
  return { cookie: value, id };
}
const ctxOf = (id: string): AuthContext => ({ sessionHash: id, cookieKey: "", accounts: [] });
const sessionIds = async () => (await state().selectFrom("sessions").select("id").execute()).map((r) => r.id).sort();

let ann: number;
let bob: number;
beforeEach(async () => {
  setState(await openState(undefined, ":memory:"));
  setDatabase(new Database(":memory:"));
  ann = await addAccount("ann@example.test");
  bob = await addAccount("bob@example.test");
});
afterEach(() => setState(null));

describe("a browser's name", () => {
  it("is the browser and the system, as a person would say them", () => {
    expect(describeBrowser(MAC_CHROME)).toBe("Chrome on Mac");
    expect(describeBrowser(WINDOWS_FIREFOX)).toBe("Firefox on Windows");
    expect(describeBrowser(IPHONE_SAFARI)).toBe("Safari on iPhone");
    expect(describeBrowser(`${MAC_CHROME} Edg/131.0.0.0`)).toBe("Edge on Mac");
    expect(describeBrowser("Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36")).toBe("Samsung Internet on Android");
    expect(describeBrowser("curl/8.5.0")).toBe("An unknown browser or app");
    expect(describeBrowser(null)).toBe("An unknown browser or app");
  });
});

describe("where a session is used from", () => {
  it("is recorded when the address or browser changes, and the list shows it beside where it signed in", async () => {
    const mine = await browser(MAC_CHROME, "198.51.100.7", ann);
    // The same cookie, from somewhere else: as a stolen one would be.
    expect(await loadSession(mine.cookie, { ip: "203.0.113.50", userAgent: WINDOWS_FIREFOX })).not.toBeNull();
    const [b] = await signedInBrowsers(ctxOf("someone else"), ann);
    expect(b).toMatchObject({
      current: false,
      device: "Firefox on Windows",
      signedIn: { ip: "198.51.100.7", device: "Chrome on Mac" },
      lastUsed: { ip: "203.0.113.50" },
    });
  });

  it("writes nothing while it's used from the same place within the hour", async () => {
    const mine = await browser(MAC_CHROME, "198.51.100.7", ann);
    await state().updateTable("sessions").set({ seen_at: Date.now() }).where("id", "=", mine.id).execute();
    await loadSession(mine.cookie, { ip: "198.51.100.7", userAgent: MAC_CHROME });
    const row = await state().selectFrom("sessions").select(["last_ip", "last_user_agent"]).where("id", "=", mine.id).executeTakeFirstOrThrow();
    expect(row).toEqual({ last_ip: null, last_user_agent: null });
  });
});

describe("the list of browsers", () => {
  it("shows the mailbox's own, the one asking first, and never a session's key", async () => {
    const here = await browser(MAC_CHROME, "198.51.100.7", ann, bob);
    const phone = await browser(IPHONE_SAFARI, "198.51.100.8", ann);
    await browser(WINDOWS_FIREFOX, "203.0.113.50", bob); // bob's alone: not ann's to see
    const list = await signedInBrowsers(ctxOf(here.id), ann);
    expect(list.map((b) => [b.device, b.current])).toEqual([["Chrome on Mac", true], ["Safari on iPhone", false]]);
    expect(JSON.stringify(list)).not.toContain(here.id);
    expect(JSON.stringify(list)).not.toContain(phone.id);
  });

  it("signs the mailbox out of one browser, leaving other mailboxes signed in there", async () => {
    const here = await browser(MAC_CHROME, "198.51.100.7", ann);
    const shared = await browser(WINDOWS_FIREFOX, "203.0.113.50", ann, bob);
    const phone = await browser(IPHONE_SAFARI, "198.51.100.8", ann);
    const list = await signedInBrowsers(ctxOf(here.id), ann);
    const sharedRow = list.find((b) => b.device === "Firefox on Windows")!;
    const phoneRow = list.find((b) => b.device === "Safari on iPhone")!;

    expect(await signOutBrowser(ctxOf(here.id), ann, sharedRow.id)).toBe(true);
    // The shared browser stays signed in, to bob only; its cookie no longer opens ann's mailbox.
    expect((await loadSession(shared.cookie))!.accounts.map((a) => a.account.login)).toEqual(["bob@example.test"]);
    // A session left with no mailbox ends.
    expect(await signOutBrowser(ctxOf(here.id), ann, phoneRow.id)).toBe(true);
    expect(await loadSession(phone.cookie)).toBeNull();
    expect(await sessionIds()).toEqual([here.id, shared.id].sort());
  });

  it("won't sign out the browser asking, another mailbox's, or one that's gone", async () => {
    const here = await browser(MAC_CHROME, "198.51.100.7", ann);
    await browser(WINDOWS_FIREFOX, "203.0.113.50", bob);
    const [mine] = await signedInBrowsers(ctxOf(here.id), ann);
    const [bobs] = await signedInBrowsers(ctxOf(here.id), bob);
    expect(await signOutBrowser(ctxOf(here.id), ann, mine.id)).toBe(false);
    expect(await signOutBrowser(ctxOf(here.id), ann, bobs.id)).toBe(false);
    expect(await signOutBrowser(ctxOf(here.id), ann, "no such browser")).toBe(false);
    expect((await sessionIds()).length).toBe(2);
  });

  it("signs out every other browser at once, and keeps this one", async () => {
    const here = await browser(MAC_CHROME, "198.51.100.7", ann);
    await browser(WINDOWS_FIREFOX, "203.0.113.50", ann);
    await browser(IPHONE_SAFARI, "198.51.100.8", ann, bob);
    expect(await signOutOtherBrowsers(ctxOf(here.id), ann)).toBe(2);
    expect((await signedInBrowsers(ctxOf(here.id), ann)).map((b) => b.current)).toEqual([true]);
    expect((await signedInBrowsers(ctxOf(here.id), bob)).map((b) => b.device)).toEqual(["Safari on iPhone"]);
  });
});
