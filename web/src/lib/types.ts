// Shapes of the server's JSON responses.

export interface Address {
  name?: string;
  address: string;
}

export type SpecialUse = "inbox" | "sent" | "drafts" | "trash" | "junk" | "archive";

export interface Mailbox {
  id: number;
  path: string;
  name: string;
  parentPath: string | null;
  delimiter: string | null;
  specialUse: SpecialUse | null;
  selectable: boolean;
  subscribed: boolean;
  unread: number;
  total: number;
  indexed: number;
  syncing: boolean;
}

export interface Label {
  keyword: string;
  name: string;
  color: string | null;
  total: number;
  unread: number;
}

export interface MailboxesResponse {
  mailboxes: Mailbox[];
  labels: Label[];
  status: { error: string | null; ready: boolean };
}

export interface Participant {
  name: string;
  address: string;
  me: boolean;
  unread: boolean;
}

export interface ThreadSummary {
  id: number;
  subject: string;
  snippet: string;
  date: number;
  unread: boolean;
  starred: boolean;
  count: number;
  participants: Participant[];
  recipients: string[];
  labels: string[];
  attachments: boolean;
  drafts: number;
  mailboxIds: number[];
}

export interface ThreadsResponse {
  threads: ThreadSummary[];
  total: number;
  page: number;
  size: number;
}

export interface MessageMeta {
  mailboxId: number;
  uid: number;
  messageId: string | null;
  subject: string;
  date: number;
  from: Address[];
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  snippet: string;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
  labels: string[];
  attachments: number;
  size: number | null;
  mailboxIds: number[];
}

export interface Conversation {
  id: number;
  subject: string;
  messages: MessageMeta[];
  labels: string[];
}

export interface AttachmentInfo {
  index: number;
  filename: string;
  contentType: string;
  size: number;
  inline: boolean;
}

export interface RenderedMessage {
  html: string;
  plain: boolean;
  remoteContent: boolean;
  attachments: AttachmentInfo[];
  unsubscribe: { url?: string; mailto?: string; oneClick: boolean } | null;
  imagesAllowed: boolean;
  trustedSender: boolean;
  /** An invitation (or an event to add) in it, by its method; null: none. */
  invitation: InvitationMethod | null;
}

export type InvitationMethod = "REQUEST" | "CANCEL" | "REPLY" | "PUBLISH";

/** An answer to an invitation, as its PARTSTAT says. */
export type Answer = "accepted" | "declined" | "tentative" | "needs-action" | "delegated";

export interface Person {
  address: string;
  name: string;
  response: Answer | null;
  optional: boolean;
}

/** A message's invitation, as the card in it shows it. */
export interface Invitation {
  method: InvitationMethod;
  title: string;
  allDay: boolean;
  start: string;
  end: string;
  repeat: RepeatRule | null;
  location: string;
  video: string | null;
  description: string;
  organizer: Person | null;
  attendees: Person[];
  you: Person | null;
  youOrganize: boolean;
  occurrence: string | null;
  more: number;
  stored: { id: number; calendarId: number; response: Answer | null; sequence: number } | null;
  outdated: boolean;
  newer: boolean;
  replyApplied: boolean;
  clashes: EventSummary[];
}

export type InvitationAction = "accepted" | "declined" | "tentative" | "add" | "update" | "remove" | "apply-reply";

export interface SessionAccount {
  index: number;
  email: string;
  name: string;
  /** May open the admin page. */
  admin: boolean;
  /** Reminders can be emailed to it, from the server's own sender. */
  emailReminders: boolean;
}

export interface Identity {
  name: string;
  address: string;
}

/** One of the addresses a mailbox sends as, as Settings > Accounts shows it (server/identities.ts). */
export interface SendAddress extends Identity {
  /** null: the mailbox's own address, with nothing recorded for it. */
  id: number | null;
  own: boolean;
  confirmed: boolean;
  confirmedBy: "login" | "code" | "server" | null;
  /** Can be sent from now. */
  usable: boolean;
  /** When the code waiting to be entered was sent. */
  codeSentAt: number | null;
  server: { host: string; port: number; security: "tls" | "starttls" | "none"; login: string } | null;
  /** Its own server's password is in this browser's session. */
  password: boolean;
}

/** When an address other than the mailbox's counts as yours here (SEND_AS). */
export type SendAsPolicy = "confirm" | "server" | "off";

export interface SendAddresses {
  identities: SendAddress[];
  sendAs: SendAsPolicy;
  /** Addresses can go through their own provider's server (SEND_AS_SERVERS). */
  servers: boolean;
}

export interface Settings {
  name: string;
  signature: string;
  images: "ask" | "always";
  pageSize: 25 | 50 | 100;
  /** The calendar's time zone; empty: the browser's. */
  timeZone: string;
  /** A second time zone beside the calendar's times; empty: none. */
  secondTimeZone: string;
  weekStart: "auto" | "sunday" | "monday" | "saturday";
  /** How long a new event lasts, in minutes. */
  eventMinutes: 15 | 30 | 45 | 60 | 90 | 120;
  /** The reminders a new event gets: timed, and all-day. */
  reminders: Reminder[];
  allDayReminders: Reminder[];
  /** The calendar an invitation goes into when you answer it; null: your own. */
  invitationCalendar: number | null;
}

/** A notification or an email, so many minutes before an event starts (an all-day one's day starts at midnight; negative: after). */
export interface Reminder {
  method: "notification" | "email";
  minutes: number;
}

/** A reminder that's due, as the live-update stream brings it. */
export interface ReminderNotice {
  index: number;
  eventId: number;
  occurrence: string | null;
  method: Reminder["method"];
  minutes: number;
  at: number;
  title: string;
  allDay: boolean;
  start: string;
  end: string;
  location: string;
  video: string | null;
  zone: string;
}

/** How this mailbox's password is changed here: the mail server's own page, or a form. */
export type PasswordChange = { method: "link"; url: string } | { method: "form" };

export interface AppConfig {
  appName: string;
  version: string;
  customServers: boolean;
  configured: boolean;
  /** The address book is on. */
  contacts: boolean;
  calendar: boolean;
  /** Calendars can be added from the web by their address. */
  calendarFeeds: boolean;
  /** Calendars can have secret addresses. */
  calendarSecrets: boolean;
  /** The key browsers subscribe to this server's pushes with; null while notifications with Viauna closed are off. */
  pushKey: string | null;
  /** Filters and the vacation responder can be used (the mail server's ManageSieve). */
  filters: boolean;
  vacation: boolean;
  /** "Forgot password?" on the sign-in page, and which ways in it offers. */
  recovery: { offered: boolean; email: boolean; codes: boolean };
  /** New passwords are checked against known data breaches. */
  breachCheck: boolean;
  /** The server's own icon's version, if an admin gave it one (null: Viauna's). */
  icon: string | null;
}

/** A mailbox's recovery: its address, and its backup codes (Settings > Accounts). */
/** A browser signed in to the mailbox (Settings > Accounts). */
export interface SignedInBrowser {
  id: string;
  current: boolean;
  device: string;
  signedIn: { at: number; ip: string | null; device: string };
  lastUsed: { at: number; ip: string | null };
}

export interface RecoveryStatus {
  offered: boolean;
  emailOffered: boolean;
  codesOffered: boolean;
  address: string | null;
  confirmed: boolean;
  /** When a code to confirm the address went; null if none is waiting. */
  codeSentAt: number | null;
  backupCodes: { left: number; total: number; createdAt: number } | null;
  /** What backup codes are good for here: choosing a new password, and signing in without the authenticator app. */
  codesFor: { reset: boolean; signIn: boolean };
}

// ---------------------------------------------------------------- two-step sign-in

export interface TwoStepStatus {
  offered: boolean;
  on: boolean;
  since: number | null;
  /** This server requires it of this mailbox, so it can't be turned off. */
  required: boolean;
  backupCodesLeft: number;
}

/** What an authenticator app needs: the QR code (an SVG), the otpauth:// address, and the key to type in. */
export interface AuthenticatorSetup {
  key: string;
  uri: string;
  qr: string;
}

/** A sign-in whose password was right, waiting for its second step. */
export interface WaitingSignIn {
  token: string;
  kind: "code" | "setup";
  email: string;
  app?: AuthenticatorSetup;
}

// ---------------------------------------------------------------- filters

export interface FilterCriteria {
  from: string;
  to: string;
  subject: string;
  hasWords: string;
  doesntHave: string;
  hasAttachment: boolean;
  largerThan: number | null;
  smallerThan: number | null;
}

export interface FilterActions {
  skipInbox: boolean;
  markRead: boolean;
  star: boolean;
  label: string | null;
  moveTo: string | null;
  delete: boolean;
  forwardTo: string | null;
}

export interface Filter {
  id: string;
  criteria: FilterCriteria;
  actions: FilterActions;
}

export interface Vacation {
  on: boolean;
  start: string | null;
  end: string | null;
  subject: string;
  message: string;
  zone: string | null;
}

export interface FiltersState {
  filters: Filter[];
  vacation: Vacation;
  /** Rules made in another app that keep running. */
  include: string[];
  changedElsewhere: boolean;
  features: { filters: boolean; vacation: boolean; forwarding: boolean };
}

// ---------------------------------------------------------------- contacts

export interface ContactFields {
  firstName: string;
  lastName: string;
  /** Names that match while writing, comma-separated; never sent. */
  nickname: string;
  emails: { address: string; label: string }[];
  phones: { number: string; label: string }[];
  organization: string;
  title: string;
  /** "1990-05-12", "--05-12" without the year, or another app's own wording. */
  birthday: string;
  /** Labelled "anniversary", "other", or in the person's own words. */
  dates: { date: string; label: string }[];
  /** What the person is to you; shown only here. */
  labels: string[];
  notes: string;
}

export interface ContactSummary {
  id: number;
  name: string;
  emails: string[];
  phone: string | null;
  organization: string;
  labels: string[];
}

export interface ContactLabel {
  label: string;
  count: number;
}

/** A name with context after it, and what tidying it would make. */
export interface TidyProposal {
  id: number;
  name: string;
  firstName: string;
  lastName: string;
  label: string;
}

export interface Suggestion {
  address: string;
  name: string | null;
  labels: string[];
}

export interface Contact {
  id: number;
  name: string;
  fields: ContactFields;
}

/** Syncing with the CardDAV server; server is null when contacts don't sync. */
export interface ContactSync {
  server: string | null;
  syncing: boolean;
  at: number | null;
  error: string | null;
  books: { name: string; count: number }[];
}

export type ActionName =
  | "archive" | "trash" | "delete" | "spam" | "notspam" | "inbox" | "move"
  | "read" | "unread" | "star" | "unstar" | "label" | "unlabel";

export interface MessageRef {
  mailboxId: number;
  uid: number;
}

// ---------------------------------------------------------------- the admin page

/** A link in the apps menu, set by an admin (LINKS). */
export interface Link {
  label: string;
  url: string;
  for: "everyone" | "admins";
}

export type SettingValue = boolean | number | string | string[] | Link[];

export interface AdminSetting {
  key: string;
  env: string;
  type: "boolean" | "integer" | "text" | "list" | "choice" | "links";
  section: string;
  label: string;
  help: string;
  value: SettingValue;
  default: SettingValue;
  /** "environment": set there, and locked. */
  source: "environment" | "changed" | "default";
  updatedAt: number | null;
  updatedBy: string | null;
  min?: number;
  max?: number;
  unit?: string;
  choices?: { value: string; label: string }[];
}

export interface AdminChange {
  at: number;
  actor: string;
  setting: string;
  label: string;
  env: string;
  /** null: the default. */
  oldValue: SettingValue | null;
  newValue: SettingValue | null;
}

export interface ServerFacts {
  version: string;
  imap: string | null;
  smtp: string | null;
  database: string;
  dataDir: string;
  publicUrl: string | null;
  trustProxy: boolean;
  allowPrivateServers: boolean;
  mailboxAdminUrl: string | null;
  mailboxAdminCommand: boolean;
  mailboxAdminWebhook: boolean;
  mailboxAdminLdap: string | null;
  /** Variables still set under a name 0.7 replaced (PASSWORD_CHANGE_*), to rename. */
  renamed: { old: string; now: string }[];
  carddav: string | null;
  /** Viauna's own sender, for reminders by email: its address and server; null if not set up. */
  sender: string | null;
}

/** The server's own icon (admin page > Appearance). */
export interface IconInfo {
  width: number;
  height: number;
  bytes: number;
  hash: string;
  updatedAt: number;
  updatedBy: string;
}

export interface AdminData {
  you: string;
  settings: AdminSetting[];
  /** The server's own icon; null while it's Viauna's. */
  icon: IconInfo | null;
  changes: AdminChange[];
  server: ServerFacts;
  /** Reset links can be made: the backend can set a password without the current one. */
  resets: boolean;
  /** Mailboxes can be closed and reopened: the backend says whether one is open, and does both. */
  closes: boolean;
}

/** A mailbox an admin looked up: whether the mail server has it, and whether it's open. */
export interface MailboxInfo {
  email: string;
  exists: boolean;
  open: boolean;
  /** The admin's own, which they can't close from the admin page. */
  yours: boolean;
}

// ---------------------------------------------------------------- calendar

export interface CalendarInfo {
  id: number;
  name: string;
  color: string;
  visible: boolean;
  /** The mailbox's own calendar, which can't be deleted. */
  primary: boolean;
  /** "events", kept here; "birthdays", made from contacts' dates; "feed", fetched from the web. */
  kind: "events" | "birthdays" | "feed";
  /** Its events come from elsewhere, and can't be changed here. */
  readOnly: boolean;
  /** From the web: its address, when it last came back and was last tried, and what went wrong. */
  feed: { url: string; fetchedAt: number | null; checkedAt: number | null; error: string | null } | null;
  /** Its secret address, if it has one (never the address itself, which is shown once). */
  secret: { mode: SecretMode; createdAt: number; fetchedAt: number | null } | null;
}

/** What a secret address shows: the whole calendar, or only when you're busy. */
export type SecretMode = "all" | "busy";

/** An event, or one occurrence of it, as the grid shows it. Timed: ISO instants. All-day: dates, the end exclusive. */
export interface EventSummary {
  id: number;
  calendarId: number;
  /** For an event that repeats: which occurrence ("20261021T090000"). */
  occurrence: string | null;
  recurring: boolean;
  title: string;
  allDay: boolean;
  start: string;
  end: string;
  color: string | null;
  busy: boolean;
  location: string;
  video: boolean;
  /** In a calendar whose events come from elsewhere. */
  readOnly: boolean;
  /** On the Birthdays calendar: whose date it is. */
  contactId: number | null;
  /** Your answer, for an invitation; null otherwise. */
  response: Answer | null;
  /** You organise it, and it has guests: a change can be emailed to them. */
  hostedWithGuests: boolean;
}

export type Weekday = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";

/** How an event repeats. A rule another app wrote with parts Viauna doesn't edit comes as `custom`. */
export interface RepeatRule {
  freq: "daily" | "weekly" | "monthly" | "yearly";
  interval: number;
  days?: Weekday[];
  nth?: { week: number; day: Weekday };
  until?: string;
  count?: number;
  custom?: string;
}

export type Scope = "this" | "following" | "all";

/** What the event editor sends: times as wall-clock in `zone` ("2026-10-21T09:00"), or dates. */
export interface EventInput {
  title: string;
  allDay: boolean;
  start: string;
  end: string;
  zone: string | null;
  /** The zone `end` is in, when that's another (a flight). */
  endZone: string | null;
  repeat: RepeatRule | null;
  location: string;
  description: string;
  busy: boolean;
  color: string | null;
  video: string | null;
  /** Left out: the mailbox's usual ones. */
  reminders?: Reminder[];
  /** Who's invited, for an event you organise; left out: unchanged. */
  guests?: Address[];
  /** Email the guests about it (an event you organise). */
  notify?: boolean;
}

export interface EventDetail extends EventInput {
  /** In a calendar whose events come from elsewhere. */
  readOnly: boolean;
  /** Who organises it and who's invited (none: an event of your own), and your answer. */
  organizer: Person | null;
  attendees: Person[];
  response: Answer | null;
  id: number;
  calendarId: number;
  occurrence: string | null;
  recurring: boolean;
  /** The zone the event was made in, when it isn't the reader's. */
  eventZone: string | null;
  /** The zone its end was made in, when that's another. */
  eventEndZone: string | null;
  created: number;
  updated: number;
}
