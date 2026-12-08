// Closing and reopening mailboxes from the admin page (server/mailboxes.ts). The
// operator's backend is a command that keeps which mailboxes are closed in a file and
// records each request; the mail server's login is mocked.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../server/imap/connection.ts", () => ({ verifyLogin: vi.fn(async () => ({ ok: true })) }));
vi.mock("../server/imap/pool.ts", () => ({ stopRuntime: vi.fn(async () => {}), markProven: vi.fn() }));

const { config, endpointKey, setOverrides } = await import("../server/config.ts");
const { sha256 } = await import("../server/crypto.ts");
const { forgetCapabilities } = await import("../server/password.ts");
const { stopRuntime } = await import("../server/imap/pool.ts");
const mailboxes = await import("../server/mailboxes.ts");
const recovery = await import("../server/recovery.ts");
const { openState, setState, state } = await import("../server/state/db.ts");
type AccountInfo = import("../server/imap/runtime.ts").AccountInfo;

const ALL = ["setPassword", "status", "close", "reopen"];
const ip = "203.0.113.9";
let dir: string;
let requestsFile: string;
let serverFile: string;

/**
 * The backend: the mail server's mailboxes are in a JSON file ({closed, missing}), which
 * close and reopen change. `refuse` is printed, and the command fails, for a close.
 */
function backend(actions = ALL, refuse?: string) {
  const script = path.join(dir, `backend-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(script, `
    import fs from "node:fs";
    let input = "";
    process.stdin.on("data", (d) => (input += d)).on("end", () => {
      const req = JSON.parse(input);
      fs.appendFileSync(${JSON.stringify(requestsFile)}, input);
      const server = JSON.parse(fs.readFileSync(${JSON.stringify(serverFile)}, "utf8"));
      const save = () => fs.writeFileSync(${JSON.stringify(serverFile)}, JSON.stringify(server));
      if (req.action === "capabilities") console.log(JSON.stringify({ actions: ${JSON.stringify(actions)} }));
      if (req.action === "status") {
        console.log(JSON.stringify(server.missing.includes(req.login) ? { exists: false } : { exists: true, open: !server.closed.includes(req.login) }));
      }
      if (req.action === "close") {
        if (${JSON.stringify(refuse ?? null)}) { console.log(${JSON.stringify(refuse ?? "")}); process.exit(1); }
        server.closed.push(req.login);
        save();
      }
      if (req.action === "reopen") {
        server.closed = server.closed.filter((l) => l !== req.login);
        save();
      }
    });
  `);
  config.mailboxAdminCommand = `"${process.execPath}" "${script}"`;
  setOverrides(new Map([["mailboxAdmin", "command"]]));
  forgetCapabilities();
}
const requests = () => (fs.existsSync(requestsFile) ? fs.readFileSync(requestsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const sent = (action: string) => requests().filter((r) => r.action === action);
const mailServer = (closed: string[], missing: string[] = []) => fs.writeFileSync(serverFile, JSON.stringify({ closed, missing }));

let ann: AccountInfo;
let bob: AccountInfo;

async function addAccount(login: string): Promise<AccountInfo> {
  const imap = endpointKey(config.imap!);
  await state().insertInto("accounts").values({ login, email: login, imap, imap_hash: sha256(imap), smtp: "{}", settings: "{}", created_at: Date.now() }).execute();
  const row = await state().selectFrom("accounts").select("id").where("login", "=", login).executeTakeFirstOrThrow();
  return { id: row.id, login, email: login, imap: config.imap!, smtp: config.smtp! };
}

async function signedInTo(sessionId: string, ...accounts: AccountInfo[]) {
  await state().insertInto("sessions").values({ id: sessionId, created_at: 1, seen_at: Date.now(), expires_at: Date.now() + 86_400_000, user_agent: null, ip: null }).execute();
  for (const [position, a] of accounts.entries()) {
    await state().insertInto("session_accounts").values({ session_id: sessionId, account_id: a.id, position, credential: Buffer.from("x") }).execute();
  }
}
const sessionsOf = async (a: AccountInfo) => (await state().selectFrom("session_accounts").select("session_id").where("account_id", "=", a.id).execute()).map((r) => r.session_id).sort();
const pushesOf = async (a: AccountInfo) => (await state().selectFrom("push_subscriptions").select("id").where("account_id", "=", a.id).execute()).length;
const log = () => state().selectFrom("admin_log").select(["actor", "setting", "old_value", "new_value"]).orderBy("id").execute();

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "viauna-mailboxes-"));
});

afterAll(() => {
  config.mailboxAdminCommand = undefined;
  setOverrides(new Map());
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  setState(await openState(undefined, ":memory:"));
  requestsFile = path.join(dir, `requests-${Math.random().toString(36).slice(2)}.jsonl`);
  serverFile = path.join(dir, `server-${Math.random().toString(36).slice(2)}.json`);
  mailServer([], ["nobody@example.test"]);
  backend();
  ann = await addAccount("ann@example.test");
  bob = await addAccount("bob@example.test");
  vi.mocked(stopRuntime).mockClear();
});

afterEach(() => setState(null));

describe("looking up a mailbox", () => {
  it("asks the mail server, by its login, whether it has it and whether it's open", async () => {
    expect(await mailboxes.lookUpMailbox(ann, { address: " Bob@Example.test " })).toEqual({ email: "bob@example.test", exists: true, open: true, yours: false });
    expect(sent("status")).toEqual([{ action: "status", login: "bob@example.test", email: "bob@example.test" }]);
    expect(await mailboxes.lookUpMailbox(ann, { address: "nobody@example.test" })).toMatchObject({ exists: false });
    expect(await mailboxes.lookUpMailbox(ann, { address: "ann@example.test" })).toMatchObject({ open: true, yours: true });
    await expect(mailboxes.lookUpMailbox(ann, { address: "not an address" })).rejects.toThrow(/Enter the mailbox's address/);
  });

  it("isn't offered unless the backend says whether one is open, and closes and reopens", async () => {
    backend(["setPassword", "status", "close"]);
    await expect(mailboxes.lookUpMailbox(ann, { address: "bob@example.test" })).rejects.toThrow(/can't be closed here/);
    await expect(mailboxes.setOpen(ann, { address: "bob@example.test" }, false)).rejects.toThrow(/can't be closed here/);
    expect(sent("close")).toEqual([]);
  });
});

describe("closing a mailbox", () => {
  it("asks the mail server, then ends its sessions, reset links and notifications here, and records it", async () => {
    await signedInTo("bob-only", bob);
    await signedInTo("both", ann, bob);
    const link = (await recovery.createResetLink(ann, { address: "bob@example.test" })).path.slice("/reset#".length);
    await state()
      .insertInto("push_subscriptions")
      .values({ account_id: bob.id, endpoint: "https://push.example.test/1", endpoint_hash: sha256("https://push.example.test/1"), p256dh: "k", auth: "a", user_agent: null, created_at: 1 })
      .execute();

    const closed = await mailboxes.setOpen(ann, { address: "bob@example.test" }, false);
    expect(closed.mailbox).toEqual({ email: "bob@example.test", exists: true, open: false, yours: false });
    expect(sent("close")).toEqual([{ action: "close", login: "bob@example.test", email: "bob@example.test", by: "ann@example.test" }]);
    expect(await sessionsOf(bob)).toEqual([]);
    expect(await sessionsOf(ann)).toEqual(["both"]);
    expect(await state().selectFrom("sessions").select("id").where("id", "=", "bob-only").executeTakeFirst()).toBeUndefined();
    expect(stopRuntime).toHaveBeenCalledWith(bob.id);
    expect(await pushesOf(bob)).toBe(0);
    await expect(recovery.finishReset({ token: link, password: "a password for bob" }, { ip })).rejects.toMatchObject({ status: 410 });
    expect(closed.changes[0]).toMatchObject({ actor: "ann@example.test", setting: "Mailbox bob@example.test", oldValue: "Open", newValue: "Closed" });
    expect(await mailboxes.lookUpMailbox(ann, { address: "bob@example.test" })).toMatchObject({ open: false });
  });

  it("won't close the admin's own mailbox, and ends nothing when the mail server refuses", async () => {
    await expect(mailboxes.setOpen(ann, { address: "ANN@example.test" }, false)).rejects.toThrow(/can't close the mailbox you're signed in with/);
    expect(sent("close")).toEqual([]);

    backend(ALL, "This mailbox can administer the mail server, so it can't be closed from webmail.");
    await signedInTo("bob-only", bob);
    await expect(mailboxes.setOpen(ann, { address: "bob@example.test" }, false)).rejects.toMatchObject({ status: 502, message: /can administer the mail server/ });
    expect(await sessionsOf(bob)).toEqual(["bob-only"]);
    expect(await log()).toEqual([]);
  });

  it("is undone by reopening, which is recorded too", async () => {
    await mailboxes.setOpen(ann, { address: "bob@example.test" }, false);
    const reopened = await mailboxes.setOpen(ann, { address: "bob@example.test" }, true);
    expect(reopened.mailbox).toMatchObject({ open: true });
    expect(sent("reopen")).toEqual([{ action: "reopen", login: "bob@example.test", email: "bob@example.test", by: "ann@example.test" }]);
    expect(await mailboxes.lookUpMailbox(ann, { address: "bob@example.test" })).toMatchObject({ open: true });
    expect((await log()).map((r) => [r.setting, r.old_value, r.new_value])).toEqual([
      ["Mailbox bob@example.test", '"Open"', '"Closed"'],
      ["Mailbox bob@example.test", '"Closed"', '"Open"'],
    ]);
  });
});

describe("resets of a closed mailbox", () => {
  it("make no reset link for a mailbox that's closed, or that the mail server lacks", async () => {
    mailServer(["bob@example.test"], ["nobody@example.test"]);
    await expect(recovery.createResetLink(ann, { address: "bob@example.test" })).rejects.toThrow(/bob@example\.test is closed\. Reopen it first/);
    await expect(recovery.createResetLink(ann, { address: "nobody@example.test" })).rejects.toThrow(/There's no mailbox nobody@example\.test/);
  });

  it("set no password for one closed on the mail server since the link was made", async () => {
    const link = (await recovery.createResetLink(ann, { address: "carol@example.test" })).path.slice("/reset#".length);
    mailServer(["carol@example.test"]);
    await expect(recovery.finishReset({ token: link, password: "carol's new one" }, { ip })).rejects.toMatchObject({ status: 403, message: /closed/ });
    expect(sent("setPassword")).toEqual([]);
  });
});
