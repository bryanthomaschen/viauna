// The state store: what must survive, unlike the mail index (../db.ts), which is a
// cache of the IMAP server. Accounts, sessions, settings, label names and colours,
// trusted senders, the instance's own settings with a record of their changes, and each
// mailbox's address book and calendars. SQLite in DATA_DIR by default; PostgreSQL or MySQL/MariaDB
// when DATABASE_URL says so. One schema and one set of queries (Kysely) for all three.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Generated, type InsertQueryBuilder, Kysely, MysqlDialect, PostgresDialect, SqliteDialect } from "kysely";
import { Migrator } from "kysely/migration";
import { migrations } from "./migrations.ts";
import { nodeSqlite } from "./node-sqlite.ts";

export interface AccountTable {
  id: Generated<number>;
  login: string;
  email: string;
  imap: string;
  imap_hash: string;
  smtp: string;
  settings: string;
  created_at: number;
}

export interface SessionTable {
  id: string;
  created_at: number;
  seen_at: number;
  expires_at: number;
  /** Where it signed in. */
  user_agent: string | null;
  ip: string | null;
  /** Where it was last used, once that differed (null: as it signed in). */
  last_user_agent: string | null;
  last_ip: string | null;
}

export interface SessionAccountTable {
  session_id: string;
  account_id: number;
  position: number;
  credential: Uint8Array;
}

export interface LabelTable {
  account_id: number;
  keyword: string;
  name: string;
  color: string | null;
  created_at: number;
}

export interface TrustedSenderTable {
  account_id: number;
  address: string;
}

export interface InstanceSettingTable {
  name: string;
  value: string;
  updated_at: number;
  updated_by: string;
}

/** A file an admin gave the server (branding.ts): its icon. */
export interface InstanceFileTable {
  name: string;
  content_type: string;
  data: Uint8Array;
  width: number;
  height: number;
  hash: string;
  updated_at: number;
  updated_by: string;
}

export interface AdminLogTable {
  id: Generated<number>;
  at: number;
  actor: string;
  setting: string;
  old_value: string | null;
  new_value: string | null;
}

export interface ContactTable {
  id: Generated<number>;
  account_id: number;
  uid: string;
  name: string;
  sort_key: string;
  search: string;
  vcard: string;
  created_at: number;
  updated_at: number;
  /** In an address book on the CardDAV server: which, at what URL, with what ETag. */
  book_id: number | null;
  href: string | null;
  etag: string | null;
  /** 1: changed here, not yet sent to the server. */
  dirty: Generated<number>;
  /** While dirty: the card as last synced, for a three-way merge. */
  base: string | null;
}

export interface ContactBookTable {
  id: Generated<number>;
  account_id: number;
  url: string;
  url_hash: string;
  name: string;
  sync_token: string | null;
  synced_at: number | null;
  created_at: number;
}

export interface ContactDeletionTable {
  id: Generated<number>;
  account_id: number;
  book_id: number;
  href: string;
  etag: string | null;
}

export interface ContactEmailTable {
  contact_id: number;
  account_id: number;
  position: number;
  address: string;
}

export interface ContactLabelTable {
  contact_id: number;
  account_id: number;
  position: number;
  label: string;
  /** Folded, so one label whatever its case or accents. */
  label_key: string;
}

export interface ContactDateTable {
  contact_id: number;
  account_id: number;
  position: number;
  kind: "birthday" | "anniversary" | "other";
  /** An other date's own words; empty for the rest. */
  label: string;
  year: number | null;
  month: number;
  day: number;
}

export type CalendarKind = "events" | "birthdays" | "feed";

export interface CalendarTable {
  id: Generated<number>;
  account_id: number;
  name: string;
  color: string;
  position: number;
  visible: Generated<number>;
  /** The account id, on the mailbox's own calendar; null on the others. */
  primary_of: number | null;
  /** "events", kept here; "birthdays", made from the mailbox's contacts' dates; "feed", fetched from source_url. */
  kind: Generated<CalendarKind>;
  /** The account id, on the mailbox's Birthdays calendar. */
  birthdays_of: number | null;
  /** A feed's address, as it was given (webcal:// or https://), and what its server said last. */
  source_url: string | null;
  etag: string | null;
  last_modified: string | null;
  /** When it was last fetched, whatever came of it; when it last came back, changed or not. */
  checked_at: number | null;
  fetched_at: number | null;
  fetch_error: string | null;
  next_fetch_at: number | null;
  /** Its secret address: the sha256 of its token, whether it shows everything or only when busy, when made and last fetched. */
  secret_hash: string | null;
  secret_mode: "all" | "busy" | null;
  secret_created_at: number | null;
  secret_fetched_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface EventTable {
  id: Generated<number>;
  account_id: number;
  calendar_id: number;
  uid: string;
  title: string;
  search: string;
  /** The whole iCalendar object for this UID: the event, any changed occurrences, its time zones. */
  ics: string;
  /** UTC milliseconds; an all-day or floating event's are its local times read as UTC. */
  start_at: number;
  end_at: number;
  all_day: number;
  created_at: number;
  updated_at: number;
  /** When its next reminder is due (0: work it out now), and when they were last looked at; null: none. */
  alarm_at: number | null;
  alarm_checked_at: number | null;
}

export interface PushSubscriptionTable {
  id: Generated<number>;
  account_id: number;
  endpoint: string;
  endpoint_hash: string;
  p256dh: string;
  auth: string;
  user_agent: string | null;
  created_at: number;
  last_ok_at: number | null;
  failures: Generated<number>;
}

export interface IdentityTable {
  id: Generated<number>;
  account_id: number;
  address: string;
  name: string;
  position: number;
  confirmed_at: number | null;
  confirmed_by: string | null;
  code_hash: string | null;
  code_expires_at: number | null;
  code_tries: Generated<number>;
  code_sent_at: number | null;
  codes_day: Generated<number>;
  codes_sent: Generated<number>;
  smtp: string | null;
  created_at: number;
}

/** A mailbox's recovery address, and the code waiting for it (recovery.ts). */
export interface RecoveryAddressTable {
  account_id: number;
  address: string;
  confirmed_at: number | null;
  code_hash: string | null;
  code_purpose: string | null;
  code_expires_at: number | null;
  code_tries: Generated<number>;
  code_sent_at: number | null;
  codes_day: Generated<number>;
  codes_sent: Generated<number>;
  created_at: number;
}

export interface BackupCodeTable {
  account_id: number;
  code_hash: string;
  used_at: number | null;
  created_at: number;
}

/** A one-time token that finishes a reset: from recovery, or an admin's link. */
export interface PasswordResetTable {
  token_hash: string;
  login: string;
  email: string;
  reason: string;
  created_by: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

/** A mailbox's two-step sign-in: its authenticator secret, sealed with the server's secret. */
export interface TwoStepTable {
  account_id: number;
  secret: string | null;
  on_since: number | null;
  last_step: number | null;
  pending_secret: string | null;
  pending_at: number | null;
}

/** A sign-in waiting for its second step. */
export interface PendingSignInTable {
  id: string;
  account: string;
  credential: string;
  purpose: string;
  setup_secret: string | null;
  tries: Generated<number>;
  created_at: number;
  expires_at: number;
}

export interface StateSchema {
  accounts: AccountTable;
  sessions: SessionTable;
  session_accounts: SessionAccountTable;
  labels: LabelTable;
  trusted_senders: TrustedSenderTable;
  instance_settings: InstanceSettingTable;
  admin_log: AdminLogTable;
  instance_files: InstanceFileTable;
  contacts: ContactTable;
  contact_emails: ContactEmailTable;
  contact_books: ContactBookTable;
  contact_deletions: ContactDeletionTable;
  contact_labels: ContactLabelTable;
  contact_dates: ContactDateTable;
  calendars: CalendarTable;
  events: EventTable;
  push_subscriptions: PushSubscriptionTable;
  identities: IdentityTable;
  recovery_addresses: RecoveryAddressTable;
  backup_codes: BackupCodeTable;
  password_resets: PasswordResetTable;
  two_step: TwoStepTable;
  pending_sign_ins: PendingSignInTable;
}

/** In dependency order, for copying from one store to another. */
export const STATE_TABLES = [
  "accounts", "sessions", "session_accounts", "labels", "trusted_senders", "instance_settings", "admin_log", "instance_files",
  "contact_books", "contacts", "contact_emails", "contact_deletions", "contact_labels", "contact_dates", "calendars", "events", "push_subscriptions",
  "identities", "recovery_addresses", "backup_codes", "password_resets", "two_step", "pending_sign_ins",
] as const;

export type Dialect = "sqlite" | "postgres" | "mysql";

export interface StateStore {
  db: Kysely<StateSchema>;
  dialect: Dialect;
  /** For logs: the engine and where, without credentials. */
  where: string;
}

/** Credentials stripped, for logging a database URL. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}

export function dialectOf(url: string | undefined): Dialect {
  if (!url) return "sqlite";
  if (/^postgres(ql)?:\/\//i.test(url)) return "postgres";
  if (/^(mysql|mariadb):\/\//i.test(url)) return "mysql";
  throw new Error("DATABASE_URL must start with postgres://, postgresql://, mysql:// or mariadb://");
}

/**
 * Opens the store and brings its schema up to date. With no URL it is SQLite at
 * `sqliteFile`; ":memory:" is for tests.
 */
export async function openState(url: string | undefined, sqliteFile: string): Promise<StateStore> {
  const dialect = dialectOf(url);
  let db: Kysely<StateSchema>;
  let where: string;
  if (dialect === "sqlite") {
    if (sqliteFile !== ":memory:") fs.mkdirSync(path.dirname(sqliteFile), { recursive: true });
    const raw = new DatabaseSync(sqliteFile);
    raw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    db = new Kysely<StateSchema>({ dialect: new SqliteDialect({ database: nodeSqlite(raw) }) });
    where = sqliteFile;
  } else if (dialect === "postgres") {
    const pg = (await import("pg")).default;
    // BIGINT arrives as a string by default; our values (milliseconds, counts) fit a number.
    pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));
    db = new Kysely<StateSchema>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 10 }) }) });
    where = redactUrl(url!);
  } else {
    const mysql = (await import("mysql2")).default;
    const pool = mysql.createPool({ uri: url!.replace(/^mariadb:/i, "mysql:"), connectionLimit: 10, charset: "UTF8MB4_BIN" });
    db = new Kysely<StateSchema>({ dialect: new MysqlDialect({ pool }) });
    where = redactUrl(url!);
  }

  const migrator = new Migrator({
    db,
    provider: migrations(dialect),
    migrationTableName: "viauna_migrations",
    migrationLockTableName: "viauna_migration_lock",
  });
  const { error } = await migrator.migrateToLatest();
  if (error) {
    await db.destroy();
    throw error;
  }
  return { db, dialect, where };
}

let current: StateStore | null = null;

export function setState(store: StateStore | null) {
  current = store;
}

/** The open state store. Storage is opened once at startup (storage.ts). */
export function stateStore(): StateStore {
  if (!current) throw new Error("The state store isn't open; storage must be initialised first.");
  return current;
}

export function state(): Kysely<StateSchema> {
  return stateStore().db;
}

/** INSERT that skips a row whose key already exists. */
export function orIgnore<DB, T extends keyof DB & string, O>(q: InsertQueryBuilder<DB, T, O>): InsertQueryBuilder<DB, T, O> {
  return stateStore().dialect === "mysql" ? q.ignore() : q.onConflict((oc) => oc.doNothing());
}

/** A duplicate key, in whichever engine raised it. */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; errno?: unknown; errcode?: unknown; message?: unknown };
  return (
    e?.code === "23505" || // PostgreSQL
    e?.code === "ER_DUP_ENTRY" || e?.errno === 1062 || // MySQL/MariaDB
    e?.errcode === 2067 || e?.errcode === 1555 || // SQLite UNIQUE / PRIMARY KEY
    (typeof e?.message === "string" && /UNIQUE constraint failed/.test(e.message))
  );
}

/** Counts come back as number, string or bigint depending on the engine. */
export function toNumber(v: unknown): number {
  return typeof v === "number" ? v : Number(v ?? 0);
}
