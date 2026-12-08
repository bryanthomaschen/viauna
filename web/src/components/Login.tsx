import { useQueryClient } from "@tanstack/react-query";
import { CircleAlert, Lock } from "lucide-react";
import { type FormEvent, useState } from "react";
import { api } from "../lib/api";
import { navigate } from "../lib/router";
import type { AppConfig, SessionAccount, WaitingSignIn } from "../lib/types";
import { BackupCodes } from "./BackupCodes";
import { CodeInput, ScanToSetUp } from "./TwoStep";

export function Login({ config, adding, accounts }: { config: AppConfig | undefined; adding: boolean; accounts: SessionAccount[] }) {
  const client = useQueryClient();
  // ?email= from a link meant for a mailbox not signed in here.
  const [email, setEmail] = useState(() => new URLSearchParams(location.search).get("email") ?? "");
  const [password, setPassword] = useState("");
  const [username, setUsername] = useState("");
  const [imap, setImap] = useState({ host: "", port: 993, security: "tls" });
  const [smtp, setSmtp] = useState({ host: "", port: 465, security: "tls" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The password was right, and a second step comes next (two-step sign-in).
  const [waiting, setWaiting] = useState<WaitingSignIn | null>(null);
  // Backup codes made as two-step sign-in was set up here, shown once before going in.
  const [made, setMade] = useState<{ codes: string[]; index: number; email: string } | null>(null);
  const appName = config?.appName ?? "Viauna";

  const enter = async (index: number) => {
    await client.invalidateQueries({ queryKey: ["session"] });
    navigate(`/u/${index}/inbox`, { replace: true });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const custom = config?.customServers && imap.host ? { imap, smtp: { ...smtp, host: smtp.host || imap.host } } : {};
      const res = await api.login({ email, password, username: username || undefined, add: adding, ...custom });
      setPassword("");
      if (res.twoStep) setWaiting(res.twoStep);
      else await enter(res.index);
    } catch (err) {
      setError((err as Error).message);
      setPassword("");
    } finally {
      setBusy(false);
    }
  };

  const foot = (
    <div className="login-foot">
      {appName} {config?.version ? `v${config.version}` : ""} · open-source webmail ·{" "}
      <a href="https://www.gnu.org/licenses/agpl-3.0.html" target="_blank" rel="noopener noreferrer">AGPL-3.0</a>
    </div>
  );

  if (waiting) {
    return (
      <div className="login-page">
        <SecondStep
          waiting={waiting}
          adding={adding}
          appName={appName}
          onRestart={() => setWaiting(null)}
          onDone={(index, codes) => (codes ? setMade({ codes, index, email: waiting.email }) : void enter(index))}
        />
        {foot}
        {made && <BackupCodes email={made.email} codes={made.codes} use={{ signIn: true, reset: !!config?.recovery?.codes }} onClose={() => void enter(made.index)} />}
      </div>
    );
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={submit}>
        <div>
          <img src="/favicon.svg" alt="" width={48} height={48} />
          <h1>{adding ? "Add another account" : "Sign in"}</h1>
          <p className="lead">to continue to {appName}</p>
          {adding && accounts.length > 0 && (
            <p style={{ color: "var(--text-3)", marginTop: 24 }}>
              Signed in as {accounts.map((a) => a.email).join(", ")}.{" "}
              <a href="/u/0/inbox" onClick={(e) => { e.preventDefault(); navigate("/u/0/inbox"); }}>Back to your inbox</a>
            </p>
          )}
        </div>
        <div className="login-form">
          <input className="text-input" type="email" autoComplete="username" placeholder="Email address" aria-label="Email address"
            value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
          <input className="text-input" type="password" autoComplete="current-password" placeholder="Password" aria-label="Password"
            value={password} onChange={(e) => setPassword(e.target.value)} required />
          {config?.recovery?.offered && (
            <a className="forgot-link" href="/forgot" onClick={(e) => {
              e.preventDefault();
              navigate(`/forgot${email ? `?email=${encodeURIComponent(email)}` : ""}`);
            }}>Forgot password?</a>
          )}
          {error && (
            <div className="error" role="alert"><CircleAlert size={16} /> {error}</div>
          )}
          {config?.customServers && (
            <details>
              <summary>Server settings</summary>
              <p style={{ fontSize: 13, color: "var(--text-3)" }}>Leave blank to use this server's default.</p>
              <input className="text-input" placeholder="Username (if not your email address)" aria-label="Username"
                value={username} onChange={(e) => setUsername(e.target.value)} />
              {(["IMAP", "SMTP"] as const).map((kind) => {
                const v = kind === "IMAP" ? imap : smtp;
                const set = kind === "IMAP" ? setImap : setSmtp;
                return (
                  <div className="servers" key={kind}>
                    <input className="text-input" placeholder={`${kind} server`} aria-label={`${kind} server`} value={v.host} onChange={(e) => set({ ...v, host: e.target.value })} />
                    <input className="text-input" type="number" aria-label={`${kind} port`} value={v.port} onChange={(e) => set({ ...v, port: Number(e.target.value) })} />
                    <select className="text-input" aria-label={`${kind} security`} value={v.security} onChange={(e) => set({ ...v, security: e.target.value })}>
                      <option value="tls">SSL/TLS</option>
                      <option value="starttls">STARTTLS</option>
                    </select>
                  </div>
                );
              })}
            </details>
          )}
          <div className="buttons">
            <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-3)" }}>
              <Lock size={14} /> Your password is encrypted and only usable with this browser's session.
            </span>
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Signing in…" : "Next"}</button>
          </div>
        </div>
      </form>
      {foot}
    </div>
  );
}

/**
 * After a right password: a code from the authenticator app or a backup code; or, where
 * this server requires two-step sign-in and it isn't set up, the QR code to set it up with.
 */
function SecondStep({ waiting, adding, appName, onRestart, onDone }: {
  waiting: WaitingSignIn;
  adding: boolean;
  appName: string;
  onRestart: () => void;
  onDone: (index: number, codes?: string[]) => void;
}) {
  const [code, setCode] = useState("");
  const [backup, setBackup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const setup = waiting.kind === "setup";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.twoStepSignIn(waiting.token, code, adding);
      onDone(res.index, res.codes);
    } catch (err) {
      setError((err as Error).message);
      setCode("");
      setBusy(false);
    }
  };
  return (
    <form className="login-card" onSubmit={(e) => void submit(e)}>
      <div>
        <img src="/favicon.svg" alt="" width={48} height={48} />
        <h1>{setup ? "Set up two-step sign-in" : "Two-step sign-in"}</h1>
        <p className="lead">{waiting.email}</p>
      </div>
      <div className="login-form">
        {setup ? (
          <>
            <p className="two-step-lead">{appName} asks for a code from an authenticator app after your password. Set one up to continue.</p>
            <ScanToSetUp app={waiting.app!} />
            <p className="two-step-lead">Then enter the 6-digit code it shows:</p>
          </>
        ) : (
          <p className="two-step-lead">{backup ? "Enter one of your backup codes. Each works once." : "Enter the 6-digit code from your authenticator app."}</p>
        )}
        <CodeInput key={backup ? "backup" : "app"} value={code} onChange={setCode} backup={backup} />
        {!setup && (
          <button type="button" className="btn btn-text two-step-switch" onClick={() => {
            setBackup(!backup);
            setCode("");
            setError(null);
          }}>{backup ? "Use your authenticator app" : "Use a backup code"}</button>
        )}
        {error && (
          <div className="error" role="alert"><CircleAlert size={16} /> {error}</div>
        )}
        <div className="buttons">
          <button type="button" className="btn btn-text" onClick={onRestart}>Start again</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !code.trim()}>{busy ? "Checking…" : "Next"}</button>
        </div>
      </div>
    </form>
  );
}
