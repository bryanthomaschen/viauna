# Two-step sign-in

How the second step works underneath. For using it, see
[Two-step sign-in](../using/two-step.md); for turning it on for a server, `TWO_STEP` in
[Configuration](../self-hosting/configuration.md).

## The codes

The codes are TOTP ([RFC 6238](https://www.rfc-editor.org/rfc/rfc6238)), the standard
every authenticator app follows, so nothing is sent anywhere to check one:

- When it's set up, Viauna makes a **secret**: 20 random bytes. The QR code holds it, as
  an `otpauth://totp/` address, and so does the key shown beside it (the same bytes in
  base32). The app stores it.
- Every 30 seconds, the app and the server each work out the same code on their own:
  HMAC-SHA1 of the secret and the number of 30-second periods since 1970, cut down to six
  digits ([RFC 4226](https://www.rfc-editor.org/rfc/rfc4226)). The phone doesn't need a
  connection, and Viauna doesn't ask any other service.
- Viauna takes the code for now, or for the 30 seconds either side, in case the phone's
  clock is a little off. Each candidate is compared in constant time.
- **Each code works once.** Viauna keeps the period of the last code it took, and takes
  only later ones, so a code seen over someone's shoulder can't be used again. Two
  sign-ins sending the same code at the same moment can't both have it: only one moves
  that period on.

Since the server has to work the code out, it needs the secret itself, not a hash of it.
It's kept **encrypted**, with AES-256-GCM under a key derived from the server secret
(`SECRET_KEY`, or `secret.key`), and bound to its mailbox, so a copy of the database alone
can't make codes, and one mailbox's secret can't be moved to another.

## Backup codes

The second step also takes one of the mailbox's [backup codes](./recovery.md#the-codes),
the same ones that reset a forgotten password. Each is used up once it's taken, and the
mailbox is emailed. Turning two-step sign-in on makes ten if the mailbox has none left.
Whoever holds them can get in without the phone, so they're treated as a spare key.

## Signing in

1. The password is checked with the mail server, as always.
2. If the mailbox has two-step sign-in on, the sign-in **waits**: Viauna gives the browser a
   token, and keeps the password, encrypted with a key that only that token carries
   (AES-256-GCM, as for [sessions](./sessions.md)). The state store keeps only the token's
   hash, so the database alone can't recover the password.
3. The browser sends the token back with the code. If it's right, the waiting sign-in is
   deleted and the session made, as a sign-in without a second step would be.

A waiting sign-in lasts ten minutes and five wrong codes; then it's deleted, and the person
starts again with their password. Waiting sign-ins that run out are cleared away every
five minutes.

Where it's **required** (`TWO_STEP=admins` for admins, `everyone` for all) and the mailbox
hasn't set it up, the waiting sign-in holds a new secret too. The browser shows its QR
code, and the first code from the app both proves the setup and finishes the sign-in. An
admin without it set up is asked to turn it on in Settings before the admin page opens.
Sessions made before it was required carry on; it applies from the next sign-in.

A login written in another case (`Ann@example.com`) is the same mailbox to most mail
servers, so Viauna signs it in to the account that mailbox already has, with its two-step
sign-in: it tries the password with that account's login, and only a mail server that
refuses (one that tells the two apart) gets a second account.

## What's kept

In the state store, for each mailbox with two-step sign-in on: its encrypted secret, when
it was turned on, and the period of the last code taken; and, while someone is setting up
a new app, the new secret, for 15 minutes. Turning it off deletes them. Waiting sign-ins
are kept as described above, for ten minutes at most. See [Your data](./data.md).

## When it's turned off

- **By the person**: with their password and a code (or a backup code). Not where it's
  required.
- **By an admin** (the admin page, or `viauna two-step off`), for someone who lost their
  phone and their codes. It's recorded in Recent changes, and the mailbox and its
  recovery address are emailed.
- **For the whole server** (`TWO_STEP=off`): nobody is asked for a code, but what people
  set up is kept, and asked for again if it's turned back on.

## What it doesn't protect

Only signing in to Viauna. Mail apps sign in to the mail server with the password alone,
because IMAP and SMTP can't ask for a code. Protecting those needs the mail server to
accept only app passwords, which is a later step
([design](https://github.com/bryanthomaschen/viauna/blob/main/design/mailbox-administration.md)).
And it applies only to mailboxes on the server's own mail server (`IMAP_HOST`), like
recovery: one on a server someone typed in at sign-in proves nothing to this server.
