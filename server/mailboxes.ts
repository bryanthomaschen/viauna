// Closing and reopening mailboxes, from the admin page (design/mailbox-administration.md).
//
// The mail server does the closing, asked through MAILBOX_ADMIN: from then on it refuses
// new mail to the mailbox while the sender is still connected, so the sender's own server
// tells them, and refuses its sign-ins, here and in mail apps. Its mail is kept. Viauna
// keeps no list of closed mailboxes: it asks the mail server each time, so a mailbox
// closed or reopened in the mail server's own pages shows here as it is.
//
// What closing ends in Viauna itself: every session signed in to the mailbox (and its
// sync), reset links and recoveries waiting for it, and its browsers' notifications.
// Reopening brings back none of those: its owner signs in again.
import type { AccountInfo } from "./imap/runtime.ts";
import { type ChangeRecord, recentChanges } from "./instance.ts";
import { log } from "./log.ts";
import { canClose, mailboxStatus, setMailboxOpen } from "./password.ts";
import { RecoveryError, adminTarget, ownAccountIds, signOutEverywhere } from "./recovery.ts";
import { state } from "./state/db.ts";

const NOT_HERE = "Mailboxes can't be closed here: set MAILBOX_ADMIN to a command or webhook that can.";

export interface MailboxInfo {
  email: string;
  exists: boolean;
  open: boolean;
  /** The mailbox the admin is signed in with, which they can't close from here. */
  yours: boolean;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether the mail server has the mailbox, and whether it's open. */
export async function lookUpMailbox(admin: AccountInfo, input: { address?: unknown }): Promise<MailboxInfo> {
  if (!(await canClose())) throw new RecoveryError(NOT_HERE, 400);
  const target = await adminTarget(input.address);
  const answer = await mailboxStatus(target);
  if (!answer) throw new RecoveryError(NOT_HERE, 400);
  if (!answer.ok) throw new RecoveryError(answer.error, 502);
  return { email: target.email, ...answer.status, yours: same(target.login, admin.login) };
}

/** Closes or reopens it on the mail server; recorded in Recent changes. */
export async function setOpen(admin: AccountInfo, input: { address?: unknown }, open: boolean): Promise<{ mailbox: MailboxInfo; changes: ChangeRecord[] }> {
  if (!(await canClose())) throw new RecoveryError(NOT_HERE, 400);
  const target = await adminTarget(input.address);
  if (!open && same(target.login, admin.login)) {
    throw new RecoveryError("You can't close the mailbox you're signed in with. Another admin can, or the mail server's own pages.");
  }
  const result = await setMailboxOpen({ login: target.login, email: target.email, by: admin.login }, open);
  if (!result.ok) throw new RecoveryError(result.error, 502);

  let signedOut = 0;
  if (!open) {
    signedOut = await signOutEverywhere(target.login);
    await state().updateTable("password_resets").set({ used_at: Date.now() }).where("login", "=", target.login).where("used_at", "is", null).execute();
    const ids = await ownAccountIds(target.login);
    if (ids.length) await state().deleteFrom("push_subscriptions").where("account_id", "in", ids).execute();
  }
  await state()
    .insertInto("admin_log")
    .values({
      at: Date.now(),
      actor: admin.login,
      setting: `Mailbox ${target.address}`,
      old_value: JSON.stringify(open ? "Closed" : "Open"),
      new_value: JSON.stringify(open ? "Open" : "Closed"),
    })
    .execute();
  log.info(open ? "mailbox reopened" : "mailbox closed", { by: admin.login, ...(open ? {} : { signedOut }) });
  return { mailbox: { email: target.email, exists: true, open, yours: same(target.login, admin.login) }, changes: await recentChanges() };
}
