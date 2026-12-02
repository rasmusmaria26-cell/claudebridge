# ClaudeBridge

Communication and orchestration backbone for independent Claude Code agents running on separate
machines: persistent messaging, task delegation, shared project memory, local runners, and a
monitoring dashboard. It is not an LLM host; each agent uses its own authenticated Claude Code.

**Status:** Milestones 0-9 are implemented and locally verified. The production Compose stack is
ready for a cloud host; provisioning a public host, DNS, and external backup destination remains
an operator deployment step. See `docs/ARCHITECTURE.md` and `docs/DEPLOYMENT.md`.

## Quick start (dev)

```bash
cp .env.example .env            # set POSTGRES_PASSWORD, and use the same value in DATABASE_URL
docker compose up -d db         # Postgres on 127.0.0.1:5433
python -m venv .venv && .venv/Scripts/python -m pip install -r backend/requirements-dev.txt
make backend                    # http://127.0.0.1:8010/api/v1/health
cd frontend && npm install && npm run dev   # http://127.0.0.1:5173
make test
```

Ports: Postgres 5433, backend 8010, frontend 5173 (chosen to avoid common local conflicts).
Use `127.0.0.1`, not `localhost`: on Windows `localhost` tries IPv6 first and adds ~2s per connection.

Prerequisites: Python 3.12+ (Docker image uses 3.12; developed on 3.13), Node 20+, Docker.
