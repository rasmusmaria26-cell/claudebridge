"""Writes runner.toml without clobbering what the user edited.

`setup` owns two fenced blocks and nothing else:
  - a TOP block of scalar keys (TOML needs top-level keys before any table), written first;
  - an END block of `[executors.<kind>]` tables, written last.
Everything between and around them is the user's and is preserved byte for byte, including comments.
`[[projects]]` entries are appended outside both blocks ("yours to edit") and never rewritten; a re-run
only adds a project whose id is not already in the file. If the user's own text already defines a key or
table setup would write, the user's value wins and is reported as kept.
"""

import json
import re
import tomllib
from dataclasses import dataclass, field
from datetime import date

TOP_BEGIN = (
    "# >>> claude-bridge-runner setup: managed keys (edit OUTSIDE this block; it is rewritten) >>>"
)
TOP_END = "# <<< claude-bridge-runner setup: managed keys <<<"
END_BEGIN = "# >>> claude-bridge-runner setup: managed executors (edit OUTSIDE this block; it is rewritten) >>>"
END_END = "# <<< claude-bridge-runner setup: managed executors <<<"
_BLOCK = re.compile(
    r"^# >>> claude-bridge-runner setup: managed (?:keys|executors).*?^# <<< claude-bridge-runner setup: managed (?:keys|executors) <<<\r?\n?",
    re.S | re.M,
)


class ConfigWriteError(Exception):
    pass


def toml_value(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int | float):
        return str(v)
    if isinstance(v, str):
        return json.dumps(v)  # JSON string escapes are valid TOML basic strings
    if isinstance(v, list | tuple):
        return "[" + ", ".join(toml_value(x) for x in v) + "]"
    raise TypeError(f"cannot render {type(v).__name__} as TOML")


@dataclass
class MergeResult:
    text: str
    kept: list[str] = field(default_factory=list)  # user-owned keys/tables setup left alone
    added_projects: list[str] = field(default_factory=list)
    skipped_projects: list[str] = field(default_factory=list)


def strip_blocks(text: str) -> str:
    return _BLOCK.sub("", text)


def merge_config(
    existing: str | None,
    *,
    top: dict,
    executors: dict[str, dict],
    projects: list[dict],
    today: str | None = None,
) -> MergeResult:
    user_text = strip_blocks(existing or "").strip("\n")
    try:
        parsed = tomllib.loads(user_text) if user_text else {}
    except tomllib.TOMLDecodeError as exc:
        raise ConfigWriteError(
            f"runner.toml is not valid TOML outside the managed blocks: {exc}"
        ) from None

    res = MergeResult(text="")
    own_top = {}
    for k, v in top.items():
        if k in parsed:
            res.kept.append(k)
        else:
            own_top[k] = v
    own_exec = {}
    for kind, table in executors.items():
        if kind in (parsed.get("executors") or {}):
            res.kept.append(f"executors.{kind}")
        else:
            own_exec[kind] = table

    have_ids = {str(p.get("id")) for p in parsed.get("projects", [])}
    day = today or date.today().isoformat()
    project_text = []
    for p in projects:
        if str(p["id"]) in have_ids:
            res.skipped_projects.append(str(p["id"]))
            continue
        res.added_projects.append(str(p["id"]))
        have_ids.add(str(p["id"]))
        lines = [f"# added by `claude-bridge-runner setup` on {day}; yours to edit", "[[projects]]"]
        lines += [f"{k} = {toml_value(v)}" for k, v in p.items()]
        project_text.append("\n".join(lines))

    parts = []
    if not existing:
        parts.append("# ClaudeBridge host runner. No token here: it is stored in the OS keyring.")
    if own_top:
        body = "\n".join(f"{k} = {toml_value(v)}" for k, v in own_top.items())
        parts.append(f"{TOP_BEGIN}\n{body}\n{TOP_END}")
    if user_text:
        parts.append(user_text)
    parts.extend(project_text)
    if own_exec:
        body = "\n\n".join(
            f"[executors.{kind}]\n" + "\n".join(f"{k} = {toml_value(v)}" for k, v in table.items())
            for kind, table in own_exec.items()
        )
        parts.append(f"{END_BEGIN}\n{body}\n{END_END}")
    res.text = "\n\n".join(parts) + "\n"
    try:
        tomllib.loads(res.text)
    except tomllib.TOMLDecodeError as exc:  # never hand back a file the runner cannot read
        raise ConfigWriteError(f"internal error: generated runner.toml is invalid: {exc}") from None
    return res
