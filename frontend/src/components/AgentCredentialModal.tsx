import { useState } from "react";
import { Button, CopyBox, Modal } from "./ui";
import { serverOrigin } from "../services/endpoints";

export function CodeSnippet({ label, code }: { label: string; code: string }) {
  const [copied, setCopied] = useState(false);
  function copy() {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }
  return (
    <div className="liquid-glass-soft overflow-hidden rounded-xl">
      <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-2">
        <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted">{label}</span>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-ink/90">{code}</pre>
    </div>
  );
}

export default function AgentCredentialModal({
  agent,
  token,
  onClose,
}: {
  agent: string;
  token: string;
  onClose: () => void;
}) {
  const server = serverOrigin();
  // The real token is filled in on purpose: an empty $VARIABLE silently produced a broken config before.
  return (
    <Modal open title={`Credential for ${agent}`} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>I've saved it</Button>}>
      <p className="text-sm text-muted">This token is shown only once. It can't be retrieved later, only rotated. Copy a ready-made command below, or the token itself.</p>
      <CopyBox value={token} label="Agent token" />
      <CodeSnippet
        label="Connect Claude Code (any shell)"
        code={`claude mcp add --transport http claudebridge ${server}/mcp --header "Authorization: Bearer ${token}"`}
      />
      <p className="text-xs text-faint">Already added claudebridge before? Run <span className="font-mono">claude mcp remove claudebridge</span> first, then restart Claude Code.</p>
      <CodeSnippet
        label="Hook environment (PowerShell)"
        code={`$env:CLAUDEBRIDGE_URL = "${server}"
$env:CLAUDEBRIDGE_TOKEN = "${token}"`}
      />
      <CodeSnippet
        label="Hook environment (bash / zsh)"
        code={`export CLAUDEBRIDGE_URL="${server}"
export CLAUDEBRIDGE_TOKEN="${token}"`}
      />
      <p className="text-xs text-faint">These commands contain the secret: don't paste them into chat or commit them. Hook setup: docs/RUNNER_SETUP.md.</p>
    </Modal>
  );
}
