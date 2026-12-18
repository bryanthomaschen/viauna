# Sessions

Viauna has no user database of its own. Signing in is your mailbox's own IMAP login: if
the mail server accepts it, Viauna records the account (the login and the mail server)
and starts a session for your browser.

## The cookie

The session is one cookie, `viauna_session`: `HttpOnly`, `SameSite=Lax`, and `Secure`
unless `SECURE_COOKIES` is off (by default, when `PUBLIC_URL` is plain `http://`). It holds two random values, a session id and a
key. The state store keeps only the SHA-256 of the session id, with when the session
started and was last used, the client address it signed in from and the browser's user
agent, and the address and user agent it was last used from.

Whoever holds the cookie is signed in, from any device, as with almost every website:
two-step sign-in guards signing in, not a session afterwards. So the things that would
keep someone in after the cookie is gone ask for the password again: changing it,
recovery, two-step sign-in, and a filter that forwards to a new address (see
[Filters](./filters.md#forwarding-needs-the-password)).

## Your password at rest

Viauna needs your mailbox password while you're signed in, to sync and send. It keeps it
in the state store encrypted with AES-256-GCM, under a key derived (HKDF-SHA256) from the
cookie's key, the server secret (`SECRET_KEY`, or the generated `secret.key`), the session
and the account. So the database, or a backup of it, opens nothing on its own, and
neither does a cookie without the server secret. Changing or losing the server secret
makes every saved password unreadable: everyone signs in again.

Several mailboxes in one browser share one session, each with its own encrypted password,
up to `MAX_ACCOUNTS`. The password for an address's own mail server
([Sending as other addresses](./sending.md#an-address-at-another-provider)) is kept with the
mailbox's, the same way: in the session that entered it, and nowhere else.

## How long you stay signed in

A session lasts `SESSION_DAYS` (30 by default) from its last use. When a request arrives
and the session was last extended more than an hour ago, the server moves its expiry to
`SESSION_DAYS` from now and sends the cookie again with the same lifetime. So you stay
signed in for `SESSION_DAYS` after your last visit, to within an hour. A changed
`SESSION_DAYS` reaches a browser the next time its session is extended. Expired sessions
are deleted every hour.

## Passwords are checked again

Every session proves its own password, and Viauna trusts a proof for 10 minutes:

- Once a mailbox's sync has used its password for 10 minutes, the next request logs in
  again to check it. If the server refuses, the sync stops and you're asked to sign in
  again. A connection refused for the password while syncing does the same.
- A session whose saved password differs from the one sync uses logs in with its own,
  and if that works, the sync's password is checked at once (at most once a minute).
- Admin rights are checked the same way, so they end within 10 minutes of the admin's
  password changing or the mailbox going. They belong to the mailbox in the admin page's
  address (`/u/1/admin`): another signed in beside it, admin or not, adds or takes away
  nothing.
- A mail server that can't be reached proves nothing either way: you see an error, and
  aren't signed out.

So after a password is changed in another app, a session still holding the old one is
refused within 10 minutes. Mail is always sent with the requesting session's own
password.

## Signing out

- **Signing out of one account** removes it from this browser's session. Signing out of
  the last one ends the session and clears the cookie.
- **Other browsers** stay signed in. Settings > Accounts lists them under **Where you're
  signed in** (below), and signs out any of them. Changing `SECRET_KEY` and restarting
  signs out everyone, everywhere.
- **Changing your password in Viauna** (Settings > Accounts) keeps this browser signed in
  with the new password, signs every other browser out of that mailbox (ending any
  session left empty), and restarts the mailbox's sync.
- **Open pages** stop receiving a signed-out mailbox's updates at the next event, or
  within 25 s; see [Live updates](./live-updates.md#signing-out-ends-the-stream).
- Signing out doesn't delete the mailbox's index or cached messages; see
  [Your data](./data.md#after-someone-stops-using-viauna).

## The list of browsers

Settings > Accounts lists every unexpired session that holds the mailbox, the browser
asking first, then the most recently used:

- **The browser** is named from its user agent ("Chrome on Mac"): the one it was last
  used with, and the one it signed in with if that differs. An iPad set to show desktop
  sites says it's a Mac.
- **Last used** comes from the session's last-used time, which is written at most once an
  hour (see [How long you stay signed in](#how-long-you-stay-signed-in)), so anything
  under an hour shows as "in the past hour". The address beside it is the one the session
  was last used from: each request compares its address and user agent with the last
  ones recorded, and writes them only when they differ. A cookie copied to another
  computer shows there as that computer's address and browser.
- **Signed in** is when the session started, and the address it started from. A session
  holding several mailboxes started when the first of them signed in.

The page gets a handle for each session (a hash of the session's key in the state
store, which never leaves the server), and signs out by it. **Sign out** takes this
mailbox out of that session: its saved password goes, and the session ends if no
mailbox is left in it. Other mailboxes signed in to that browser stay signed in. **Sign
out of all other browsers** does the same to every session but the one asking. Neither
needs the password, since each only takes a way in away. Open pages in the signed-out
browser stop getting the mailbox's updates within 25 seconds.

Signing a browser out doesn't change the password. If someone may know it, change it as
well: changing it signs out every other browser too.

## Sign-in limits

Viauna counts sign-in attempts before trying them, so a burst of parallel requests can't
slip under the limit:

- **20 attempts per client address, and 8 per login, every 15 minutes.** A successful
  sign-in doesn't count. One the mail server couldn't answer counts against the address
  but not the login.
- **5 password changes per mailbox every 15 minutes.** Every attempt that doesn't
  succeed counts: a wrong current password, or one your command, webhook or directory
  refused. They also count towards the address's 20.

The client address is the connection's, or with `TRUST_PROXY` on, the last
`X-Forwarded-For` entry, the one your proxy added. The counters are kept in memory, so a
restart resets them.
