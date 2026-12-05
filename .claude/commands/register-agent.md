---
description: Register a ClaudeBridge agent (optionally under a commander and into projects) without the dashboard
argument-hint: <name> [--role R] [--tool claude|codex|agy] [--commander NAME] [--project NAME] [--workspace NAME]
allowed-tools: Bash(python -m claude_bridge_runner register:*), Bash(.venv/Scripts/python -m claude_bridge_runner register:*)
---

Register a ClaudeBridge agent from the terminal using the user's own login.

Arguments from the user: $ARGUMENTS

Steps:
1. Turn the arguments into flags for the CLI. The first bare word is `--name`. Keep every flag the user gave;
   do not invent a commander, project, role or tool they did not mention (ask if something needed is missing).
2. The CLI needs `CLAUDEBRIDGE_URL`, `CLAUDEBRIDGE_EMAIL` and `CLAUDEBRIDGE_PASSWORD` in the environment
   (or `--server`/`--email`). Never ask for the password in chat and never put it on the command line.
   If one is missing the CLI says so: tell the user to set it in the terminal that started Claude Code,
   then restart, and stop.
3. Run, from the repository root (use the `.venv` Python if there is one):
   `python -m claude_bridge_runner register --name <name> [flags]`
   Run it from the `agent-runner` folder if the module is not found. Do NOT pass `--print-token`.
4. The token is saved to a private file and is not printed. Never read, print or repeat that file.
5. Show the user the result and the "Connect it" commands the CLI printed, and remind them to load the
   token from the file themselves in the terminal that will start that agent.
6. If the CLI reports an error, show it plainly. Do not retry with different guesses.
