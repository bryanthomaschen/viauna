// The admin page: settings for the whole server, changed without a restart. It acts as
// the account in its address (/u/1/admin), and the server checks on every request that
// that account is an admin. A setting given in the
// environment shows here but can only be changed there; each says where its value
// comes from, and the page ends with what changed recently and who changed it.
import * as Tooltip from "@radix-ui/react-tooltip";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Lock, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ui } from "../lib/account";
import { ApiError, api } from "../lib/api";
import { refreshSettings, useConfig } from "../lib/config";
import { useLiveUpdates } from "../lib/live";
import { longDate } from "../lib/format";
import { navigate } from "../lib/router";
import { toast } from "../lib/store";
import type { AdminChange, AdminData, AdminSetting, IconInfo, Link, MailboxInfo, ServerFacts, SessionAccount, SettingValue } from "../lib/types";
import { Dialogs, IconButton, PROJECT_URL, Toasts, iconSrc } from "./common";

type Save = (patch: Record<string, SettingValue | null>) => Promise<boolean>;

const noThread = () => {};

export function AdminPage({ account, accounts, appName }: { account: number; accounts: SessionAccount[]; appName: string }) {
  const query = useQuery({ queryKey: ["admin", account], queryFn: () => api.admin(account), retry: false });
  const config = useConfig().data;
  // Changes made elsewhere (another admin, the command line) show up here too.
  useLiveUpdates(useQueryClient(), accounts.length, noThread);
  useEffect(() => {
    document.title = `Admin - ${appName}`;
  }, [appName]);
  const err = query.error instanceof ApiError ? query.error : null;
  return (
    <Tooltip.Provider>
      <div className="admin-page">
        <header className="admin-bar">
          <IconButton label="Back to mail" onClick={() => navigate(`/u/${account}/inbox`)}><ArrowLeft size={22} /></IconButton>
          <div className="brand">
            <img className="app-icon" src={iconSrc(config)} alt="" />
            <span>{appName} <b>Admin</b></span>
          </div>
          {query.data && <div className="who">Signed in as {query.data.you}</div>}
        </header>
        <main className="admin-main">
          {query.isPending ? (
            <div className="empty"><div className="spinner lg" /></div>
          ) : err?.status === 403 && err.needsTwoStep ? (
            <NeedsTwoStep account={account} message={err.message} />
          ) : err?.status === 403 ? (
            <NotAdmin account={account} email={accounts[account]?.email ?? "you@example.com"} />
          ) : query.error ? (
            <div className="empty">
              <h3>The admin page didn't load</h3>
              <p>{query.error.message}</p>
              {err?.reauth ? (
                <button type="button" className="btn btn-primary" onClick={() => (location.href = "/login")}>Sign in again</button>
              ) : (
                <button type="button" className="btn btn-outline" onClick={() => void query.refetch()}>Try again</button>
              )}
            </div>
          ) : (
            <AdminSettings account={account} data={query.data} />
          )}
        </main>
        <Toasts />
        <Dialogs />
      </div>
    </Tooltip.Provider>
  );
}

function NotAdmin({ account, email }: { account: number; email: string }) {
  return (
    <div className="empty">
      <ShieldCheck size={48} />
      <h3>This page is for admins</h3>
      <p style={{ maxWidth: 520 }}>
        An admin can add <b>{email}</b> here, or someone with access to the server can run <code>viauna admin add {email}</code>.
      </p>
      <button type="button" className="btn btn-outline" onClick={() => navigate(`/u/${account}/inbox`)}>Back to mail</button>
    </div>
  );
}

/** TWO_STEP=admins (or everyone), and this admin hasn't set it up yet. */
function NeedsTwoStep({ account, message }: { account: number; message: string }) {
  return (
    <div className="empty">
      <ShieldCheck size={48} />
      <h3>Set up two-step sign-in first</h3>
      <p style={{ maxWidth: 520 }}>{message}</p>
      <button type="button" className="btn btn-primary" onClick={() => navigate(`/u/${account}/settings?tab=accounts`)}>Open Settings</button>
    </div>
  );
}

function useSave(account: number): Save {
  const client = useQueryClient();
  return async (patch) => {
    try {
      const r = await api.saveAdmin(account, patch);
      client.setQueryData<AdminData>(["admin", account], (d) => d && { ...d, settings: r.settings, changes: r.changes });
      // Everything else the page shows from settings, in this tab too.
      refreshSettings(client);
      toast(r.changed.length ? "Saved. It applies now." : "That's already the setting.");
      return true;
    } catch (err) {
      toast((err as Error).message, { error: true });
      return false;
    }
  };
}

/** A value as the command line and the record of changes show it. */
export function show(value: SettingValue | null, unit?: string): string {
  if (value === null) return "the default";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (typeof value === "number") return unit ? `${value.toLocaleString()} ${unit}` : value.toLocaleString();
  if (Array.isArray(value)) {
    if (!value.length) return "None";
    return value.map((v) => (typeof v === "string" ? v : `${v.label}${v.for === "admins" ? " (admins)" : ""}`)).join(", ");
  }
  return value === "" ? "None" : value;
}

/**
 * A one-time link for someone locked out with no recovery set up (server/recovery.ts):
 * they choose their own password, which the admin never sees.
 */
function ResetLink({ account, data }: { account: number; data: AdminData }) {
  const client = useQueryClient();
  const [address, setAddress] = useState("");
  const [link, setLink] = useState<{ url: string; email: string; expiresAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!data.resets) {
    return (
      <div className="setting" style={{ gridTemplateColumns: "1fr" }}>
        <p className="setting-note" style={{ margin: 0 }}>
          Needs a command, webhook or directory that can reset passwords: see Changing and resetting passwords, above.
        </p>
      </div>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api.resetLink(account, address);
      setLink({ url: `${location.origin}${r.path}`, email: r.email, expiresAt: r.expiresAt });
      setAddress("");
      client.setQueryData<AdminData>(["admin", account], (d) => d && { ...d, changes: r.changes });
    } catch (err) {
      toast((err as Error).message, { error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="setting">
      <div className="name">
        Reset link
        <small>For someone locked out with no recovery set up. They open it, choose a new password, and every browser signed in to the mailbox is signed out. You never see the password.</small>
      </div>
      <div className="options reset-link">
        <form className="identity-act" onSubmit={(e) => void submit(e)}>
          <input className="text-input" type="email" aria-label="Mailbox to reset" placeholder="ann@example.com" value={address} onChange={(e) => setAddress(e.target.value)} />
          <button type="submit" className="btn btn-primary" disabled={busy || !address.trim()}>Make a link</button>
        </form>
        {link && (
          <div className="reset-link-made" role="status">
            <div>For <b>{link.email}</b>, until {longDate(link.expiresAt)}. It works once.</div>
            <div className="identity-act">
              <input className="text-input" readOnly aria-label={`Reset link for ${link.email}`} value={link.url} onFocus={(e) => e.target.select()} />
              <button type="button" className="btn btn-outline" onClick={() => void navigator.clipboard.writeText(link.url).then(() => toast("Link copied."))}>Copy</button>
            </div>
            <small>Hand it over yourself, in person, by phone or in a chat: not by email to the mailbox that's locked. Anyone who has it can set the password.</small>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Closing a mailbox nobody uses any more, and reopening it (server/mailboxes.ts): the mail
 * server refuses its new mail and its sign-ins, and keeps its mail.
 */
function CloseMailbox({ account, data }: { account: number; data: AdminData }) {
  const client = useQueryClient();
  const [address, setAddress] = useState("");
  const [found, setFound] = useState<MailboxInfo | null>(null);
  const [busy, setBusy] = useState(false);
  if (!data.closes) {
    return (
      <div className="setting" style={{ gridTemplateColumns: "1fr" }}>
        <p className="setting-note" style={{ margin: 0 }}>
          Closing a mailbox needs a command or webhook that can: see Closing mailboxes in the docs.
        </p>
      </div>
    );
  }
  const lookUp = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      setFound(await api.mailbox(account, address));
    } catch (err) {
      setFound(null);
      toast((err as Error).message, { error: true });
    } finally {
      setBusy(false);
    }
  };
  const setOpen = async (email: string, open: boolean) => {
    const r = await api.setMailboxOpen(account, email, open);
    setFound(r.mailbox);
    client.setQueryData<AdminData>(["admin", account], (d) => d && { ...d, changes: r.changes });
    toast(open ? `${email} is open again.` : `${email} is closed.`);
  };
  const close = (email: string) =>
    ui.set((s) => ({
      ...s,
      confirm: {
        title: `Close ${email}?`,
        body:
          "New mail to it will be refused, and the sender told. Nobody can sign in to it, here or in a mail app, and every browser signed in to it is signed out now. Its mail is kept, and you can reopen it at any time.",
        action: "Close mailbox",
        run: () => setOpen(email, false),
      },
    }));
  const reopen = async (email: string) => {
    setBusy(true);
    try {
      await setOpen(email, true);
    } catch (err) {
      toast((err as Error).message, { error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="setting">
      <div className="name">
        Close or reopen
        <small>For a mailbox nobody uses any more. Its mail is kept, but new mail to it is refused and nobody can sign in to it. Reopening undoes that.</small>
      </div>
      <div className="options reset-link">
        <form className="identity-act" onSubmit={(e) => void lookUp(e)}>
          <input
            className="text-input"
            type="email"
            aria-label="Mailbox to close or reopen"
            placeholder="ann@example.com"
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setFound(null);
            }}
          />
          <button type="submit" className="btn btn-outline" disabled={busy || !address.trim()}>Look up</button>
        </form>
        {found && (
          <div className="reset-link-made" role="status">
            {!found.exists ? (
              <div>There's no mailbox <b>{found.email}</b> on the mail server.</div>
            ) : found.open ? (
              <div className="identity-act">
                <span><b>{found.email}</b> is open.</span>
                {found.yours ? (
                  <small>It's the mailbox you're signed in with, so you can't close it here.</small>
                ) : (
                  <button type="button" className="btn btn-outline" disabled={busy} onClick={() => close(found.email)}>Close mailbox</button>
                )}
              </div>
            ) : (
              <div className="identity-act">
                <span><b>{found.email}</b> is closed: its mail is kept, new mail is refused, and nobody can sign in.</span>
                <button type="button" className="btn btn-outline" disabled={busy} onClick={() => void reopen(found.email)}>Reopen mailbox</button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Two-step sign-in, for someone who lost their phone and their backup codes
 * (server/twostep.ts): turned off, they sign in with the password alone, or set it up
 * again where it's required. They're emailed, and it's recorded.
 */
function TwoStepOff({ account }: { account: number }) {
  const client = useQueryClient();
  const [address, setAddress] = useState("");
  const [found, setFound] = useState<{ email: string; on: boolean; since: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const lookUp = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      setFound(await api.adminTwoStep(account, address));
    } catch (err) {
      setFound(null);
      toast((err as Error).message, { error: true });
    } finally {
      setBusy(false);
    }
  };
  const turnOff = (email: string) =>
    ui.set((s) => ({
      ...s,
      confirm: {
        title: `Turn off two-step sign-in for ${email}?`,
        body: "They'll sign in with their password alone, or set up an authenticator app again where this server requires it. They and their recovery address are emailed. Do this only once you're sure it's them asking.",
        action: "Turn off",
        run: async () => {
          const r = await api.adminTwoStepOff(account, email);
          setFound(r);
          client.setQueryData<AdminData>(["admin", account], (d) => d && { ...d, changes: r.changes });
          toast(`Two-step sign-in is off for ${email}.`);
        },
      },
    }));
  return (
    <div className="setting">
      <div className="name">
        Two-step sign-in
        <small>For someone who lost their phone and their backup codes: turn it off, and they sign in with their password.</small>
      </div>
      <div className="options reset-link">
        <form className="identity-act" onSubmit={(e) => void lookUp(e)}>
          <input
            className="text-input"
            type="email"
            aria-label="Mailbox for two-step sign-in"
            placeholder="ann@example.com"
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setFound(null);
            }}
          />
          <button type="submit" className="btn btn-outline" disabled={busy || !address.trim()}>Look up</button>
        </form>
        {found && (
          <div className="reset-link-made" role="status">
            {found.on ? (
              <div className="identity-act">
                <span><b>{found.email}</b> has two-step sign-in on, since {longDate(found.since!)}.</span>
                <button type="button" className="btn btn-outline" onClick={() => turnOff(found.email)}>Turn off</button>
              </div>
            ) : (
              <div><b>{found.email}</b> doesn't have two-step sign-in on.</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function AdminSettings({ account, data }: { account: number; data: AdminData }) {
  const save = useSave(account);
  const sections = [...new Set(data.settings.map((s) => s.section))];
  return (
    <>
      {sections.map((section) => (
        <section key={section}>
          <h2>{section}</h2>
          {data.settings.filter((s) => s.section === section).map((s) => (
            <SettingRow key={s.key} s={s} save={save} data={data} />
          ))}
          {section === "Appearance" && <IconSetting account={account} data={data} />}
        </section>
      ))}
      <section>
        <h2>Mailboxes</h2>
        <ResetLink account={account} data={data} />
        <CloseMailbox account={account} data={data} />
        <TwoStepOff account={account} />
      </section>
      <section>
        <h2>This server</h2>
        <Facts server={data.server} />
      </section>
      <section>
        <h2>Recent changes</h2>
        <Changes data={data} />
      </section>
    </>
  );
}

/** Appearance > Icon: the server's own picture in place of Viauna's, a square PNG (branding.ts on the server). */
function IconSetting({ account, data }: { account: number; data: AdminData }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const icon = data.icon;
  const run = async (action: () => Promise<{ icon: IconInfo | null; changes: AdminChange[] }>, done: string) => {
    setBusy(true);
    try {
      const r = await action();
      client.setQueryData<AdminData>(["admin", account], (d) => d && { ...d, icon: r.icon, changes: r.changes });
      refreshSettings(client);
      toast(done);
    } catch (err) {
      toast((err as Error).message, { error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="setting">
      <div className="name">
        Icon
        <small>Shown beside the name, in the browser's tab, on notifications and on a phone's home screen. A square PNG, at most 1 MB: 512×512 pixels is best.</small>
      </div>
      <div className="options">
        <div className="admin-icon">
          <img src={icon ? `/icon?v=${icon.hash.slice(0, 16)}` : "/icon"} alt="" width={64} height={64} />
          <div className="setting-source">
            {icon ? `Your own, ${icon.width}×${icon.height} pixels, set by ${icon.updatedBy} on ${longDate(icon.updatedAt)}.` : "Viauna's own."}
          </div>
        </div>
        <div className="recovery-buttons">
          <label className={`btn btn-outline${busy ? " disabled" : ""}`}>
            {icon ? "Upload another" : "Upload a PNG"}
            <input type="file" accept="image/png" hidden disabled={busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void run(() => api.setIcon(account, file), "Icon saved. Pages show it as they next load.");
              }} />
          </label>
          {icon && (
            <button type="button" className="btn btn-text" disabled={busy} onClick={() => void run(() => api.resetIcon(account), "Viauna's icon is back.")}>
              Use Viauna's
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function SettingRow({ s, save, data }: { s: AdminSetting; save: Save; data: AdminData }) {
  const locked = s.source === "environment";
  return (
    <div className="setting">
      <div className="name">
        {s.label}
        <small>{s.help}</small>
      </div>
      <div className="options">
        {s.type === "list" ? (
          <ListControl s={s} save={save} locked={locked} you={data.you} imap={data.server.imap} />
        ) : s.type === "links" ? (
          <LinksControl s={s} save={save} locked={locked} />
        ) : s.type === "choice" ? (
          <ChoiceControl s={s} save={save} locked={locked} server={data.server} />
        ) : s.type === "boolean" ? (
          <BooleanControl s={s} save={save} locked={locked} />
        ) : (
          <TextControl s={s} save={save} locked={locked} />
        )}
        <Source s={s} save={save} />
      </div>
    </div>
  );
}

function Source({ s, save }: { s: AdminSetting; save: Save }) {
  if (s.source === "environment") {
    return (
      <div className="setting-source">
        <Lock size={14} /> Set by <code>{s.env}</code> in the environment, so it can only be changed there.
      </div>
    );
  }
  if (s.source === "changed") {
    return (
      <div className="setting-source">
        Changed by {s.updatedBy} on {longDate(s.updatedAt!)}.
        {s.key !== "admins" && (
          <button type="button" className="btn btn-text" onClick={() => void save({ [s.key]: null })}>
            Reset to the default ({show(s.default, s.unit)})
          </button>
        )}
      </div>
    );
  }
  return <div className="setting-source">The default. Also settable as <code>{s.env}</code> in the environment.</div>;
}

function TextControl({ s, save, locked }: { s: AdminSetting; save: Save; locked: boolean }) {
  const current = String(s.value);
  const [draft, setDraft] = useState(current);
  useEffect(() => setDraft(current), [current]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save({ [s.key]: s.type === "integer" ? Number(draft) : draft });
  };
  return (
    <form className="inline-field" onSubmit={submit}>
      <input
        className="text-input"
        type={s.type === "integer" ? "number" : "text"}
        inputMode={s.type === "integer" ? "numeric" : undefined}
        min={s.min}
        max={s.max}
        style={{ maxWidth: s.type === "integer" ? 160 : 480 }}
        value={draft}
        disabled={locked}
        aria-label={s.label}
        onChange={(e) => setDraft(e.target.value)}
      />
      {s.unit && <span>{s.unit}</span>}
      {!locked && <button type="submit" className="btn btn-primary" disabled={draft.trim() === current}>Save</button>}
    </form>
  );
}

/** The value just chosen, shown at once, until the server has answered. */
function usePending<T>(save: Save, key: string) {
  const [pending, setPending] = useState<T | null>(null);
  const choose = (value: T) => {
    setPending(value);
    void save({ [key]: value as SettingValue }).finally(() => setPending(null));
  };
  return [pending, choose] as const;
}

function BooleanControl({ s, save, locked }: { s: AdminSetting; save: Save; locked: boolean }) {
  const [pending, choose] = usePending<boolean>(save, s.key);
  return (
    <label>
      <input type="checkbox" checked={pending ?? (s.value as boolean)} disabled={locked || pending !== null} onChange={(e) => choose(e.target.checked)} /> On
    </label>
  );
}

function ChoiceControl({ s, save, locked, server }: { s: AdminSetting; save: Save; locked: boolean; server: ServerFacts }) {
  const [pending, choose] = usePending<string>(save, s.key);
  const current = pending ?? s.value;
  // Where each goes is set only in the environment; until it is, it can't be chosen.
  const needs: Record<string, string | null> = {
    link: server.mailboxAdminUrl ? null : "MAILBOX_ADMIN_URL",
    command: server.mailboxAdminCommand ? null : "MAILBOX_ADMIN_COMMAND",
    webhook: server.mailboxAdminWebhook ? null : "MAILBOX_ADMIN_WEBHOOK",
    ldap: server.mailboxAdminLdap ? null : "MAILBOX_ADMIN_LDAP_URL",
  };
  return (
    <>
      {s.choices!.map((c) => {
        const missing = needs[c.value] ?? null;
        return (
          <label key={c.value}>
            <input type="radio" name={s.key} checked={current === c.value} disabled={locked || pending !== null || (!!missing && s.value !== c.value)}
              onChange={() => choose(c.value)} />
            {c.label}
            {missing && <span className="setting-note">needs <code>{missing}</code> in the environment</span>}
          </label>
        );
      })}
    </>
  );
}

/** The apps menu's links: each with its label, its address and who sees it. */
function LinksControl({ s, save, locked }: { s: AdminSetting; save: Save; locked: boolean }) {
  const links = s.value as Link[];
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [audience, setAudience] = useState<Link["for"]>("everyone");
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (await save({ [s.key]: [...links, { label, url, for: audience }] })) {
      setLabel("");
      setUrl("");
    }
  };
  return (
    <>
      {links.length > 0 ? (
        <table className="links-table">
          <tbody>
            {links.map((l, i) => (
              <tr key={`${i}${l.url}`}>
                <td>{l.label}</td>
                <td className="links-url"><a href={l.url} target="_blank" rel="noopener noreferrer">{l.url}</a></td>
                <td>{l.for === "admins" ? "Admins only" : "Everyone"}</td>
                <td style={{ textAlign: "right", width: 48 }}>
                  {!locked && (
                    <IconButton label={`Remove ${l.label}`} onClick={() => void save({ [s.key]: links.filter((_, j) => j !== i) })}>
                      <Trash2 size={18} />
                    </IconButton>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div style={{ color: "var(--text-3)" }}>None.</div>
      )}
      {!locked && (
        <form className="inline-field links-add" onSubmit={(e) => void add(e)}>
          <input className="text-input" aria-label="Link label" placeholder="Label" maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} />
          <input className="text-input" type="url" aria-label="Link address" placeholder="https://…" value={url} onChange={(e) => setUrl(e.target.value)} />
          <select className="text-input" aria-label="Shown to" value={audience} onChange={(e) => setAudience(e.target.value as Link["for"])}>
            <option value="everyone">Everyone</option>
            <option value="admins">Admins only</option>
          </select>
          <button type="submit" className="btn btn-outline" disabled={!label.trim() || !url.trim()}><Plus size={16} /> Add</button>
        </form>
      )}
    </>
  );
}

function ListControl({ s, save, locked, you, imap }: { s: AdminSetting; save: Save; locked: boolean; you: string; imap: string | null }) {
  const items = s.value as string[];
  const admins = s.key === "admins";
  const [adding, setAdding] = useState("");
  const remove = (item: string) => {
    const run = async () => {
      if (!(await save({ [s.key]: items.filter((x) => x !== item) }))) throw new Error("Not saved.");
      if (admins && item === you) navigate("/u/0/inbox");
    };
    if (admins && item === you) {
      ui.set((u) => ({
        ...u,
        confirm: { title: "Stop being an admin?", body: "You won't be able to open this page again unless another admin adds you back.", action: "Remove me", run },
      }));
    } else {
      void run().catch(() => {});
    }
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!adding.trim()) return;
    if (await save({ [s.key]: [...items, adding] })) setAdding("");
  };
  return (
    <>
      {items.length > 0 && (
        <table>
          <tbody>
            {items.map((item) => (
              <tr key={item}>
                <td>{item}{admins && item === you && <span style={{ color: "var(--text-3)" }}> (you)</span>}</td>
                <td style={{ textAlign: "right", width: 48 }}>
                  {!locked && (
                    <IconButton label={`Remove ${item}`} disabled={admins && items.length === 1} onClick={() => remove(item)}>
                      <Trash2 size={18} />
                    </IconButton>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!items.length && <div style={{ color: "var(--text-3)" }}>{admins ? "None." : "None: any address your mail server accepts can sign in."}</div>}
      {!locked && (
        <form className="inline-field" onSubmit={(e) => void add(e)}>
          <input className="text-input" style={{ maxWidth: 360 }} value={adding} onChange={(e) => setAdding(e.target.value)}
            placeholder={admins ? "address@example.com" : "example.com"} aria-label={admins ? "Add an admin" : "Add a domain"} />
          <button type="submit" className="btn btn-outline" disabled={!adding.trim()}><Plus size={16} /> Add</button>
        </form>
      )}
      {admins && (
        <div className="setting-note">
          Only mailboxes on this server's own mail server{imap ? ` (${imap})` : ""} count: a login on a server someone types in at sign-in proves nothing.
          {items.length === 1 && " Keep at least one admin; the command line can remove the last."}
        </div>
      )}
    </>
  );
}

function Facts({ server }: { server: ServerFacts }) {
  const rows: [string, ReactNode, string | null][] = [
    ["Version", <a href={PROJECT_URL} target="_blank" rel="noopener noreferrer">Viauna {server.version}</a>, null],
    ["Mail server (IMAP)", server.imap ?? "Not set: people must enter their own", "IMAP_HOST"],
    ["Sending (SMTP)", server.smtp ?? "Not set", "SMTP_HOST"],
    ["State store", server.database, "DATABASE_URL"],
    ["Data directory", server.dataDir, "DATA_DIR"],
    ["Public address", server.publicUrl ?? "Not set (recommended: requests are then checked against it)", "PUBLIC_URL"],
    ["Behind a reverse proxy", server.trustProxy ? "Yes" : "No", "TRUST_PROXY"],
    ["Private addresses for other servers", server.allowPrivateServers ? "Allowed" : "Not allowed", "ALLOW_PRIVATE_SERVERS"],
    ["Password page", server.mailboxAdminUrl ?? "Not set", "MAILBOX_ADMIN_URL"],
    ["Password command", server.mailboxAdminCommand ? "Set" : "Not set", "MAILBOX_ADMIN_COMMAND"],
    ["Password webhook", server.mailboxAdminWebhook ? "Set" : "Not set", "MAILBOX_ADMIN_WEBHOOK"],
    ["Password directory", server.mailboxAdminLdap ?? "Not set", "MAILBOX_ADMIN_LDAP_URL"],
    ["Contacts server (CardDAV)", server.carddav ?? "Not set: contacts stay in Viauna", "CARDDAV_URL"],
    ["Sender, for reminders by email", server.sender ?? "Not set: reminders aren't emailed", "SENDER_ADDRESS"],
  ];
  return (
    <div className="setting" style={{ gridTemplateColumns: "1fr" }}>
      <p className="setting-note" style={{ margin: 0 }}>
        These are read from the environment when Viauna starts, so they can't be changed here: change them there, then restart Viauna.
      </p>
      {server.renamed.length > 0 && (
        <p className="setting-note" role="note" style={{ margin: 0 }}>
          Set under names Viauna 0.7 replaced, which work until 1.0. Rename them:{" "}
          {server.renamed.map((r, i) => (
            <span key={r.old}>
              {i > 0 && ", "}
              <code>{r.old}</code> to <code>{r.now}</code>
            </span>
          ))}
          .
        </p>
      )}
      <table className="admin-facts">
        <tbody>
          {rows.map(([label, value, env]) => (
            <tr key={label}>
              <td>{label}</td>
              <td>{value}</td>
              <td>{env && <code>{env}</code>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Changes({ data }: { data: AdminData }) {
  const units = new Map(data.settings.map((s) => [s.key, s.unit]));
  if (!data.changes.length) {
    return <div className="setting" style={{ gridTemplateColumns: "1fr", color: "var(--text-3)" }}>No changes yet: every setting is at its default or set in the environment.</div>;
  }
  return (
    <div className="setting" style={{ gridTemplateColumns: "1fr" }}>
      <table className="admin-changes">
        <thead>
          <tr><td>When</td><td>Who</td><td>Setting</td><td>From</td><td>To</td></tr>
        </thead>
        <tbody>
          {data.changes.map((c, i) => (
            <tr key={i}>
              <td>{longDate(c.at)}</td>
              <td>{c.actor}</td>
              <td>{c.label}</td>
              <td>{show(c.oldValue, units.get(c.setting))}</td>
              <td>{show(c.newValue, units.get(c.setting))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
