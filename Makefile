# Windows: run from Git Bash. Venv python path differs on Linux/macOS (.venv/bin/python).
PY ?= .venv/Scripts/python

up:        ; docker compose up -d db
down:      ; docker compose down
backend:   ; cd backend && ../$(PY) -m uvicorn app.main:app --reload --port 8010
frontend:  ; cd frontend && npm run dev
test:      ; cd backend && ../$(PY) -m pytest -q
lint:      ; cd backend && ../.venv/Scripts/ruff check . && cd ../frontend && npm run typecheck
