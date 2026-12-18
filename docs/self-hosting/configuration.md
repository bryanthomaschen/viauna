# Configuration

Everything can be set with environment variables. Those marked **Live** can also be
changed while Viauna runs, from the [admin page](../administration/admin-page.md) or the
[command line](../administration/command-line.md); one set in the environment wins there
and can't be changed except in the environment. The rest are read once, when Viauna
starts.

Values are checked at startup: an invalid one, such as a number out of range or `ture`
for true, stops Viauna with a message naming the variable (all but `LOG_LEVEL`, below).
Settings that are on or off take `true` or `false`, `1` or `0`, `yes` or `no`, `on` or
`off`.

> [!TIP]
> A **Live** change applies without a restart, but some only to what happens next: a
> narrower `ALLOWED_DOMAINS` stops new sign-ins, and signs nobody out. See
> [when each change takes effect](../how-it-works/live-updates.md#when-each-change-takes-effect).

## Mail server

| Variable | Default | |
|---|---|---|
| `IMAP_HOST` | — | Your IMAP server. Required unless `ALLOW_CUSTOM_SERVERS` is on. |
| `IMAP_PORT` | `993` | |
| `IMAP_SECURITY` | `tls` | `tls` (implicit TLS), `starttls`, or `none` (testing only). |
| `IMAP_TLS_SERVERNAME` | — | Name to check the certificate against, when `IMAP_HOST` is an internal alias or an IP address. |
| `IMAP_TLS_VERIFY` | `true` | Turn off only for a test server with a self-signed certificate. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_TLS_SERVERNAME`, `SMTP_TLS_VERIFY` | —, `465`, `tls`, —, `true` | The same, for sending. |
| `MANAGESIEVE_HOST`, `MANAGESIEVE_PORT`, `MANAGESIEVE_SECURITY`, `MANAGESIEVE_TLS_SERVERNAME`, `MANAGESIEVE_TLS_VERIFY` | IMAP's host, `4190`, `starttls` (`none` if IMAP's is), IMAP's, IMAP's | The same, for filters and the vacation responder (ManageSieve). The certificate name is IMAP's only while `MANAGESIEVE_HOST` is unset or the same as `IMAP_HOST`. See [Filters and vacation](./filters.md). |

## Who can sign in

| Variable | Default | |
|---|---|---|
| `ALLOWED_DOMAINS` | — | **Live.** Comma-separated email domains allowed to sign in, checked against both the address and the login sent to the server, so a username without a domain can't sign in. Empty: any address your IMAP server accepts. Checked at sign-in only. |
| `ALLOW_CUSTOM_SERVERS` | `false` | **Live.** Let people enter their own IMAP and SMTP servers, and a username different from their address, on the sign-in page. Turning it off stops new sign-ins that way; it doesn't sign out those already in. |
| `ALLOW_PRIVATE_SERVERS` | `false` | Allow private and loopback addresses for the mail servers people enter (with custom servers on) and the calendars they add from the web. Leave it off on a public instance, or anyone could use Viauna to probe your internal network. |

## Web

| Variable | Default | |
|---|---|---|
| `PUBLIC_URL` | — | The address people use, such as `https://webmail.example.com`. Requests that change anything must come from this origin. Strongly recommended; without it, the origin's host must match the request's `Host` header. |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-For` and `X-Forwarded-Host` from one reverse proxy in front of Viauna. The last `X-Forwarded-For` entry is taken as the client. |
| `SECURE_COOKIES` | on, unless `PUBLIC_URL` starts with `http://` | Mark cookies `Secure`. |
| `APP_NAME` | `Viauna` | **Live.** Shown in the header, the browser's tab, the sign-in pages and an app installed on a phone. The sign-in pages still name the Viauna version it runs. |
| `LINKS` | none | **Live.** Links in the apps menu (the four squares, top right), each for everyone or only in admins' mailboxes, opening in a new tab: your mail server's own pages, a help page. Easiest set on the admin page; in the environment, as JSON: `[{"label": "Mail settings", "url": "https://mail.example.com/admin", "for": "everyone"}, {"label": "Mail admin", "url": "https://mail.example.com/admin/domain", "for": "admins"}]`. At most 20; web addresses only. |
| `HOST`, `PORT` | `0.0.0.0`, `3000` in the image | Where to listen. Outside Docker the default host is `127.0.0.1`. |

## Features

| Variable | Default | |
|---|---|---|
| `CONTACTS` | `true` | **Live.** Each mailbox's address book, with vCard import and export, and suggestions from it while writing. Off: the Contacts page and the Birthdays calendar are gone, and suggestions come only from mail people have exchanged; saved contacts are kept. |
| `CARDDAV_URL` | — | A CardDAV server to sync contacts with, signed in as each mailbox with its own password. `{login}` (or `{email}`, the same), `{user}` and `{domain}` are filled in. Environment only. See [Contacts and CardDAV](./contacts.md). |
| `CONTACTS_SYNC` | `true` | **Live.** Sync with `CARDDAV_URL`, when it's set. |
| `CALENDAR` | `true` | **Live.** Each mailbox's calendars, kept by Viauna as iCalendar in the state store. Off: the calendar is gone from every page; calendars and events are kept. See [How it works: Calendar](../how-it-works/calendar.md). |
| `CALENDAR_SECRET_ADDRESSES` | `true` | **Live.** Let people give a calendar a secret address, `/ical/…`, so another app can show it read-only, whole or only when they're busy. Anyone with an address can fetch it without signing in, so leave `/ical/` out of any login in front of Viauna. Off: every address answers 404, until it's on again. See [Secret addresses](../how-it-works/calendar.md#secret-addresses). |
| `BROWSER_NOTIFICATIONS` | `true` | **Live.** Let people turn on calendar reminders in their browser with Viauna closed (Web Push). Each reminder goes, encrypted, through that browser's push service (Google's, Mozilla's or Apple's), from this server. See [Reminders](../how-it-works/calendar.md#reminders). |
| `CALENDAR_FEEDS` | `true` | **Live.** Let people add a calendar from the web by its address, which this server fetches every 6 hours: only from public addresses, unless `ALLOW_PRIVATE_SERVERS` is on. Off: nothing is fetched, and those calendars are hidden until it's on again. See [Calendars from the web](../how-it-works/calendar.md#calendars-from-the-web). |
| `FILTERS` | `true` | **Live.** Filters, kept on the mail server as Sieve. See [Filters and vacation](./filters.md). |
| `FILTER_FORWARDING` | `false` | **Live.** Let a filter forward mail to another address. |
| `VACATION` | `true` | **Live.** The vacation responder. |

## Sending

| Variable | Default | |
|---|---|---|
| `SEND_AS` | `confirm` | **Live.** When someone can send from an address other than their mailbox's (Settings > Accounts > Send mail as). `confirm`: once a code emailed to the address is entered. `server`: once your mail server accepts the address as the sender; choose it only if your mail server refuses senders a login doesn't own, as Mailu and mailcow do (an address sent through another provider's server still needs a code). `off`: only each mailbox's own address. Your mail server is asked first either way, and an address it refuses isn't added. See [Sending as other addresses](../how-it-works/sending.md). |
| `SEND_AS_SERVERS` | `false` | **Live.** Let an address be sent through its own provider's mail server (SMTP), for an address at another provider, so the mail passes that provider's checks. This server then connects to the servers people enter (public addresses only, unless `ALLOW_PRIVATE_SERVERS` is on). Each server's password is kept only in the browser session that entered it. |

## Sessions and limits

| Variable | Default | |
|---|---|---|
| `SESSION_DAYS` | `30` | **Live.** Session lifetime, extended by each visit (at most hourly). 1 to 3650. A change reaches each session the next time it's extended. |
| `MAX_ACCOUNTS` | `10` | **Live.** Mailboxes one browser session can have signed in at once. 1 to 100. |
| `MAX_UPLOAD_MB` | `25` | **Live.** Largest single attachment. Your proxy and mail server must accept messages at least this big. 1 to 10240. |
| `CACHE_MB` | `1024` | **Live.** Disk cache for downloaded messages. 0 to 10,000,000. It's trimmed after every 50 downloads, least recently opened first, so it can run over in between; `0` still writes each message, then removes it at the next trim. |

## Viauna's own sender

A mailbox that Viauna sends from itself, for [reminders by email](../using/calendar.md#reminders).
They're due when nobody may be signed in, and a person's own password can be used only
while they are, so the server needs a mailbox of its own: create one on your mail server,
such as `noreply@example.com`. Email reminders go only to each mailbox's own address, and
only for mailboxes on `IMAP_HOST` signed in with that address as their login, which the
mail server checked. Without `SENDER_ADDRESS`, reminders aren't offered by email. All
environment only.

| Variable | Default | |
|---|---|---|
| `SENDER_ADDRESS` | — | The address reminders come from. Setting it turns email reminders on. |
| `SENDER_NAME` | `APP_NAME` | The name they come from. |
| `SENDER_LOGIN`, `SENDER_PASSWORD` | `SENDER_ADDRESS`, — | How Viauna signs in to the SMTP server as the sender. Without a password, it sends without signing in, for a server that relays for Viauna's address. |
| `SENDER_SMTP_HOST`, `SENDER_SMTP_PORT`, `SENDER_SMTP_SECURITY`, `SENDER_SMTP_TLS_SERVERNAME`, `SENDER_SMTP_TLS_VERIFY` | `SMTP_HOST`'s, and with it its port, security, certificate name and checking; for another host, `465`, `tls`, —, `true` | Where it sends from, if not where people send. |

## Admins and passwords

| Variable | Default | |
|---|---|---|
| `ADMIN_ADDRESSES` | — | **Live.** Comma-separated mailboxes that can open the admin page. They must sign in through `IMAP_HOST`. Set here, the list can't be changed from the page or the command line. See [The admin page](../administration/admin-page.md). |
| `MAILBOX_ADMIN` | `off` | **Live.** How Viauna changes and resets passwords, and closes mailboxes, on your mail server: `off`, `link` (changes only), `command`, `webhook` or `ldap`; each needs its variables below. See [Passwords](./passwords.md). |
| `MAILBOX_ADMIN_URL` | — | For `link`: your mail server's password page. `{email}` is filled in with the person's address, and `{login}`, `{user}` and `{domain}` with their login, the part before the `@` and the part after, all URL-encoded. Environment only. |
| `MAILBOX_ADMIN_COMMAND` | — | For `command`: run with each request as JSON on its standard input. Environment only. |
| `MAILBOX_ADMIN_WEBHOOK` | — | For `webhook`: POSTed each request as JSON. Environment only. |
| `MAILBOX_ADMIN_WEBHOOK_SECRET` | — | Signs each webhook request. Required with `MAILBOX_ADMIN_WEBHOOK`. Environment only. |
| `MAILBOX_ADMIN_LDAP_URL` | — | For `ldap`: your directory, as `ldaps://host` or `ldap://host` (then upgraded with StartTLS), with a port if needed but no path. Environment only, like the rest of these. |
| `MAILBOX_ADMIN_LDAP_USER_DN` | — | The person's entry, as a template containing `{user}` or `{login}`, such as `uid={user},ou=people,dc=example,dc=com`. Or find it with a search; set one or the other, not both: |
| `MAILBOX_ADMIN_LDAP_SEARCH_BASE`, `MAILBOX_ADMIN_LDAP_SEARCH_FILTER` | —, `(mail={login})` | Where to search for the entry, and the filter that finds it, containing `{user}` or `{login}`. |
| `MAILBOX_ADMIN_LDAP_BIND_DN`, `MAILBOX_ADMIN_LDAP_BIND_PASSWORD` | — | A service account: for the search, if anonymous searches aren't allowed, and for resets. Set both or neither. |
| `MAILBOX_ADMIN_LDAP_RESET` | `false` | Reset forgotten passwords too, bound as the service account, which the directory must allow to change passwords. |
| `MAILBOX_ADMIN_LDAP_STARTTLS` | `true` | For `ldap://`: upgrade with StartTLS. `false` sends passwords unencrypted. |
| `MAILBOX_ADMIN_LDAP_TLS_VERIFY` | `true` | Check the directory's certificate. |
| `PASSWORD_RECOVERY_EMAIL` | `true` | **Live.** Forgot password? with a recovery address: a code sent to it lets someone choose a new password. Needs a backend that can reset, and [Viauna's own sender](#viauna-s-own-sender). See [Passwords](./passwords.md#forgot-password). |
| `PASSWORD_RECOVERY_CODES` | `true` | **Live.** Forgot password? with backup codes, each good once. Needs a backend that can reset. |
| `PASSWORD_BREACH_CHECK` | `true` | **Live.** Refuse a new password found in known data breaches, asked of Have I Been Pwned with only the first 5 characters of its SHA-1 hash. Turn off if the server may not reach `api.pwnedpasswords.com`. |
| `TWO_STEP` | `optional` | **Live.** Two-step sign-in: after the password, a code from an authenticator app or a backup code. `off`; `optional` (anyone can turn it on); `admins` (required for admins); `everyone` (required for all). Where it's required, a mailbox sets it up at its next sign-in. Only for mailboxes on your own mail server; mail apps still sign in with the password alone. See [Two-step sign-in](../using/two-step.md). |

### Renamed in 0.7

`PASSWORD_CHANGE` became `MAILBOX_ADMIN`, and every `PASSWORD_CHANGE_*` variable became
`MAILBOX_ADMIN_*` with the same ending: `PASSWORD_CHANGE_URL`, `PASSWORD_CHANGE_COMMAND`,
`PASSWORD_CHANGE_WEBHOOK`, `PASSWORD_CHANGE_WEBHOOK_SECRET`, `PASSWORD_CHANGE_LDAP_URL`,
`PASSWORD_CHANGE_LDAP_USER_DN`, `PASSWORD_CHANGE_LDAP_SEARCH_BASE`,
`PASSWORD_CHANGE_LDAP_SEARCH_FILTER`, `PASSWORD_CHANGE_LDAP_BIND_DN`,
`PASSWORD_CHANGE_LDAP_BIND_PASSWORD`, `PASSWORD_CHANGE_LDAP_STARTTLS` and
`PASSWORD_CHANGE_LDAP_TLS_VERIFY`. The old names still work until 1.0, with a warning at
startup and on the admin page. A command or webhook set under its old name is only ever
sent password changes: see [upgrading](./upgrading.md).

## Data and logging

| Variable | Default | |
|---|---|---|
| `DATA_DIR` | `/data` in the image, `./data` outside it | State (unless `DATABASE_URL` is set), the mail index, the message cache, uploads and the generated secret. Mount a volume here. |
| `DATABASE_URL` | — | Where accounts, sessions, settings and contacts are kept. Unset: SQLite, as `state.db` in `DATA_DIR`. Or a `postgres://` (or `postgresql://`), `mysql://` or `mariadb://` URL; see [Databases](./databases.md). |
| `SECRET_KEY` | generated | Mixed into the encryption of saved passwords. If unset, one is generated into `DATA_DIR/secret.key` on first start. Changing or losing it signs everyone out, and browsers need reminders with Viauna closed turned on again. Generate one with `openssl rand -base64 32`. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`; anything else means `info`. Logs are one JSON object per line: `debug` and `info` on standard output, `warn` and `error` on standard error. |

The image's health check fetches `/api/config` every 30 seconds; a load balancer can use
the same address. It answers without signing in, with the app's name, its version and
which features are on.

What's kept in the data directory, and what leaves the server, is in
[How it works: Your data](../how-it-works/data.md).

## Internal

Set by the image or the build; you don't need them.

| Variable | |
|---|---|
| `WEB_ROOT` | Where the built web app is. The image sets `/app/dist/web`. |
| `VIAUNA_VERSION` | The version shown at the foot of the sign-in page, set when the image is built (for `edge`, the release it follows and its commit). Defaults to `package.json`'s. |
