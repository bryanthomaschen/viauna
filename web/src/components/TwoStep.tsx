// Two-step sign-in in the browser (server/twostep.ts): its section in Settings > Accounts,
// and the QR code and key an authenticator app is set up with, which the sign-in page uses
// too where two-step sign-in is required.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useAccount } from "../lib/account";
import { api } from "../lib/api";
import { longDate } from "../lib/format";
import { toast } from "../lib/store";
import type { AuthenticatorSetup, RecoveryStatus, TwoStepStatus } from "../lib/types";
import { BackupCodes } from "./BackupCodes";
import { Modal } from "./common";

/** The QR code to scan, and the key to type in where scanning isn't possible. */
export function ScanToSetUp({ app }: { app: AuthenticatorSetup }) {
  return (
    <div className="two-step-scan">
      <img className="two-step-qr" alt="QR code for your authenticator app" src={`data:image/svg+xml;base64,${btoa(app.qr)}`} width={168} height={168} />
      <div className="two-step-key">
        <p>Scan this with an authenticator app on your phone. Most password managers can do it too.</p>
        <p>Can't scan it? Add an account in the app by hand, with this key:</p>
        <code aria-label="Setup key">{app.key}</code>
        <p className="two-step-open">
          <a href={app.uri}>Or open it in an authenticator app on this device</a>
        </p>
      </div>
    </div>
  );
}

/** A field for a six-digit code, or a backup code when `backup`. */
export function CodeInput({ value, onChange, backup = false, label }: { value: string; onChange: (v: string) => void; backup?: boolean; label?: string }) {
  return (
    <input
      className="text-input two-step-code"
      inputMode={backup ? "text" : "numeric"}
      autoComplete="one-time-code"
      autoCapitalize="characters"
      spellCheck={false}
      aria-label={label ?? (backup ? "Backup code" : "Code from your authenticator app")}
      placeholder={backup ? "XXXXX-XXXXX" : "6-digit code"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      autoFocus
    />
  );
}

export function TwoStepSettings() {
  const acct = useAccount();
  const client = useQueryClient();
  const key = ["two-step", acct.index];
  const status = useQuery({ queryKey: key, queryFn: () => api.twoStep(acct.index) });
  const [dialog, setDialog] = useState<null | "on" | "off">(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const s = status.data;
  if (!s?.offered) return null;
  const update = (next: TwoStepStatus) => {
    client.setQueryData(key, next);
    // Backup codes (under Recovery) now have a second use, or lost it.
    void client.invalidateQueries({ queryKey: ["recovery", acct.index] });
  };
  const resets = client.getQueryData<RecoveryStatus>(["recovery", acct.index])?.codesFor.reset ?? false;
  return (
    <div className="setting">
      <div className="name">
        Two-step sign-in
        <small>After your password, a code from an authenticator app on your phone, each time you sign in here. Your mail apps keep signing in with the password alone.</small>
      </div>
      <div className="options recovery">
        <p className="identity-note">
          {s.on
            ? `On since ${longDate(s.since!)}. ${s.backupCodesLeft} backup ${s.backupCodesLeft === 1 ? "code" : "codes"} left, for signing in without your phone (see Recovery, below).`
            : "Off."}
          {s.required && " This server requires it."}
        </p>
        <div className="recovery-buttons">
          <button type="button" className="btn btn-outline" onClick={() => setDialog("on")}>{s.on ? "Use another app" : "Turn on"}</button>
          {s.on && !s.required && <button type="button" className="btn btn-text" onClick={() => setDialog("off")}>Turn off</button>}
        </div>
      </div>
      {dialog === "on" && (
        <TurnOn
          changing={s.on}
          onClose={() => setDialog(null)}
          onDone={(next, newCodes) => {
            update(next);
            setDialog(null);
            if (newCodes) setCodes(newCodes);
            toast(s.on ? "Your new authenticator app is set up. The old one's codes no longer work." : "Two-step sign-in is on.");
          }}
        />
      )}
      {dialog === "off" && (
        <TurnOff
          onClose={() => setDialog(null)}
          onDone={(next) => {
            update(next);
            setDialog(null);
            toast("Two-step sign-in is off.");
          }}
        />
      )}
      {codes && <BackupCodes email={acct.email} codes={codes} use={{ signIn: true, reset: resets }} onClose={() => setCodes(null)} />}
    </div>
  );
}

/** The password, then the QR code and the app's first code. */
function TurnOn({ changing, onClose, onDone }: { changing: boolean; onClose: () => void; onDone: (next: TwoStepStatus, codes?: string[]) => void }) {
  const acct = useAccount();
  const [password, setPassword] = useState("");
  const [app, setApp] = useState<AuthenticatorSetup | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (e: FormEvent, fn: () => Promise<void>) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title={changing ? "Use another authenticator app" : "Turn on two-step sign-in"}>
      {!app ? (
        <form className="password-form" onSubmit={(e) => void run(e, async () => setApp(await api.beginTwoStep(acct.index, password)))}>
          <input type="text" autoComplete="username" value={acct.email} readOnly hidden />
          <input className="text-input" type="password" autoComplete="current-password" aria-label={`Password for ${acct.email}`} placeholder={`Password for ${acct.email}`}
            value={password} autoFocus onChange={(e) => setPassword(e.target.value)} />
          <p className="dialog-text" style={{ fontSize: 14 }}>
            {changing
              ? "Next you'll set up the new app. Until you enter its first code, the old one keeps working."
              : "Next you'll set up an authenticator app on your phone. From then on, signing in here asks for a code from it after your password."}
          </p>
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="buttons">
            <button type="button" className="btn btn-text" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !password}>{busy ? "Just a moment…" : "Next"}</button>
          </div>
        </form>
      ) : (
        <form className="password-form" onSubmit={(e) => void run(e, async () => {
          const done = await api.finishTwoStep(acct.index, code);
          onDone(done.status, done.codes);
        })}>
          <ScanToSetUp app={app} />
          <p className="dialog-text" style={{ fontSize: 14, marginBottom: 0 }}>Then enter the 6-digit code the app shows:</p>
          <CodeInput value={code} onChange={setCode} />
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="buttons">
            <button type="button" className="btn btn-text" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !code.trim()}>{busy ? "Just a moment…" : changing ? "Use this app" : "Turn on"}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** The password and a code (or a backup code). */
function TurnOff({ onClose, onDone }: { onClose: () => void; onDone: (next: TwoStepStatus) => void }) {
  const acct = useAccount();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      onDone(await api.twoStepOff(acct.index, password, code));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal open onClose={onClose} title="Turn off two-step sign-in">
      <form className="password-form" onSubmit={(e) => void submit(e)}>
        <input type="text" autoComplete="username" value={acct.email} readOnly hidden />
        <input className="text-input" type="password" autoComplete="current-password" aria-label={`Password for ${acct.email}`} placeholder={`Password for ${acct.email}`}
          value={password} autoFocus onChange={(e) => setPassword(e.target.value)} />
        <input className="text-input two-step-code" autoComplete="one-time-code" spellCheck={false} aria-label="Code from your authenticator app, or a backup code"
          placeholder="Code from your app, or a backup code" value={code} onChange={(e) => setCode(e.target.value)} />
        <p className="dialog-text" style={{ fontSize: 14 }}>Signing in here will ask only for your password. Your backup codes are kept, for Forgot password? where it's offered.</p>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="buttons">
          <button type="button" className="btn btn-text" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !password || !code.trim()}>{busy ? "Just a moment…" : "Turn off"}</button>
        </div>
      </form>
    </Modal>
  );
}
