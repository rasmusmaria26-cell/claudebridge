"""Stand-in for `codex` / `agy` used ONLY by automated tests (no model calls, no cost).

FAKE_CLI_MODE: ok | fail | slow | silent. Each call appends a JSON record to FAKE_CLAUDE_LOG.
Codex-style calls (`exec ... --output-last-message FILE -`) read the prompt from stdin and write
the last message to FILE; agy-style calls (`--print PROMPT`) print the answer on stdout.
"""

import json
import os
import sys
import time

mode = os.environ.get("FAKE_CLI_MODE", "ok")
argv = sys.argv[1:]
is_codex = "exec" in argv
stdin_text = sys.stdin.read() if is_codex else ""

log = os.environ.get("FAKE_CLAUDE_LOG")
if log:
    with open(log, "a", encoding="utf-8") as fh:
        fh.write(
            json.dumps(
                {
                    "argv": argv,
                    "cwd": os.getcwd(),
                    "stdin": stdin_text,
                    "token_in_env": "CLAUDEBRIDGE_AGENT_TOKEN" in os.environ,
                }
            )
            + "\n"
        )

if mode == "slow":
    time.sleep(60)
if mode == "fail":
    print("boom", file=sys.stderr)
    sys.exit(3)

answer = "" if mode == "silent" else "Implemented it."
if is_codex:
    path = argv[argv.index("--output-last-message") + 1]
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(answer)
    print("codex noise on stdout")
else:
    print(answer)
