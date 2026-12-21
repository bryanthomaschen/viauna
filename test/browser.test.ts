// The keyboard in a real browser: Gmail's single-key shortcuts (off by default, then
// turned on from the command menu) and the ⌘K / Ctrl+K command menu, each pressed and
// its effect checked, including after clicking into a message or ticking a checkbox,
// where keys used to go missing. Then the calendar, by mouse and keyboard: clicking and
// dragging on the grid, Undo, its own keys, ticking calendars on and off, and an event made
// from an email. Adding an address to send as, with the code emailed to it. The admin
// page, offered only in an admin's mailbox. A menu in dark mode, which must stand out from
// the list, and where a menu opens: over its button, without the click that opened it
// choosing an item. And a phone's screen, by touch: selecting with a long press, and nothing wider
// than the screen. Needs the dev mail server (`npm run dev:mail`), a build (`npm run build`)
// and Chromium (`npx playwright-core install chromium-headless-shell`). Skipped unless
// VIAUNA_BROWSER=1.
//
//   VIAUNA_BROWSER=1 npx vitest run test/browser.test.ts
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ImapFlow } from "imapflow";
import { type Browser, type Page, type Route, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, it } from "vitest";

const enabled = process.env.VIAUNA_BROWSER === "1";
const user = `kb-${crypto.randomBytes(4).toString("hex")}@example.test`;
const T = 4000;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });

describe.skipIf(!enabled)("in a browser", { timeout: 30_000 }, () => {
  let browser: Browser;
  let page: Page;
  let base = "";
  let dataDir = "";
  let stop: () => Promise<void> = async () => {};
  /** Where the password backend (a command) records the resets it's asked for. */
  let resetsFile = "";

  const press = (k: string) => page.keyboard.press(k);
  const where = () => new URL(page.url()).pathname;
  const until = async <V>(fn: () => Promise<V> | V, what: string, ms = T): Promise<V> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) {
        const focus = await page.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.className}`).catch(() => "?");
        throw new Error(`timed out waiting for ${what} (at ${where()}, focus on ${focus})`);
      }
      await page.waitForTimeout(50);
    }
  };
  const cursor = () => page.evaluate(() => [...document.querySelectorAll(".row")].findIndex((r) => r.classList.contains("focused")));
  const rows = () => page.evaluate(() => [...document.querySelectorAll(".row")].map((r) => r.querySelector(".summary")?.textContent ?? ""));
  const blur = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const pickerOpen = () => page.locator("[data-radix-popper-content-wrapper] .menu").count();
  /** Waits until an open menu or pop-up would notice a click outside it. Radix starts
   * listening for one a task after opening (a setTimeout in its DismissableLayer), and a busy
   * browser runs waiting input before waiting timers, so a click sent as soon as the menu
   * shows can come first: it's missed, the menu stays open, and the focus drops to the page.
   * (CI failed so now and then; a page whose timers run late fails so every time.) The menu
   * taking the focus means its effects, that timer's among them, have run, and a timer set
   * after that runs after theirs. */
  const listeningOutside = async () => {
    await until(() => page.evaluate(() => !!document.activeElement?.closest("[data-radix-popper-content-wrapper]")), "the pop-up to take the focus");
    await page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
  };
  const menuOpen = () => page.locator("[cmdk-dialog]").count();
  const focusedMessage = () => page.evaluate(() => [...document.querySelectorAll(".msg")].findIndex((m) => m.classList.contains("focused")));

  const inbox = async () => {
    await page.goto(`${base}/u/0/inbox`);
    await page.locator(".row").first().waitFor();
    await blur();
  };
  /** A conversation of three or more messages, from the inbox. */
  const longConversation = async () => {
    await inbox();
    const i = await page.evaluate(() => [...document.querySelectorAll(".row")].findIndex((r) => Number(r.querySelector(".count")?.textContent) >= 3));
    if (i < 0) throw new Error("no conversation of 3+ messages on the first page");
    await page.locator(".row").nth(i).locator(".summary").click();
    await until(() => page.locator(".msg").count(), "messages");
    await page.waitForTimeout(300);
    await blur();
  };
  /** Runs a command from the menu, once the one expected is the one Enter would pick. */
  const command = async (text: string, expected: RegExp) => {
    await press("Control+k");
    await until(menuOpen, "the command menu");
    await until(() => page.evaluate(() => !!document.activeElement?.hasAttribute("cmdk-input")), "the menu's input to have the focus");
    await page.keyboard.type(text);
    const state = () =>
      page.evaluate(() => ({
        input: (document.querySelector("[cmdk-input]") as HTMLInputElement | null)?.value ?? "",
        selected: document.querySelector("[cmdk-item][data-selected=true]")?.textContent ?? "",
      }));
    let last = { input: "", selected: "" };
    await until(async () => expected.test((last = await state()).selected), `"${expected.source}" to be selected`).catch((err: Error) => {
      throw new Error(`${err.message}: typed "${last.input}", selected "${last.selected}"`);
    });
    await press("Enter");
    await until(async () => !(await menuOpen()), "the menu to close");
  };
  /** Single-key shortcuts on, whatever an earlier test did, so one failure doesn't cascade. */
  const shortcutsOn = () =>
    page.evaluate(() => {
      const prefs = JSON.parse(localStorage.getItem("viauna.prefs") ?? "{}");
      localStorage.setItem("viauna.prefs", JSON.stringify({ ...prefs, shortcuts: true }));
    });

  /**
   * The mailbox backend: says it changes and resets passwords and closes mailboxes, keeps
   * the closed ones in a file, and records each request.
   */
  const backendCommand = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "viauna-kb-backend-"));
    resetsFile = path.join(dir, "requests.jsonl");
    const closed = path.join(dir, "closed.json");
    fs.writeFileSync(closed, "[]");
    const script = path.join(dir, "backend.mjs");
    fs.writeFileSync(script, `import fs from "node:fs"; let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const r = JSON.parse(s);
      if (r.action === "capabilities") return console.log(JSON.stringify({ actions: ["changePassword", "setPassword", "status", "close", "reopen"] }));
      fs.appendFileSync(${JSON.stringify(resetsFile)}, s);
      const shut = JSON.parse(fs.readFileSync(${JSON.stringify(closed)}, "utf8"));
      if (r.action === "status") console.log(JSON.stringify({ exists: true, open: !shut.includes(r.login) }));
      if (r.action === "close") fs.writeFileSync(${JSON.stringify(closed)}, JSON.stringify([...shut, r.login]));
      if (r.action === "reopen") fs.writeFileSync(${JSON.stringify(closed)}, JSON.stringify(shut.filter((l) => l !== r.login)));
    });`);
    return `"${process.execPath}" "${script}"`;
  };
  const backendRequests = () => (fs.existsSync(resetsFile) ? fs.readFileSync(resetsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

  beforeAll(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    Object.assign(process.env, {
      IMAP_HOST: "127.0.0.1", IMAP_PORT: "1143", IMAP_SECURITY: "none",
      SMTP_HOST: "127.0.0.1", SMTP_PORT: "1587", SMTP_SECURITY: "none",
      MANAGESIEVE_PORT: "14190", PUBLIC_URL: base, WEB_ROOT: path.resolve("dist/web"),
      MAILBOX_ADMIN: "command", MAILBOX_ADMIN_COMMAND: backendCommand(),
    });
    if (!fs.existsSync("dist/web/index.html")) throw new Error("Build the web app first: npm run build");
    await promisify(execFile)(process.execPath, [path.resolve("node_modules/tsx/dist/cli.mjs"), "dev/seed.ts", user]);

    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "viauna-kb-"));
    await (await import("../server/storage.ts")).initStorage({ dataDir, databaseUrl: undefined });
    const { createApp } = await import("../server/app.ts");
    const { serve } = await import("@hono/node-server");
    const pool = await import("../server/imap/pool.ts");
    const server = serve({ fetch: createApp().fetch, port, hostname: "127.0.0.1" });
    stop = async () => {
      await pool.stopAll();
      await new Promise((r) => server.close(r));
    };

    browser = await chromium.launch();
    page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    // KB_SLOW=4 runs the page on a CPU four times slower, as a loaded CI machine might be.
    if (process.env.KB_SLOW) await (await page.context().newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: Number(process.env.KB_SLOW) });
    await page.goto(`${base}/login`);
    await page.getByLabel("Email address").fill(user);
    await page.getByLabel("Password").fill("pass");
    await page.getByRole("button", { name: "Next" }).click();
    await page.waitForURL(/\/u\/0\/inbox/);
    await page.locator(".row").first().waitFor({ timeout: 20_000 });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await stop();
    await (await import("../server/storage.ts")).closeStorage().catch(() => {});
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  describe("by default", () => {
    it("ignores single keys", async () => {
      const before = await cursor();
      await press("j");
      await page.waitForTimeout(300);
      if ((await cursor()) !== before) throw new Error("single-key shortcuts are on by default");
    });

    it("opens the command menu with Ctrl+K, and Esc closes it", async () => {
      await press("Control+k");
      await until(menuOpen, "the menu");
      await press("Escape");
      await until(async () => !(await menuOpen()), "the menu to close");
    });

    it("says in the help panel that shortcuts are off and the menu works", async () => {
      await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
      const text = await page.getByRole("dialog", { name: "Keyboard shortcuts" }).innerText();
      if (!/are off/.test(text) || !/command menu/.test(text)) throw new Error(text.slice(0, 160));
      await press("Escape");
      await blur();
    });
  });

  describe("the command menu", () => {
    it("goes to a folder by name", async () => {
      await command("starred", /^Starred/);
      await until(() => /\/starred$/.test(where()), "Starred");
    });

    it("searches mail for what's typed when no command matches", async () => {
      await command("hike", /^Search mail for “hike”/);
      await until(() => /\/search\/hike$/.test(where()), "the search");
    });

    it("offers no conversation commands with nothing selected", async () => {
      await inbox();
      await page.mouse.click(5, 5);
      await press("Control+k");
      await until(menuOpen, "the menu");
      const groups = await page.locator("[cmdk-group-heading]").allInnerTexts();
      await press("Escape");
      if (groups[0] !== "Go to") throw new Error(`groups: ${groups.join(", ")}`);
    });

    it("opens centred, and scrolls with the mouse wheel when its commands don't fit", async () => {
      // A short window, so the commands can't all fit.
      await page.setViewportSize({ width: 1280, height: 500 });
      try {
        await inbox();
        await press("Control+k");
        await until(menuOpen, "the menu");
        // Centred from its first frame: the opening animation once replaced the transform
        // that centred it, so it opened half its width to the right and then jumped.
        const off = await page.locator("[cmdk-dialog]").evaluate((d) => {
          const animations = d.getAnimations();
          for (const a of animations) (a.pause(), (a.currentTime = 0));
          const r = d.getBoundingClientRect();
          for (const a of animations) a.finish();
          return Math.round(r.left + r.width / 2 - innerWidth / 2);
        });
        if (Math.abs(off) > 1) throw new Error(`the menu opened ${off}px from the middle`);
        const list = page.locator("[cmdk-list]");
        // hover() waits for the menu to stop moving (it slides in as it opens).
        await list.hover();
        await page.mouse.wheel(0, 300);
        await until(() => list.evaluate((l) => l.scrollTop > 0), "the wheel to scroll the list").catch(async (e) => {
          throw new Error(`${e.message}: ${await list.evaluate((l) => `scrollTop ${l.scrollTop}, ${l.clientHeight} of ${l.scrollHeight}px shown`)}`);
        });
        await press("Escape");
      } finally {
        await page.setViewportSize({ width: 1280, height: 900 });
      }
    });

    it("acts on the selection, and z undoes it", async () => {
      await inbox();
      // Waits for that conversation to leave, not for one row fewer: the inbox has more than
      // a page, so the list reloads with the next conversation in its place, and the row
      // count is one lower for only about 60 ms, which a check every 50 ms can miss.
      const before = await rows();
      const archived = before[1];
      if (before.filter((r) => r === archived).length !== 1) throw new Error(`more than one row reads "${archived}"`);
      await page.locator(".row").nth(1).locator("input.checkbox").click();
      await command("archive", /^Archive/);
      await until(async () => !(await rows()).includes(archived), "the archive");
      await press("Escape");
      await blur();
    });

    it("turns single-key shortcuts on", async () => {
      await command("turn on single", /^Turn on single-key shortcuts/);
      // The menu runs a command just after it closes, so reloading at once can lose it.
      await until(() => page.evaluate(() => JSON.parse(localStorage.getItem("viauna.prefs") ?? "{}").shortcuts === true), "the setting to be saved");
      await inbox();
      const before = await cursor();
      await press("j");
      await until(async () => (await cursor()) !== before, "j to move the cursor");
    });
  });

  describe("in the list", () => {
    beforeAll(shortcutsOn);
    it("j and k move the cursor", async () => {
      await inbox();
      await press("j");
      await press("j");
      const at = await cursor();
      await press("k");
      await until(async () => (await cursor()) === at - 1, "k");
    });

    it("x selects, Esc clears", async () => {
      await press("x");
      await until(() => page.locator(".row.focused.selected").count(), "the selection");
      await press("Escape");
      await until(async () => !(await page.locator(".row.selected").count()), "no selection");
    });

    it("s stars and unstars", async () => {
      const star = page.locator(".row.focused .star-btn");
      const before = await star.getAttribute("aria-pressed");
      await press("s");
      await until(async () => (await star.getAttribute("aria-pressed")) !== before, "the star");
      await press("s");
      await until(async () => (await star.getAttribute("aria-pressed")) === before, "no star");
    });

    it("Shift+u and Shift+i mark unread and read", async () => {
      const row = page.locator(".row.focused");
      await press("Shift+U");
      await until(async () => (await row.getAttribute("class"))!.includes("unread"), "unread");
      await press("Shift+I");
      await until(async () => !(await row.getAttribute("class"))!.includes("unread"), "read");
    });

    it("l and v open the pickers with nothing selected", async () => {
      for (const k of ["l", "v"]) {
        await press(k);
        await until(pickerOpen, `the ${k} picker`);
        await press("Escape");
        await until(async () => !(await pickerOpen()), "the picker to close");
        await press("Escape");
        await blur();
      }
    });

    for (const [key, name] of [["e", "archive"], ["#", "delete"], ["!", "spam"]]) {
      it(`${key} moves the conversation out (${name}), z brings it back`, async () => {
        await inbox();
        await press("j");
        const before = (await rows()).length;
        await press(key);
        await until(async () => (await rows()).length === before - 1, name);
        await page.waitForTimeout(500);
        await press("z");
        await until(async () => (await rows()).length === before, "the undo");
      });
    }

    it("z pressed at once undoes that action, not an earlier one", async () => {
      await inbox();
      await press("j");
      const before = await rows();
      await press("e");
      await press("z");
      await until(async () => (await rows()).length === before.length, "the undo", 6000);
      await page.waitForTimeout(1500);
      const after = await rows();
      if (after.length !== before.length) throw new Error(`${after.length} rows, expected ${before.length}`);
    });

    it("o and Enter open, u goes back", async () => {
      await inbox();
      await press("j");
      await press("o");
      await until(() => /\/inbox\/\d+$/.test(where()), "the conversation");
      await press("u");
      await until(() => /\/inbox$/.test(where()), "the list");
      await press("Enter");
      await until(() => /\/inbox\/\d+$/.test(where()), "the conversation");
    });

    it("keeps working after ticking a checkbox or clicking a star", async () => {
      await inbox();
      await page.locator(".row").nth(2).locator("input.checkbox").click();
      const at = await cursor();
      await press("j");
      await until(async () => (await cursor()) !== at, "j after the checkbox");
      await press("Escape");
      await page.locator(".row").nth(1).locator(".star-btn").click();
      await page.locator(".row").nth(1).locator(".star-btn").click();
      const again = await cursor();
      await press("j");
      await until(async () => (await cursor()) !== again, "j after the star");
    });
  });

  describe("in a conversation", () => {
    beforeAll(shortcutsOn);
    it("j and k go to the next and previous conversation", async () => {
      await inbox();
      await press("j");
      await press("o");
      await until(() => /\/inbox\/\d+$/.test(where()), "the conversation");
      const first = where();
      await press("j");
      await until(() => where() !== first, "the next conversation");
      await press("k");
      await until(() => where() === first, "back again");
    });

    it("n and p move between messages, and show which", async () => {
      await longConversation();
      const at = await focusedMessage();
      await press("p");
      await until(async () => (await focusedMessage()) === at - 1, "p");
      const bar = await page.evaluate(() => getComputedStyle(document.querySelector(".msg.focused")!, "::before").content);
      if (bar === "none" || bar === "") throw new Error("the focused message isn't marked");
      await press("n");
      await until(async () => (await focusedMessage()) === at, "n");
      for (let i = 0; i < 10; i++) await press("p");
      await until(async () => (await focusedMessage()) === 0, "the first message");
    });

    it("o opens and closes the focused message", async () => {
      const before = await page.locator(".msg-frame").count();
      await press("o");
      await until(async () => (await page.locator(".msg-frame").count()) !== before, "a change");
      await press("o");
    });

    for (const [key, title] of [["r", /^Re: /], ["a", /^Re: /], ["f", /^Fwd: /]] as const) {
      it(`${key} starts a reply or forward`, async () => {
        await longConversation();
        await press(key);
        await until(() => page.locator("section.inline-compose").count(), "the compose box");
        const label = (await page.locator("section.inline-compose").getAttribute("aria-label")) ?? "";
        if (!title.test(label)) throw new Error(`compose titled "${label}"`);
        await page.locator("section.inline-compose").getByRole("button", { name: "Discard draft" }).click();
      });
    }

    it("s stars it, l and v open the pickers, Esc after a picker goes back", async () => {
      await longConversation();
      // The star goes on the newest message in this folder, which may be folded away:
      // the command menu says which way it is for the whole conversation.
      const starred = async () => {
        await press("Control+k");
        await until(menuOpen, "the menu");
        const on = (await page.locator("[cmdk-item]", { hasText: "Remove star" }).count()) > 0;
        await press("Escape");
        await until(async () => !(await menuOpen()), "the menu to close");
        return on;
      };
      const before = await starred();
      await press("s");
      await until(async () => (await starred()) !== before, "the star");
      await press("s");
      await until(async () => (await starred()) === before, "no star");
      for (const k of ["l", "v"]) {
        await press(k);
        await until(pickerOpen, `the ${k} picker`);
        await press("Escape");
        await until(async () => !(await pickerOpen()), "the picker to close");
      }
      // Focus is back on the toolbar button, whose tooltip shows; Esc still goes back.
      await press("Escape");
      await until(() => /\/inbox$/.test(where()), "the list");
    });

    it("e archives and leaves, Shift+u marks unread and leaves", async () => {
      await longConversation();
      await press("e");
      await until(() => /\/inbox$/.test(where()), "the list");
      await press("z");
      await page.waitForTimeout(800);
      await longConversation();
      await press("Shift+U");
      await until(() => /\/inbox$/.test(where()), "the list");
    });

    it("keys still work after clicking into a message", async () => {
      await longConversation();
      await page.locator(".msg-frame").last().click({ position: { x: 20, y: 10 } });
      const at = await focusedMessage();
      await press("p");
      await until(async () => (await focusedMessage()) !== at, "p from inside the message");
      await page.locator(".msg-frame").last().click({ position: { x: 20, y: 10 } });
      await press("Control+k");
      await until(menuOpen, "the menu from inside the message");
      await page.keyboard.type("label as");
      await until(async () => /^Label as/.test((await page.locator("[cmdk-item][data-selected=true]").textContent()) ?? ""), "Label as… to be selected");
      await press("Enter");
      await until(pickerOpen, "the label picker, from the menu");
      await press("Escape");
    });
  });

  describe("anywhere", () => {
    beforeAll(shortcutsOn);
    it("c composes, Ctrl+Enter sends", async () => {
      await inbox();
      await press("c");
      const win = page.locator(".compose-dock section").last();
      await until(() => win.count(), "the compose window");
      await win.getByLabel(/^To/).first().fill(user);
      await win.getByLabel("Subject").fill("Sent with Ctrl+Enter");
      await win.locator("[contenteditable=true]").click();
      await page.keyboard.type("Hello");
      await press("Control+Enter");
      await until(async () => !(await page.locator(".compose-dock section").count()), "sending", 10_000);
    });

    it("/ goes to the search box, ? shows the shortcuts", async () => {
      await blur();
      await press("/");
      await until(() => page.evaluate(() => /search/i.test(document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.getAttribute("placeholder") ?? "")), "the search box");
      await press("Escape");
      await blur();
      await press("?");
      await until(() => page.getByRole("dialog", { name: "Keyboard shortcuts" }).count(), "the help panel");
      await press("Escape");
    });

    it("the search options close with Esc or a click outside, and search from their fields", async () => {
      await inbox();
      const options = page.getByRole("dialog", { name: "Search options" });
      const open = async () => {
        await page.getByRole("button", { name: "Show search options" }).click();
        await until(() => options.count(), "the search options");
        await listeningOutside();
      };
      const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName);
      await open();
      await press("Escape");
      await until(async () => !(await options.count()), "Esc to close the search options");
      // Radix hands the focus back a task after closing (a setTimeout in its FocusScope).
      await until(async () => (await focused()) === "Show search options", "the focus to go back to the button");
      await open();
      await page.mouse.click(120, 760); // the sidebar, below its folders
      await until(async () => !(await options.count()), "a click outside to close the search options");
      await open();
      await options.getByLabel("Subject").fill("hike");
      await press("Enter");
      await until(() => where() === "/u/0/search/subject%3Ahike", "the search");
      await until(async () => !(await options.count()), "the search options to close");
      // Focus isn't handed back to the button after a search, so keys go to the results.
      if ((await focused()) !== "BODY") throw new Error(`focus is on ${await focused()} after the search`);
    });

    it("g then i, s, t, d, a go to folders", async () => {
      for (const [k, re] of [["s", /\/starred$/], ["t", /\/sent$/], ["d", /\/drafts$/], ["a", /\/all$/], ["i", /\/inbox$/]] as const) {
        await blur();
        await press("g");
        await press(k);
        await until(() => re.test(where()), `g then ${k}`);
      }
    });
  });

  describe("in dark mode", () => {
    afterAll(() => page.emulateMedia({ colorScheme: null }));
    /** WCAG's contrast ratio of two computed `rgb()` colours. */
    const contrast = (a: string, b: string) => {
      const lum = (rgb: string) => {
        const [r, g, bl] = rgb.match(/\d+/g)!.slice(0, 3).map((v) => {
          const c = Number(v) / 255;
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
      };
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };

    it("a menu stands out from the list it opens over", async () => {
      // Shadows barely show on a dark page, so the menu's own colour has to differ (it's light).
      await page.emulateMedia({ colorScheme: "dark" });
      await inbox();
      await page.locator(".toolbar").getByRole("button", { name: "More" }).first().click();
      await until(pickerOpen, "the More menu");
      const [menu, list] = await page.evaluate(() => [".menu", ".main"].map((s) => getComputedStyle(document.querySelector(s)!).backgroundColor));
      await press("Escape");
      const ratio = contrast(menu, list);
      if (ratio < 1.2) throw new Error(`the menu (${menu}) is as dark as the list (${list}): contrast ${ratio.toFixed(2)}`);
    });
  });

  describe("a menu", () => {
    it("opens over the foot of its button, its first item just below the pointer, and the click that opened it chooses nothing", async () => {
      await inbox();
      const more = page.locator(".toolbar").getByRole("button", { name: "More" }).first();
      const button = (await more.boundingBox())!;
      const unread = await page.locator(".row.unread").count();
      if (!unread) throw new Error("no unread conversation, so Mark all as read can't be chosen");
      // Pressed at the button's foot, where the menu then lies: letting go there is still a click on the button.
      await page.mouse.click(button.x + button.width / 2, button.y + button.height - 1);
      await until(pickerOpen, "the More menu");
      await page.waitForTimeout(300);
      if (!(await page.locator(".menu[data-state=open]").count())) throw new Error("letting go of the click that opened the menu chose its first item");
      const menu = (await page.locator(".menu").boundingBox())!;
      const first = (await page.locator(".menu .menu-item").first().boundingBox())!;
      await press("Escape");
      if (await page.locator(".row.unread").count() !== unread) throw new Error("the click that opened the menu marked mail as read");
      const foot = button.y + button.height;
      const centre = { x: button.x + button.width / 2, y: button.y + button.height / 2 };
      if (!(menu.y < foot)) throw new Error(`the menu (top ${menu.y}) opens below its button (foot ${foot}), not over it`);
      if (first.y - centre.y > 20) throw new Error(`the first item is ${first.y - centre.y}px below the button's centre`);
      if (!(menu.x > button.x && menu.x < centre.x)) throw new Error(`the menu's edge (${menu.x}) isn't set in under the pointer (button ${button.x}–${centre.x})`);
    });

    it("chooses the item a press is dragged onto", async () => {
      await inbox();
      const chevron = (await page.getByRole("button", { name: "Select options" }).boundingBox())!;
      await page.mouse.move(chevron.x + chevron.width / 2, chevron.y + chevron.height / 2);
      await page.mouse.down();
      await until(pickerOpen, "the select menu");
      const all = (await page.locator(".menu .menu-item", { hasText: /^All$/ }).boundingBox())!;
      await page.mouse.move(all.x + all.width / 2, all.y + all.height / 2, { steps: 5 });
      await page.mouse.up();
      await until(async () => !(await pickerOpen()) && (await page.locator(".row.selected").count()) === (await page.locator(".row").count()), "every conversation to be selected");
      await page.getByRole("button", { name: "Select", exact: true }).click();
    });
  });

  describe("a button's tooltip", () => {
    const more = () => page.locator(".toolbar").getByRole("button", { name: "More" }).first();
    const tooltip = () => page.locator(".tooltip").count();

    it("doesn't show when its menu, closed by a click outside, gives the button back its focus", async () => {
      await inbox();
      await more().click();
      await until(pickerOpen, "the More menu");
      await listeningOutside();
      await page.mouse.click(700, 500);
      await until(async () => !(await pickerOpen()), "the menu to close");
      await page.waitForTimeout(800);
      if (await tooltip()) throw new Error("the tooltip showed after the menu closed");
    });

    it("still shows when the button is reached by keyboard", async () => {
      await inbox();
      await page.getByRole("button", { name: "Refresh" }).focus();
      await press("Tab");
      await until(tooltip, "the tooltip on More");
      await blur();
    });
  });

  describe("getting back in", () => {
    /** A page in a browser of its own, signed in to a mailbox of its own: a reset signs that one out everywhere. */
    const signedInElsewhere = async () => {
      const who = `kb-r-${crypto.randomBytes(4).toString("hex")}@example.test`;
      const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      await p.goto(`${base}/login`);
      await p.getByLabel("Email address").fill(who);
      await p.getByLabel("Password").fill("pass");
      await p.getByRole("button", { name: "Next" }).click();
      await p.waitForURL(/\/u\/0\/inbox/, { timeout: 20_000 });
      return { who, p };
    };
    const choosePassword = async (p: Page, email: string) => {
      await p.getByRole("heading", { name: "Choose a new password" }).waitFor();
      if (!(await p.getByText(`for ${email}`).count())) throw new Error(`the reset page doesn't name ${email}`);
      await p.getByLabel("New password", { exact: true }).fill("a fresh password 1");
      await p.getByLabel("Confirm new password").fill("a fresh password 1");
      await p.getByRole("button", { name: "Change password" }).click();
      await p.getByRole("heading", { name: "Password changed" }).waitFor();
    };

    it("makes backup codes in Settings, and one of them gets you a new password from the sign-in page", async () => {
      const { who, p } = await signedInElsewhere();
      try {
        await p.goto(`${base}/u/0/settings?tab=accounts`);
        await p.getByRole("button", { name: "Make backup codes" }).click();
        await p.getByLabel(`Password for ${who}`).fill("pass");
        await p.getByRole("button", { name: "Make codes" }).click();
        // allTextContents doesn't wait, and the codes appear only once the server answers.
        const shown = p.getByRole("list", { name: "Backup codes" }).locator("code");
        await shown.first().waitFor();
        const codes = await shown.allTextContents();
        if (codes.length !== 10 || !codes.every((c) => /^[0-9A-Z]{5}-[0-9A-Z]{5}$/.test(c))) throw new Error(`codes shown: ${JSON.stringify(codes)}`);
        await p.getByRole("button", { name: "I've saved them" }).click();
        await until(async () => (await p.getByText("10 of 10 left").count()) > 0, "the count of codes left");

        // Signed out, as someone who forgot the password: from the sign-in page.
        const out = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
        try {
          await out.goto(`${base}/login`);
          await out.getByLabel("Email address").fill(who);
          await out.getByRole("link", { name: "Forgot password?" }).click();
          await out.waitForURL(/\/forgot\?email=/);
          await out.getByRole("button", { name: "Next" }).click();
          await out.getByLabel("Code").fill("WRONG-CODE0");
          await out.getByRole("button", { name: "Next" }).click();
          await out.getByText("That code isn't right, or it has expired.").waitFor();
          await out.getByLabel("Code").fill(codes[0].toLowerCase());
          await out.getByRole("button", { name: "Next" }).click();
          await choosePassword(out, who);
        } finally {
          await out.context().close();
        }
        const done = backendRequests().filter((r) => r.action === "setPassword" && r.login === who);
        if (done.length !== 1 || done[0].reason !== "reset" || done[0].newPassword !== "a fresh password 1") throw new Error(`backend got ${JSON.stringify(done)}`);
        // The browser that made the codes was signed out by the reset.
        await p.reload();
        await p.waitForURL(/\/login/);
      } finally {
        await p.context().close();
      }
    });

    it("turns two-step sign-in on in Settings, then asks for a code at sign-in, or a backup code", async () => {
      const { hotp, stepAt } = await import("../server/twostep.ts");
      const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
      const keyBytes = (key: string) => {
        let bits = 0;
        let value = 0;
        const out: number[] = [];
        for (const c of key.replace(/\s+/g, "")) {
          value = (value << 5) | B32.indexOf(c);
          bits += 5;
          if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 255);
            bits -= 8;
          }
        }
        return Buffer.from(out);
      };
      const { who, p } = await signedInElsewhere();
      try {
        await p.goto(`${base}/u/0/settings?tab=accounts`);
        await p.getByRole("button", { name: "Turn on" }).click();
        await p.getByLabel(`Password for ${who}`).fill("pass");
        await p.getByRole("button", { name: "Next" }).click();
        const key = (await p.getByLabel("Setup key").innerText()).trim();
        await p.getByLabel("Code from your authenticator app").fill(hotp(keyBytes(key), stepAt(Date.now())));
        await p.getByRole("button", { name: "Turn on" }).click();
        const shown = p.getByRole("list", { name: "Backup codes" }).locator("code");
        await shown.first().waitFor();
        const codes = await shown.allTextContents();
        await p.getByRole("button", { name: "I've saved them" }).click();
        await p.getByText(/On since/).waitFor();

        const signIn = async () => {
          const out = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
          await out.goto(`${base}/login`);
          await out.getByLabel("Email address").fill(who);
          await out.getByLabel("Password").fill("pass");
          await out.getByRole("button", { name: "Next" }).click();
          await out.getByRole("heading", { name: "Two-step sign-in" }).waitFor();
          return out;
        };
        const out = await signIn();
        try {
          await out.getByLabel("Code from your authenticator app").fill("000000");
          await out.getByRole("button", { name: "Next" }).click();
          await out.getByText("That code isn't right.", { exact: false }).waitFor();
          await out.getByLabel("Code from your authenticator app").fill(hotp(keyBytes(key), stepAt(Date.now()) + 1));
          await out.getByRole("button", { name: "Next" }).click();
          await out.waitForURL(/\/u\/0\/inbox/);
        } finally {
          await out.context().close();
        }
        const withCode = await signIn();
        try {
          await withCode.getByRole("button", { name: "Use a backup code" }).click();
          await withCode.getByLabel("Backup code").fill(codes[0]);
          await withCode.getByRole("button", { name: "Next" }).click();
          await withCode.waitForURL(/\/u\/0\/inbox/);
        } finally {
          await withCode.context().close();
        }
      } finally {
        await p.context().close();
      }
    });

    it("lets an admin make a one-time reset link, which a person opens to choose their own password", async () => {
      const { who } = await signedInElsewhere();
      const { COMMAND_LINE, changeSettings } = await import("../server/instance.ts");
      await changeSettings({ ADMIN_ADDRESSES: user }, COMMAND_LINE);
      try {
        await page.goto(`${base}/u/0/admin`);
        await page.getByLabel("Mailbox to reset").fill(who);
        await page.getByRole("button", { name: "Make a link" }).click();
        const link = await page.getByLabel(`Reset link for ${who}`).inputValue();
        if (!new RegExp(`^${base}/reset#[A-Za-z0-9_-]{43}$`).test(link)) throw new Error(`link: ${link}`);
        const out = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
        try {
          await out.goto(link);
          await choosePassword(out, who);
          // The token left the address bar, and it works once.
          if (out.url() !== `${base}/reset`) throw new Error(`still in the address: ${out.url()}`);
          // Opened again (in a new tab: in the same one, only the #fragment would change).
          const again = await out.context().newPage();
          await again.goto(link);
          await again.getByRole("heading", { name: "This link doesn't work" }).waitFor();
        } finally {
          await out.context().close();
        }
        const done = backendRequests().filter((r) => r.action === "setPassword" && r.login === who);
        if (done.length !== 1 || done[0].reason !== "admin" || done[0].by !== user) throw new Error(`backend got ${JSON.stringify(done)}`);
      } finally {
        await changeSettings({ ADMIN_ADDRESSES: null }, COMMAND_LINE);
      }
    });

    it("lets an admin close a mailbox, which signs it out, and reopen it", async () => {
      const { who, p } = await signedInElsewhere();
      const { COMMAND_LINE, changeSettings } = await import("../server/instance.ts");
      await changeSettings({ ADMIN_ADDRESSES: user }, COMMAND_LINE);
      try {
        await page.goto(`${base}/u/0/admin`);
        // Not your own.
        await page.getByLabel("Mailbox to close or reopen").fill(user);
        await page.locator(".setting", { hasText: "Close or reopen" }).getByRole("button", { name: "Look up" }).click();
        await page.getByText("It's the mailbox you're signed in with").waitFor();

        await page.getByLabel("Mailbox to close or reopen").fill(who);
        await page.locator(".setting", { hasText: "Close or reopen" }).getByRole("button", { name: "Look up" }).click();
        await page.getByText(`${who} is open.`).waitFor();
        await page.getByRole("button", { name: "Close mailbox" }).click();
        const dialog = page.getByRole("dialog", { name: `Close ${who}?` });
        await dialog.getByRole("button", { name: "Close mailbox" }).click();
        await page.getByText(`${who} is closed:`).waitFor();
        await page.locator(".admin-changes").getByText(`Mailbox ${who}`).waitFor();
        const closes = backendRequests().filter((r) => r.action === "close" && r.login === who);
        if (closes.length !== 1 || closes[0].by !== user) throw new Error(`backend got ${JSON.stringify(closes)}`);

        // The browser that was signed in to it isn't any more.
        await p.reload();
        await p.waitForURL(/\/login/);

        await page.getByRole("button", { name: "Reopen mailbox" }).click();
        await page.getByText(`${who} is open.`).waitFor();
        if (!backendRequests().some((r) => r.action === "reopen" && r.login === who)) throw new Error("no reopen sent");
      } finally {
        await p.context().close();
        await changeSettings({ ADMIN_ADDRESSES: null }, COMMAND_LINE);
      }
    });
  });

  describe("the admin page", () => {
    it("is in the menu only in an admin's mailbox, acts as that mailbox, and adds links for everyone or admins", async () => {
      // A second mailbox, the admin, signed in beside the first, which isn't one.
      const other = `kb2-${crypto.randomBytes(4).toString("hex")}@example.test`;
      const { COMMAND_LINE, changeSettings } = await import("../server/instance.ts");
      await changeSettings({ ADMIN_ADDRESSES: other }, COMMAND_LINE);
      const post = (url: string, body: unknown) =>
        page.evaluate(
          async ([url, body]) => (await fetch(url as string, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json(),
          [url, body] as const,
        );
      try {
        await inbox();
        const added = await post("/api/auth/login", { email: other, password: "pass", add: true });
        if (added.index !== 1) throw new Error(`signed in as ${JSON.stringify(added)}`);
        const menuHasAdmin = async (a: number, email: string) => {
          await page.goto(`${base}/u/${a}/inbox`);
          await page.getByRole("button", { name: `Account: ${email}` }).click();
          await page.locator(".account-pop").waitFor();
          const has = (await page.locator(".account-pop", { hasText: "Admin settings" }).count()) > 0;
          await press("Escape");
          return has;
        };
        if (await menuHasAdmin(0, user)) throw new Error("Admin settings in the menu of a mailbox that isn't an admin");
        if (!(await menuHasAdmin(1, other))) throw new Error("no Admin settings in the admin's menu");

        await page.getByRole("button", { name: `Account: ${other}` }).click();
        await page.locator(".account-pop").getByText("Admin settings").click();
        await until(() => where() === "/u/1/admin", "the admin page, as the admin's mailbox");
        await until(() => page.getByText(`Signed in as ${other}`).count(), "the page to say which mailbox it acts as");
        // Links the admin adds: everyone's in every mailbox's apps menu, the admins' only in theirs.
        for (const [label, url, audience] of [["Help", "https://help.example.test/", "everyone"], ["Mail admin", "https://mail.example.test/admin", "admins"]]) {
          const form = page.locator(".links-add");
          await form.getByLabel("Link label").fill(label);
          await form.getByLabel("Link address").fill(url);
          await form.getByLabel("Shown to").selectOption(audience);
          await form.getByRole("button", { name: "Add" }).click();
          await until(() => page.locator(".links-table", { hasText: label }).count(), `the link "${label}" on the admin page`);
        }
        const appsLinks = async (a: number) => {
          await page.goto(`${base}/u/${a}/inbox`);
          await page.getByRole("button", { name: "Apps" }).click();
          await page.locator(".apps-links").waitFor();
          const labels = await page.locator(".apps-links a").allTextContents();
          await press("Escape");
          return labels.join(", ");
        };
        if ((await appsLinks(1)) !== "Help, Mail admin") throw new Error(`the admin's apps menu has ${await appsLinks(1)}`);
        if ((await appsLinks(0)) !== "Help") throw new Error(`another mailbox's apps menu has ${await appsLinks(0)}`);
        // /admin alone opens it as the admin signed in, not as the first mailbox.
        await page.goto(`${base}/admin`);
        await until(() => where() === "/u/1/admin", "/admin to open as the admin");
        // As the other mailbox, the page is closed, whoever else is signed in.
        await page.goto(`${base}/u/0/admin`);
        await until(() => page.getByText("This page is for admins").count(), "the page to refuse a mailbox that isn't an admin");
      } finally {
        await post("/api/auth/logout", { index: 1 }).catch(() => {});
        await changeSettings({ ADMIN_ADDRESSES: null, LINKS: null }, COMMAND_LINE);
        await inbox();
      }
    });
  });

  describe("sending as another address", () => {
    it("adds it, emails it a code, and offers it to write from once the code is entered", async () => {
      const alias = user.replace("@", "-alias@");
      await page.goto(`${base}/u/0/settings`);
      await page.getByRole("tab", { name: "Accounts" }).click();
      await page.getByRole("button", { name: "Add another address" }).click();
      await page.getByLabel("Address", { exact: true }).fill(alias);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.getByLabel(`Code sent to ${alias}`).waitFor({ timeout: T * 3 });
      // The code, from the address's own mailbox: the dev mail server delivers to it.
      const imap = new ImapFlow({ host: "127.0.0.1", port: 1143, secure: false, doSTARTTLS: false, auth: { user: alias, pass: "pass" }, logger: false });
      await imap.connect();
      let code = "";
      try {
        code = await until(async () => {
          const lock = await imap.getMailboxLock("INBOX");
          try {
            const found = await imap.search({ subject: "is your code to send as" });
            if (!found || !found.length) return "";
            const message = await imap.fetchOne(String(found.at(-1)), { envelope: true });
            return /^(\d{4}) (\d{4})/.exec((message && message.envelope?.subject) || "")?.slice(1).join("") ?? "";
          } finally {
            lock.release();
          }
        }, "the code to arrive", T * 3);
      } finally {
        await imap.logout().catch(() => {});
      }
      await page.getByLabel(`Code sent to ${alias}`).fill(code);
      await page.getByRole("button", { name: `Confirm ${alias}` }).click();
      await page.locator(".identity", { hasText: alias }).getByText("Confirmed.").waitFor({ timeout: T });
      await page.goto(`${base}/u/0/inbox`);
      await page.getByRole("button", { name: "Compose" }).first().click();
      await until(async () => (await page.getByLabel("From").locator("option").allTextContents()).some((o) => o.includes(alias)), "the address in the From list");
      await page.getByRole("button", { name: "Discard draft" }).click();
    });
  });

  describe("the calendar", () => {
    beforeAll(shortcutsOn);
    // A week far from today, so the clock doesn't move anything under the test. The page
    // shows times in the browser's zone, which the API is asked for too.
    const zone = () => page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    const listed = async () =>
      page.evaluate(async (z) => {
        const r = await fetch(`/api/u/0/calendar/events?from=2030-01-06&to=2030-01-14&zone=${encodeURIComponent(z)}`);
        return ((await r.json()).events as { id: number; title: string; start: string; end: string }[]).map((e) => ({ ...e, start: e.start.slice(11, 16), end: e.end.slice(11, 16) }));
      }, await zone());
    const planning = async () => (await listed()).find((e) => e.title === "Planning");
    const week = async () => {
      await page.goto(`${base}/u/0/calendar/week/2030-01-09`);
      await page.locator(".calendar-grid [role=columnheader][data-date='2030-01-09']").waitFor();
    };
    /** The middle of a slot: a day's column, a time's row (scrolled into view). */
    const slot = async (date: string, time: string) => {
      const row = page.locator(`.calendar-grid [data-time='${time}']`).last();
      await row.scrollIntoViewIfNeeded();
      const col = (await page.locator(`.calendar-grid [role=columnheader][data-date='${date}']`).boundingBox())!;
      const box = (await row.boundingBox())!;
      return { x: col.x + col.width / 2, y: box.y + box.height / 2, h: box.height };
    };
    const event = (title: string) => page.locator(".calendar-grid [role=button]", { hasText: title }).first();
    const undoToast = () => page.locator(".toast button.act", { hasText: "Undo" }).last();

    it("a click makes an event of the usual length, with a title typed in its card", async () => {
      await week();
      const at = await slot("2030-01-09", "09:00:00");
      await page.mouse.click(at.x, at.y);
      const card = page.locator(".event-card");
      await until(() => card.count(), "the new event's card");
      await page.keyboard.type("Planning");
      await press("Enter");
      await until(async () => (await planning())?.start, "the event to be saved");
      const e = (await planning())!;
      if (e.end !== "10:00" || !e.start.startsWith("09:")) throw new Error(`saved as ${e.start}–${e.end}`);
      await until(() => event("Planning").count(), "the event on the grid");
    });

    it("dragging moves it, and Undo puts it back", async () => {
      // An hour down, from just inside its top edge (in the snap where it starts), in steps
      // as a hand moves.
      const nine = await slot("2030-01-09", "09:00:00");
      const ten = await slot("2030-01-09", "10:00:00");
      const box = (await event("Planning").boundingBox())!;
      const [x, y] = [box.x + box.width / 2, box.y + 2];
      await page.mouse.move(x, y);
      await page.mouse.down();
      for (let i = 1; i <= 8; i++) await page.mouse.move(x, y + ((ten.y - nine.y) * i) / 8);
      await page.mouse.up();
      await until(async () => (await planning())?.start === "10:00", "the event to move an hour later");
      await undoToast().click();
      await until(async () => (await planning())?.start === "09:00", "Undo to put it back");
    });

    it("its card deletes it, and Undo brings it back", async () => {
      await week();
      await event("Planning").click();
      await until(() => page.locator(".event-card").count(), "the event's card");
      await page.getByRole("button", { name: "Delete event" }).click();
      await until(async () => !(await planning()), "the deletion");
      await undoToast().click();
      await until(async () => !!(await planning()), "Undo to bring it back");
    });

    it("d, w, m, a and x switch views, t goes to today, c makes an event", async () => {
      await week();
      await blur();
      for (const [k, view] of [["m", "month"], ["d", "day"], ["a", "schedule"], ["x", "4days"], ["w", "week"]] as const) {
        await press(k);
        await until(() => where().startsWith(`/u/0/calendar/${view}/`), `${k} for the ${view} view`);
      }
      await press("t");
      const today = await page.evaluate(() => new Date().toLocaleDateString("en-CA"));
      await until(() => where().endsWith(`/${today}`), "t for today");
      await press("c");
      await until(() => page.getByRole("dialog", { name: "New event" }).count(), "c for a new event");
      await press("Escape");
    });

    it("a weekly event from the editor's choices; one occurrence moved, then this and following deleted", async () => {
      const series = async () =>
        page.evaluate(async (z) => {
          const r = await fetch(`/api/u/0/calendar/events?from=2030-01-06&to=2030-01-27&zone=${encodeURIComponent(z)}`);
          return ((await r.json()).events as { title: string; start: string; occurrence: string }[]).filter((e) => e.title === "Weekly review").map((e) => e.start.slice(0, 16));
        }, await zone());
      await week();
      await page.locator(".compose-btn").first().click();
      const dialog = page.getByRole("dialog", { name: "New event" });
      await until(() => dialog.count(), "the editor");
      await dialog.getByLabel("Title").fill("Weekly review");
      await dialog.getByLabel("Start date").fill("2030-01-07");
      await dialog.getByLabel("Start time").fill("14:00");
      await dialog.locator("[aria-label=Repeats]").selectOption({ label: "Weekly on Monday" });
      await dialog.getByRole("button", { name: "Save" }).click();
      await until(async () => (await series()).length === 3, "three Mondays");
      const [, second] = await series();

      // Drag the second Monday an hour later, for this event only.
      await page.goto(`${base}/u/0/calendar/week/2030-01-14`);
      await page.locator(".calendar-grid [role=columnheader][data-date='2030-01-14']").waitFor();
      const two = await slot("2030-01-14", "14:00:00");
      const three = await slot("2030-01-14", "15:00:00");
      const box = (await event("Weekly review").boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 2);
      await page.mouse.down();
      for (let i = 1; i <= 8; i++) await page.mouse.move(box.x + box.width / 2, box.y + 2 + ((three.y - two.y) * i) / 8);
      await page.mouse.up();
      const ask = page.getByRole("dialog", { name: "Change repeating event" });
      await until(() => ask.count(), "the question of which events");
      await ask.getByRole("button", { name: "OK" }).click();
      await until(async () => (await series())[1] !== second, "the second Monday to move");
      const after = await series();
      if (after[0].slice(11) !== after[2].slice(11) || after[1].slice(11) === after[0].slice(11)) throw new Error(`moved: ${after.join(", ")}`);

      // Delete it and the ones after: only the first is left.
      await event("Weekly review").click();
      await page.getByRole("button", { name: "Delete event" }).click();
      const del = page.getByRole("dialog", { name: "Delete repeating event" });
      await until(() => del.count(), "the question, for deleting");
      await del.getByLabel("This and following events").check();
      await del.getByRole("button", { name: "OK" }).click();
      await until(async () => (await series()).length === 1, "only the first Monday left");
    });

    it("imports a calendar file into a new calendar, and exports it again", async () => {
      await week();
      await page.getByRole("button", { name: "Add a calendar" }).click();
      await page.getByRole("menuitem", { name: /Import from a file/ }).click();
      const dialog = page.getByRole("dialog", { name: "Import events" });
      await until(() => dialog.count(), "the import dialog");
      const ics = [
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "X-WR-CALNAME:Imported trip",
        "BEGIN:VEVENT", "UID:trip-1@test", "DTSTAMP:20291201T000000Z", "DTSTART;TZID=Europe/Paris:20300110T100000",
        "DTEND;TZID=Europe/Paris:20300110T120000", "SUMMARY:Louvre", "END:VEVENT", "END:VCALENDAR", "",
      ].join("\r\n");
      await dialog.locator("input[type=file]").setInputFiles({ name: "trip.ics", mimeType: "text/calendar", buffer: Buffer.from(ics) });
      await dialog.getByLabel("Into which calendar").selectOption("new");
      await dialog.getByRole("button", { name: "Import" }).click();
      await until(async () => !(await dialog.count()), "the import");
      await until(() => page.locator(".calendar-list").getByText("Imported trip").count(), "the new calendar in the list");
      await until(() => event("Louvre").count(), "the imported event on the grid");

      await page.locator(".calendar-list li", { hasText: "Imported trip" }).hover();
      await page.getByRole("button", { name: "Options for Imported trip" }).click();
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: /Export to a file/ }).click()]);
      const text = fs.readFileSync((await download.path())!, "utf8");
      if (!text.includes("SUMMARY:Louvre") || !text.includes("TZID:Europe/Paris") || download.suggestedFilename() !== "Imported trip.ics") {
        throw new Error(`exported ${download.suggestedFilename()}: ${text.slice(0, 200)}`);
      }
    });

    it("ticks a calendar off and on as fast as it's clicked, whatever order the server's answers come in", async () => {
      await week();
      // A slow network, as from another continent: each change reaches the server late, and
      // each copy of the list comes back late, so one fetched before a click lands after it
      // and mustn't put the tick back as it was. Hiding a calendar moves no event, so the
      // events aren't fetched again either.
      const late = (route: Route) => {
        if (route.request().method() === "GET") void route.fetch().then((r) => setTimeout(() => void route.fulfill({ response: r }).catch(() => {}), 300), () => {});
        else setTimeout(() => void route.continue().catch(() => {}), 300);
      };
      let refetched = 0;
      const counted = (route: Route) => {
        refetched++;
        return route.continue();
      };
      await page.route("**/calendar/calendars**", late);
      await page.route("**/calendar/events?*", counted);
      try {
        const box = page.locator(".calendar-list input[type=checkbox]").first();
        await page.evaluate(() => {
          const el = document.querySelector<HTMLInputElement>(".calendar-list input[type=checkbox]")!;
          const w = window as unknown as { ticks: boolean[]; asked: boolean[] };
          w.ticks = [];
          w.asked = [];
          el.addEventListener("click", () => w.asked.push(el.checked));
          const frame = () => {
            w.ticks.push(el.checked);
            requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        });
        for (let i = 0; i < 4; i++) {
          await box.click();
          await page.waitForTimeout(400);
        }
        await page.waitForTimeout(1500);
        const { ticks, asked } = await page.evaluate(() => {
          const w = window as unknown as { ticks: boolean[]; asked: boolean[] };
          return { ticks: w.ticks, asked: w.asked };
        });
        const changes = ticks.filter((t, i) => i > 0 && t !== ticks[i - 1]).length;
        if (changes !== asked.length || ticks.at(-1) !== asked.at(-1)) throw new Error(`${asked.length} clicks, the tick changed ${changes} times, ending ${ticks.at(-1)}`);
        if (refetched) throw new Error(`the events were fetched ${refetched} times`);
        const saved = await page.evaluate(async () => (await (await fetch("/api/u/0/calendar/calendars")).json()).calendars[0].visible);
        if (saved !== asked.at(-1)) throw new Error(`the server has it ${saved ? "shown" : "hidden"}`);
      } finally {
        await page.unroute("**/calendar/calendars**", late);
        await page.unroute("**/calendar/events?*", counted);
      }
    });

    it("an event made from an email links back to it, by its Message-ID", async () => {
      await inbox();
      await page.locator(".row").first().locator(".summary").click();
      await until(() => page.locator(".msg").count(), "the conversation");
      await page.locator(".msg-header").last().getByRole("button", { name: "More" }).click();
      await page.getByRole("menuitem", { name: "Create event" }).click();
      const dialog = page.getByRole("dialog", { name: "New event" });
      await until(() => dialog.count(), "the event editor");
      const title = await dialog.getByLabel("Title").inputValue();
      const description = await dialog.getByLabel("Description").inputValue();
      if (!title || !/rfc822msgid/.test(description)) throw new Error(`prefilled "${title}" / "${description}"`);
      await dialog.getByRole("button", { name: "Save" }).click();
      await until(async () => !(await dialog.count()), "the event to be saved");
      // The link in its description finds the message again.
      const link = description.match(/https?:\/\/\S+/)![0];
      await page.goto(link);
      await until(async () => (await rows()).length === 1, "the search for that message");
    });
  });

  describe("on a phone", () => {
    const W = 390;
    const H = 844;
    let desktop: Page;
    beforeAll(async () => {
      desktop = page;
      page = await (await browser.newContext({ viewport: { width: W, height: H }, isMobile: true, hasTouch: true })).newPage();
      await page.goto(`${base}/login`);
      await page.getByLabel("Email address").fill(user);
      await page.getByLabel("Password").fill("pass");
      await page.getByRole("button", { name: "Next" }).click();
      await page.waitForURL(/\/u\/0\/inbox/);
    });
    afterAll(async () => {
      await page.context().close();
      page = desktop;
    });
    /** A finger held on an element, longer than a tap. */
    const longPress = async (selector: string, nth: number) => {
      const box = (await page.locator(selector).nth(nth).boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
      await page.waitForTimeout(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
    };
    const selectedRows = () => page.locator(".row.selected").count();
    /** How far a box reaches past its width: the page under it scrolling sideways. */
    const sideways = (selector: string) => page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth);

    it("a long press selects, a tap then selects another rather than opening it, and with nothing selected a tap opens", async () => {
      await page.goto(`${base}/u/0/inbox`);
      await page.locator(".row").nth(1).waitFor();
      await longPress(".row .summary", 0);
      await until(async () => (await selectedRows()) === 1, "a long press to select the row");
      await page.locator(".row .summary").nth(1).tap();
      await until(async () => (await selectedRows()) === 2, "a tap to select a second row");
      if (where() !== "/u/0/inbox") throw new Error(`a tap while selecting went to ${where()}`);
      await page.getByRole("toolbar").getByRole("button", { name: "Archive" }).waitFor({ timeout: T });
      if ((await sideways(".toolbar")) > 1) throw new Error("the selection's toolbar is wider than the screen");
      await page.locator(".row .summary").nth(0).tap();
      await page.locator(".row .summary").nth(1).tap();
      await until(async () => (await selectedRows()) === 0, "taps to clear the selection");
      await page.locator(".row .row-pick").nth(1).tap();
      await until(async () => (await selectedRows()) === 1, "a tap on a row's picture to select it");
      if (where() !== "/u/0/inbox") throw new Error(`a tap on a row's picture went to ${where()}`);
      await page.locator(".row .row-pick").nth(1).tap();
      await until(async () => (await selectedRows()) === 0, "a second tap on the picture to clear it");
      await page.locator(".row .summary").nth(0).tap();
      await until(() => page.locator(".msg").count(), "a tap to open the conversation");
      if (await page.locator(".compose-fab").count()) throw new Error("the Compose button is over the conversation and its reply");
      if ((await sideways(".toolbar")) > 1) throw new Error("the conversation's toolbar is wider than the screen");
    });

    it("Settings is in the menu, and neither it nor Contacts is wider than the screen", async () => {
      await page.goto(`${base}/u/0/inbox`);
      await page.getByRole("button", { name: "Main menu" }).tap();
      await page.locator(".sidebar.open").getByRole("link", { name: "Settings" }).tap();
      await until(() => where() === "/u/0/settings", "the menu's Settings to open Settings");
      await page.goto(`${base}/u/0/contacts`);
      await page.locator(".compose-fab", { hasText: "Create contact" }).tap();
      await page.getByRole("dialog").waitFor({ timeout: T });
      await page.keyboard.press("Escape");
      const wide = await sideways(".contacts-list");
      if (wide > 1) throw new Error(`Contacts is ${wide}px wider than the screen`);
      for (const tab of ["General", "Accounts", "Labels", "Folders", "Filters", "Calendar"]) {
        await page.goto(`${base}/u/0/settings`);
        await page.getByRole("tab", { name: tab }).tap();
        await page.waitForTimeout(200);
        const over = await sideways(".settings");
        if (over > 1) throw new Error(`Settings > ${tab} is ${over}px wider than the screen`);
      }
      const { COMMAND_LINE, changeSettings } = await import("../server/instance.ts");
      await changeSettings({
        ADMIN_ADDRESSES: user,
        LINKS: [{ label: "Mail account settings", url: "https://mail.example.test/admin/user/settings/a-long-way-down", for: "everyone" }],
      }, COMMAND_LINE);
      try {
        await page.goto(`${base}/u/0/admin`);
        await page.locator(".links-table").waitFor({ timeout: T });
        const over = await sideways(".admin-main");
        if (over > 1) throw new Error(`the admin page is ${over}px wider than the screen`);
      } finally {
        await changeSettings({ ADMIN_ADDRESSES: null, LINKS: null }, COMMAND_LINE);
      }
    });

    it("an event's card opens on the screen, and a tap on a time opens the editor at that time", async () => {
      const zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      await page.goto(`${base}/u/0/inbox`);
      await page.evaluate(async (zone) => {
        const { calendars } = await (await fetch("/api/u/0/calendar/calendars")).json();
        const body = {
          calendarId: calendars.find((c: { primary: boolean }) => c.primary).id, title: "Lunch on the phone", allDay: false,
          start: "2030-02-06T12:00", end: "2030-02-06T13:00", zone, endZone: null, location: "", description: "", busy: true,
          color: null, video: null, repeat: null, reminders: [], notify: false,
        };
        const r = await fetch(`/api/u/0/calendar/events?zone=${encodeURIComponent(zone)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error(await r.text());
      }, zone);
      await page.goto(`${base}/u/0/calendar/day/2030-02-06`);
      const lunch = page.locator(".calendar-grid [role=button]", { hasText: "Lunch on the phone" }).first();
      await lunch.waitFor({ timeout: T });
      await lunch.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await lunch.tap();
      const card = page.locator(".event-card");
      await until(() => card.count(), "the event's card");
      await page.waitForTimeout(300);
      const box = (await card.boundingBox())!;
      if (box.x < 0 || box.y < 0 || box.x + box.width > W || box.y + box.height > H) throw new Error(`the card is at ${JSON.stringify(box)}, off a ${W}×${H} screen`);
      await card.getByRole("button", { name: "Close" }).tap();
      await until(async () => !(await card.count()), "the card to close");

      const row = page.locator(".calendar-grid [data-time='09:00:00']").last();
      await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const at = (await row.boundingBox())!;
      await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
      const dialog = page.getByRole("dialog", { name: "New event" });
      await until(() => dialog.count(), "a tap on 09:00 to open the editor");
      const times = await dialog.locator("input[type=time]").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
      if (times[0] !== "09:00") throw new Error(`the editor opened at ${times.join("–")}`);
      if (await page.locator(".event-card").count()) throw new Error("a card opened as well as the editor");
      await dialog.getByRole("button", { name: "Cancel" }).tap();
    });
  });

  describe("a message's frame", () => {
    // A message laid out to the frame's own height: the usual email reset (html and body at
    // height:100%), a table at height=100%, all in a block at least 100vh tall. Its frame
    // used to grow 2px every frame, forever, a page of white getting longer. And its quote,
    // opened and closed: the frame never shrank back.
    const subject = `Frame height ${crypto.randomBytes(3).toString("hex")}`;
    const frame = () => page.locator(".msg-frame").last();
    const height = () => frame().evaluate((f) => f.getBoundingClientRect().height);
    /** How far the message runs past its frame, which would scroll inside it. */
    const overflow = () => frame().evaluate((f) => {
      const root = (f as HTMLIFrameElement).contentDocument!.documentElement;
      return root.scrollHeight - root.clientHeight;
    });
    const settled = async () => {
      let last = -1;
      return until(async () => {
        const now = await height();
        const same = now === last;
        last = now;
        return same ? now : 0;
      }, "the frame to stop changing height");
    };

    beforeAll(async () => {
      const html = `<!doctype html><html><head><style>html,body{margin:0 auto!important;padding:0!important;height:100%!important;width:100%!important}</style></head>
<body><div style="min-height:100vh"><table width="100%" height="100%"><tr><td><p>Our news this month, in one short paragraph.</p></td></tr></table>
<div class="gmail_quote"><blockquote>${"<p>The message this one answers, quoted.</p>".repeat(20)}</blockquote></div></div></body></html>`;
      const imap = new ImapFlow({ host: "127.0.0.1", port: 1143, secure: false, doSTARTTLS: false, auth: { user, pass: "pass" }, logger: false });
      await imap.connect();
      try {
        await imap.append("INBOX", [
          "From: Newsletter <news@example.test>", `To: ${user}`, `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`,
          `Message-ID: <${crypto.randomUUID()}@example.test>`, "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "", html,
        ].join("\r\n"));
      } finally {
        await imap.logout().catch(() => {});
      }
      await inbox();
      const row = page.locator(".row", { hasText: subject });
      await until(() => row.count(), "the message to arrive", T * 3);
      await row.locator(".summary").click();
      await until(() => page.locator(".msg-frame").count(), "the message");
    });

    it("is as tall as a message laid out to the frame's height, and stops there", async () => {
      const first = await settled();
      await page.waitForTimeout(1000);
      const later = await height();
      if (later !== first) throw new Error(`the frame went from ${first}px to ${later}px a second later`);
      if (first > 300) throw new Error(`the frame is ${first}px tall for two short paragraphs`);
      const over = await overflow();
      if (over > 0) throw new Error(`the message runs ${over}px past its frame`);
    });

    it("grows when the quote opens and shrinks back when it closes", async () => {
      const closed = await settled();
      const dots = frame().contentFrame().locator("summary");
      await dots.click();
      await until(async () => (await height()) !== closed, "the frame to grow");
      const open = await settled();
      if (open < closed + 200) throw new Error(`the frame went from ${closed}px to only ${open}px with the quote open`);
      await dots.click();
      await until(async () => (await height()) !== open, "the frame to shrink");
      const again = await settled();
      if (again !== closed) throw new Error(`the frame is ${again}px with the quote closed again, was ${closed}px`);
    });
  });
});
