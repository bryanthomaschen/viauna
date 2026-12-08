// New backup codes, shown once (Settings, and setting up two-step sign-in at sign-in):
// to copy, download or print.
import { toast } from "../lib/store";
import { Modal } from "./common";

/** The new backup codes, shown once: to copy, download or print. */
export function BackupCodes({ email, codes, use, onClose }: { email: string; codes: string[]; use: { reset: boolean; signIn: boolean }; onClose: () => void }) {
  const how =
    use.signIn && use.reset
      ? "Each can be used once: to sign in without your authenticator app, or under Forgot password? on the sign-in page."
      : use.signIn
        ? "Each can be used once, to sign in without your authenticator app."
        : "Each can be used once, under Forgot password? on the sign-in page.";
  const sheet = `Backup codes for ${email}\n${how}\n\n${codes.join("\n")}\n`;
  const download = () => {
    const url = URL.createObjectURL(new Blob([sheet], { type: "text/plain" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `backup-codes-${email}.txt` });
    a.click();
    URL.revokeObjectURL(url);
  };
  const print = () => {
    const w = window.open("", "_blank", "noopener=no,width=600,height=700");
    if (!w) return;
    const escape = (t: string) => t.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
    w.document.write(`<title>Backup codes</title><pre style="font: 16px/1.8 ui-monospace, monospace; padding: 24px">${escape(sheet)}</pre>`);
    w.document.close();
    w.print();
  };
  return (
    <Modal open onClose={onClose} title="Your backup codes">
      <p className="dialog-text" style={{ fontSize: 14 }}>
        Save these now: they won't be shown again. Each works once. Keep them somewhere safe, away from this computer.
      </p>
      <ol className="backup-codes" aria-label="Backup codes">
        {codes.map((c) => <li key={c}><code>{c}</code></li>)}
      </ol>
      <div className="buttons">
        <button type="button" className="btn btn-text" onClick={() => void navigator.clipboard.writeText(sheet).then(() => toast("Copied."))}>Copy</button>
        <button type="button" className="btn btn-text" onClick={download}>Download</button>
        <button type="button" className="btn btn-text" onClick={print}>Print</button>
        <button type="button" className="btn btn-primary" onClick={onClose}>I've saved them</button>
      </div>
    </Modal>
  );
}
