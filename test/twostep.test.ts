// Two-step sign-in (server/twostep.ts, and its part of signing in, server/auth.ts): the
// codes against RFC 4226 and RFC 6238's own test values, setting it up and turning it off
// in Settings, the second step at sign-in (a code from the app, a backup code, tries,
// replays), setting it up during sign-in where it's required, and an admin turning it off.
// The mail server's login is mocked (the password is "pass"); notices go to a local SMTP
// server that keeps what it's sent.
import type net from "node:net";
import { SMTPServer } from "smtp-server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../server/imap/connection.ts", () => ({
  verifyLogin: vi.fn(async (_e: unknown, creds: { pass: string }) =>
    creds.pass === "pass" ? { ok: true } : { ok: false, reason: "auth", message: "Wrong email or password." }),
}));
vi.mock("../server/imap/pool.ts", async (original) => ({ ...(await original<object>()), stopRuntime: vi.fn(async () => {}), markProven: vi.fn() }));
vi.mock("../server/imap/store.ts", () => ({ ensureIndexAccount: vi.fn() }));

const { config, setOverrides } = await import("../server/config.ts");
const { forgetCapabilities } = await import("../server/password.ts");
const auth = await import("../server/auth.ts");
const two = await import("../server/twostep.ts");
const recovery = await import("../server/recovery.ts");
const { COMMAND_LINE } = await import("../server/instance.ts");
const { openState, setState, state } = await import("../server/state/db.ts");
type AccountInfo = import("../server/imap/runtime.ts").AccountInfo;

const ip = "203.0.113.7";
const meta = { ip, userAgent: "test" };
let received: { to: string[]; subject: string }[] = [];
let smtp: SMTPServer;
let n = 0;

/** A fresh mailbox name, so the attempt counters (kept in memory) never carry over. */
const fresh = () => `ann${++n}-${Date.now()}@example.test`;

const fromBase32 = (text: string) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of text.replace(/\s+/g, "")) {
    value = (value << 5) | alphabet.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};
/** The code an authenticator app shows now (or `steps` steps on), for a key as shown to the person. */
const codeFor = (key: string, steps = 0) => two.hotp(fromBase32(key), two.stepAt(Date.now()) + steps);

const until = async <T>(fn: () => T | undefined, what: string, ms = 4000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const noticeTo = (address: string, subject: RegExp) => until(() => received.find((m) => m.to.includes(address) && subject.test(m.subject)), `"${subject.source}" to ${address}`);

async function signedIn(email: string, password = "pass") {
  const result = await auth.signIn({ email, password }, null, meta);
  if (!result.ok) throw new Error(result.error);
  return result;
}
const accountOf = async (login: string): Promise<AccountInfo> => {
  const row = await state().selectFrom("accounts").selectAll().where("login", "=", login).executeTakeFirstOrThrow();
  return auth.accountInfo(row);
};
/** Signs in, and turns two-step on from Settings: the app's key, and the backup codes made. */
async function withTwoStep(email: string) {
  await signedIn(email);
  const account = await accountOf(email);
  const app = await two.beginSetup(account, { password: "pass" }, { ip });
  const done = await two.finishSetup(account, { code: codeFor(app.key) });
  return { account, key: app.key, codes: done.codes! };
}

beforeAll(async () => {
  smtp = new SMTPServer({
    secure: false, authOptional: true, disabledCommands: ["STARTTLS", "AUTH"],
    onData: (stream, session, cb) => {
      let raw = "";
      stream.on("data", (c: Buffer) => (raw += c.toString()));
      stream.on("end", () => {
        received.push({ to: session.envelope.rcptTo.map((r) => r.address), subject: /^Subject: (.*)$/m.exec(raw)?.[1] ?? "" });
        cb();
      });
    },
  });
  await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
  config.sender = { address: "viauna@example.test", name: "Viauna", login: "viauna@example.test", password: undefined, smtp: { host: "127.0.0.1", port: (smtp.server.address() as net.AddressInfo).port, security: "none", verify: false } };
});

afterAll(() => {
  smtp.close();
  config.sender = null;
  setOverrides(new Map());
});

beforeEach(async () => {
  setState(await openState(undefined, ":memory:"));
  received = [];
  setOverrides(new Map());
  forgetCapabilities();
});

afterEach(() => setState(null));

describe("the codes", () => {
  it("are RFC 4226's for each counter, and RFC 6238's for each time", () => {
    const secret = Buffer.from("12345678901234567890");
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((c) => two.hotp(secret, c))).toEqual(
      ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"]);
    // RFC 6238 appendix B (SHA-1), its last six digits.
    expect([59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000].map((t) => two.hotp(secret, two.stepAt(t * 1000)))).toEqual(
      ["287082", "081804", "050471", "005924", "279037", "353130"]);
    expect(two.toBase32(secret)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  });

  it("are taken from one step either side of now, and only after the last one taken", () => {
    const secret = Buffer.from("12345678901234567890");
    const now = 1111111111 * 1000;
    const at = two.stepAt(now);
    expect(two.matchCode(secret, two.hotp(secret, at - 1), now, null)).toBe(at - 1);
    expect(two.matchCode(secret, two.hotp(secret, at + 1), now, null)).toBe(at + 1);
    expect(two.matchCode(secret, two.hotp(secret, at - 2), now, null)).toBeNull();
    expect(two.matchCode(secret, two.hotp(secret, at), now, at)).toBeNull();
    expect(two.matchCode(secret, "12345", now, null)).toBeNull();
  });
});

describe("in Settings", () => {
  it("turns on with the password and the app's first code, makes backup codes, and tells the mailbox", async () => {
    const email = fresh();
    await signedIn(email);
    const account = await accountOf(email);
    await expect(two.beginSetup(account, { password: "wrong" }, { ip })).rejects.toThrow(/password isn't right/);
    const app = await two.beginSetup(account, { password: "pass" }, { ip });
    expect(app.uri).toMatch(new RegExp(`^otpauth://totp/Viauna%3A${encodeURIComponent(email)}\\?secret=[A-Z2-7]{32}&issuer=Viauna&algorithm=SHA1&digits=6&period=30$`));
    expect(app.qr).toMatch(/^<svg/);
    expect(app.key).toMatch(/^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
    await expect(two.finishSetup(account, { code: codeFor(app.key, 3) })).rejects.toThrow(/isn't right/);
    expect((await two.twoStepStatus(account)).on).toBe(false);

    const done = await two.finishSetup(account, { code: codeFor(app.key) });
    expect(done.status).toMatchObject({ offered: true, on: true, required: false, backupCodesLeft: 10 });
    expect(done.codes).toHaveLength(10);
    await noticeTo(email, /^Two-step sign-in was turned on$/);
    expect((await recovery.recoveryStatus(account)).codesFor).toEqual({ reset: false, signIn: true });
  });

  it("keeps backup codes the mailbox already has, and a new app replaces the old one", async () => {
    const { account, key, codes } = await withTwoStep(fresh());
    const again = await two.beginSetup(account, { password: "pass" }, { ip });
    const done = await two.finishSetup(account, { code: codeFor(again.key) });
    expect(done.codes).toBeUndefined();
    expect(codes).toHaveLength(10);
    // The old app's codes no longer sign in.
    const waiting = await signedIn(account.email);
    if (!("twoStep" in waiting)) throw new Error("no second step");
    expect(await auth.finishSignIn({ token: waiting.twoStep.token, code: codeFor(key, 1) }, null, meta)).toMatchObject({ ok: false, status: 401 });
  });

  it("turns off only with the password and a code, and not where it's required", async () => {
    const { account, key } = await withTwoStep(fresh());
    await expect(two.turnOff(account, { password: "pass", code: "000000" }, { ip })).rejects.toThrow(/code isn't right/);
    expect((await two.turnOff(account, { password: "pass", code: codeFor(key, 1) }, { ip })).on).toBe(false);
    await noticeTo(account.email, /^Two-step sign-in was turned off$/);

    const other = await withTwoStep(fresh());
    setOverrides(new Map([["twoStep", "everyone"]]));
    await expect(two.turnOff(other.account, { password: "pass", code: codeFor(other.key, 1) }, { ip })).rejects.toThrow(/requires two-step sign-in/);
  });

  it("isn't offered when TWO_STEP is off, and isn't asked for at sign-in then", async () => {
    const { account } = await withTwoStep(fresh());
    setOverrides(new Map([["twoStep", "off"]]));
    expect(await two.twoStepStatus(account)).toMatchObject({ offered: false, on: false });
    await expect(two.beginSetup(account, { password: "pass" }, { ip })).rejects.toMatchObject({ status: 404 });
    expect(await signedIn(account.email)).toMatchObject({ ok: true, index: 0 });
  });
});

describe("signing in", () => {
  it("asks for the second step after the password, and makes the session only once it's right", async () => {
    const { account, key } = await withTwoStep(fresh());
    const waiting = await signedIn(account.email);
    if (!("twoStep" in waiting)) throw new Error("no second step");
    expect(waiting.twoStep).toMatchObject({ kind: "code", email: account.email });
    expect(waiting.twoStep.app).toBeUndefined();
    const sessions = async () => (await state().selectFrom("sessions").select("id").execute()).length;
    const before = await sessions();

    expect(await auth.finishSignIn({ token: waiting.twoStep.token, code: "000000" }, null, meta)).toMatchObject({ ok: false, status: 401 });
    expect(await sessions()).toBe(before);
    const done = await auth.finishSignIn({ token: waiting.twoStep.token, code: codeFor(key, 1) }, null, meta);
    expect(done).toMatchObject({ ok: true, index: 0, cookie: expect.any(String) });
    expect(await sessions()).toBe(before + 1);
    // Used once: the token, and the code.
    expect(await auth.finishSignIn({ token: waiting.twoStep.token, code: codeFor(key, 1) }, null, meta)).toMatchObject({ ok: false, status: 410 });
    const next = await signedIn(account.email);
    if (!("twoStep" in next)) throw new Error("no second step");
    expect(await auth.finishSignIn({ token: next.twoStep.token, code: codeFor(key, 1) }, null, meta)).toMatchObject({ ok: false, status: 401 });
  });

  it("asks for it whatever case the login is written in, and makes no second account", async () => {
    const email = fresh();
    await withTwoStep(email);
    const shouted = email.toUpperCase();
    for (const input of [{ email, username: shouted, password: "pass" }, { email: shouted, username: shouted.replace("ANN", "Ann"), password: "pass" }]) {
      const waiting = await auth.signIn(input, null, meta);
      expect(waiting).toMatchObject({ ok: true, twoStep: { kind: "code" } });
    }
    expect(await state().selectFrom("accounts").select("login").execute()).toEqual([{ login: email }]);
    // A mailbox without it keeps one account too, under the login it first signed in with.
    const plain = fresh();
    await signedIn(plain);
    expect(await auth.signIn({ email: plain, username: plain.toUpperCase(), password: "pass" }, null, meta)).toMatchObject({ ok: true, index: 0 });
    expect((await state().selectFrom("accounts").select("login").execute()).map((r) => r.login).sort()).toEqual([email, plain].sort());
  });

  it("never holds a sign-in whose password was wrong", async () => {
    const { account } = await withTwoStep(fresh());
    expect(await auth.signIn({ email: account.email, password: "wrong" }, null, meta)).toMatchObject({ ok: false, status: 401 });
    expect(await state().selectFrom("pending_sign_ins").select("id").execute()).toEqual([]);
  });

  it("keeps the password only encrypted with a key the browser holds", async () => {
    const { account } = await withTwoStep(fresh());
    const waiting = await signedIn(account.email);
    if (!("twoStep" in waiting)) throw new Error("no second step");
    const [row] = await state().selectFrom("pending_sign_ins").selectAll().execute();
    expect(JSON.stringify(row)).not.toContain("pass\"");
    expect(row.id).not.toBe(waiting.twoStep.token.split(".")[0]);
    const [id] = waiting.twoStep.token.split(".");
    expect(await auth.finishSignIn({ token: `${id}.${"x".repeat(43)}`, code: "000000" }, null, meta)).toMatchObject({ ok: false, status: 410 });
  });

  it("takes a backup code in place of the app's, once, and tells the mailbox", async () => {
    const { account, codes } = await withTwoStep(fresh());
    received = [];
    const waiting = await signedIn(account.email);
    if (!("twoStep" in waiting)) throw new Error("no second step");
    expect(await auth.finishSignIn({ token: waiting.twoStep.token, code: codes[0].toLowerCase() }, null, meta)).toMatchObject({ ok: true });
    await noticeTo(account.email, /^A backup code was used to sign in$/);
    expect((await two.twoStepStatus(account)).backupCodesLeft).toBe(9);
    const again = await signedIn(account.email);
    if (!("twoStep" in again)) throw new Error("no second step");
    expect(await auth.finishSignIn({ token: again.twoStep.token, code: codes[0] }, null, meta)).toMatchObject({ ok: false, status: 401 });
  });

  it("gives up on a sign-in after five wrong codes", async () => {
    const { account, key } = await withTwoStep(fresh());
    const waiting = await signedIn(account.email);
    if (!("twoStep" in waiting)) throw new Error("no second step");
    for (let i = 0; i < 4; i++) expect(await auth.finishSignIn({ token: waiting.twoStep.token, code: "000000" }, null, meta)).toMatchObject({ status: 401 });
    expect(await auth.finishSignIn({ token: waiting.twoStep.token, code: "000000" }, null, meta)).toMatchObject({ status: 410, error: expect.stringMatching(/last try/) });
    expect(await auth.finishSignIn({ token: waiting.twoStep.token, code: codeFor(key, 1) }, null, meta)).toMatchObject({ status: 410 });
  });

  it("where it's required, sets it up before letting the person in, and shows new backup codes", async () => {
    setOverrides(new Map([["twoStep", "everyone"]]));
    const email = fresh();
    const waiting = await signedIn(email);
    if (!("twoStep" in waiting)) throw new Error("no second step");
    expect(waiting.twoStep).toMatchObject({ kind: "setup", app: { key: expect.any(String), qr: expect.stringMatching(/^<svg/) } });
    expect(await state().selectFrom("accounts").select("id").where("login", "=", email).execute()).toEqual([]);
    expect(await auth.finishSignIn({ token: waiting.twoStep.token, code: "000000" }, null, meta)).toMatchObject({ ok: false, status: 401 });
    const done = await auth.finishSignIn({ token: waiting.twoStep.token, code: codeFor(waiting.twoStep.app!.key) }, null, meta);
    expect(done).toMatchObject({ ok: true, codes: expect.any(Array) });
    const account = await accountOf(email);
    expect(await two.twoStepStatus(account)).toMatchObject({ on: true, required: true, backupCodesLeft: 10 });
    // From now on, the usual second step.
    const next = await signedIn(email);
    expect(next).toMatchObject({ twoStep: { kind: "code" } });
  });

  it("requires it of admins only, under TWO_STEP=admins", async () => {
    const admin = fresh();
    setOverrides(new Map<string, unknown>([["twoStep", "admins"], ["admins", [admin]]]) as Map<never, never>);
    expect(await signedIn(fresh())).toMatchObject({ ok: true, index: 0 });
    expect(await signedIn(admin)).toMatchObject({ twoStep: { kind: "setup" } });
  });
});

describe("an admin", () => {
  it("turns it off for someone who lost their phone, recorded and told to both addresses", async () => {
    const { account } = await withTwoStep(fresh());
    await state().insertInto("recovery_addresses").values({ account_id: account.id, address: "ann.home@example.org", confirmed_at: 1, created_at: 1 }).execute();
    received = [];
    expect(await two.adminTurnOff(account.login, "boss@example.test")).toBe(true);
    expect(await two.twoStepOf(account.login)).toEqual({ on: false, since: null });
    await noticeTo(account.email, /^Two-step sign-in was turned off by an admin$/);
    await noticeTo("ann.home@example.org", /^Two-step sign-in was turned off by an admin$/);
    expect(await state().selectFrom("admin_log").select(["actor", "setting", "old_value", "new_value"]).execute()).toEqual([
      { actor: "boss@example.test", setting: `Two-step sign-in for ${account.login}`, old_value: '"On"', new_value: '"Off"' },
    ]);
    expect(await signedIn(account.email)).toMatchObject({ ok: true, index: 0 });
    expect(await two.adminTurnOff(account.login, COMMAND_LINE)).toBe(false);
  });
});

describe("the admin page", () => {
  it("asks an admin to set up two-step sign-in first, under TWO_STEP=admins, and opens once it's on", async () => {
    const admin = fresh();
    setOverrides(new Map<string, unknown>([["admins", [admin]]]) as Map<never, never>);
    const signed = await signedIn(admin);
    if (!("cookie" in signed) || !signed.cookie) throw new Error("no session");
    const { createApp } = await import("../server/app.ts");
    const app = createApp();
    const open = () => app.fetch(new Request("http://viauna.test/api/admin/0", { headers: { cookie: `${auth.COOKIE_NAME}=${signed.cookie}` } }));
    expect((await open()).status).toBe(200);

    setOverrides(new Map<string, unknown>([["admins", [admin]], ["twoStep", "admins"]]) as Map<never, never>);
    const refused = await open();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ needsTwoStep: true, error: expect.stringMatching(/Settings > Accounts/) });

    const account = await accountOf(admin);
    const app2 = await two.beginSetup(account, { password: "pass" }, { ip });
    await two.finishSetup(account, { code: codeFor(app2.key) });
    expect((await open()).status).toBe(200);
  });
});
