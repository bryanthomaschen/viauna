# Two-step sign-in

> [!NOTE]
> Needs Viauna 0.8 or newer. If you don't see **Two-step sign-in** in Settings >
> Accounts, the server's administrator has turned it off.

With two-step sign-in, signing in to Viauna asks for two things: your password, and then
a six-digit code from an authenticator app on your phone. Someone who learns your
password still can't sign in here without your phone.

Most password managers can make these codes too, as can dedicated authenticator apps.
Any app that supports "TOTP" works.

## Turning it on

1. Open **Settings > Accounts**, and under **Two-step sign-in** choose **Turn on**.
2. Enter your password.
3. In your authenticator app, add an account and scan the QR code. If you can't scan it,
   type in the key shown beside it. On a phone, **Or open it in an authenticator app on
   this device** adds it in one tap, if your app supports that.
4. Enter the six-digit code the app shows, and choose **Turn on**.

If you don't have backup codes yet, ten are made now and shown once: copy, download or
print them, and keep them somewhere safe, away from your phone. Your mailbox gets an email
saying two-step sign-in was turned on.

Some servers require two-step sign-in, for admins or for everyone. Then the sign-in page
walks you through these same steps the next time you sign in, before you get to your mail.

## Signing in

After your password, enter the code your app shows now. Codes change every 30 seconds;
each works once. If you've just used one, wait for the next.

**No phone?** Choose **Use a backup code**, and enter one of yours (in capitals or not,
with or without the dash). Each works once, and your mailbox gets an email saying one was
used. You can see how many are left in Settings > Accounts, and make new ones under
Recovery.

After five wrong codes, start again with your password.

## A new phone

Choose **Use another app** in Settings > Accounts, and set up the new phone the same way.
Until you enter its first code, the old one keeps working; after that, only the new one
does. Lost your phone? Sign in with a backup code first.

## Turning it off

Choose **Turn off**, and enter your password and a code from your app (or a backup code).
Your backup codes are kept. Where the server requires two-step sign-in, it can't be
turned off, only moved to another app.

## Lost your phone and your codes?

Ask whoever runs your mail. They can turn two-step sign-in off for your mailbox, after
checking it's really you; you and your recovery address are emailed when they do. Then
sign in with your password, and set it up again.

## What it doesn't cover

Two-step sign-in protects signing in to Viauna. Your other mail apps (on your phone,
Outlook, Thunderbird and so on) still sign in with your password alone, because the
protocols they use, IMAP and SMTP, can't ask for a code. So a strong password, used
nowhere else, still matters.

How it works underneath: [Two-step sign-in](../how-it-works/two-step.md).
