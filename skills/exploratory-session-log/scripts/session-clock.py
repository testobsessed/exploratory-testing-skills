#!/usr/bin/env python3
"""Single time source for an exploratory session: budget, deadline, coverage.

The explorer calls this one command for anything about time, so every log time
comes from the same clock and the time budget is used, not only capped.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import json
import os
import re
import sys
import tempfile
import time
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Callable, Sequence

DEFAULT_STATE_NAME = ".session-clock.json"
STATE_VERSION = 1
STATUSES = ("pending", "done", "skipped")
DURATION_RE = re.compile(r"^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$")
MIN_RESERVE_SECONDS = 60
MAX_RESERVE_SECONDS = 300
RESERVE_FRACTION = 0.10
MIN_BUDGET = dt.timedelta(seconds=10)
MAX_BUDGET = dt.timedelta(days=7)
REPLACE_TRIES = 3
REPLACE_PAUSE_SECONDS = 0.05

HELP_DESCRIPTION = """\
Session clock for exploratory testing: one command for anything about time.

It informs, it never enforces: the explorer decides what to do with the advice.

Clock: this tool reads the system wall clock, because the state must survive
across separate processes. If the system clock is changed during a run
(manual change, time sync jump), elapsed and remaining figures shift with it.
Use `stamp` for every log time so all entries share this one clock.

The advice text floors to whole minutes ("11m left"); the `remaining` and
`remaining_seconds` figures are exact.
"""


class ClockError(Exception):
    """A user-facing error: bad input, missing or corrupt state."""


@dataclass(frozen=True)
class Charter:
    name: str
    status: str = "pending"
    note: str = ""
    updated_at: dt.datetime | None = None


@dataclass(frozen=True)
class RunState:
    started_at: dt.datetime
    deadline: dt.datetime
    budget_seconds: int
    reserve_seconds: int
    charters: tuple[Charter, ...]


# ---------------------------------------------------------------- durations


def parse_duration(text: str) -> dt.timedelta:
    match = DURATION_RE.match(text.strip()) if text.strip() else None
    if not match or not any(match.groups()):
        raise ClockError(f"invalid duration {text!r}: use forms like 20m, 1h30m, 90s")
    try:
        hours, mins, secs = (int(part or 0) for part in match.groups())
        total = dt.timedelta(hours=hours, minutes=mins, seconds=secs)
    except (ValueError, OverflowError):
        raise ClockError(f"invalid duration {text[:20]!r}...: value too large") from None
    if total <= dt.timedelta(0):
        raise ClockError(f"invalid duration {text!r}: must be greater than zero")
    return total


def format_duration(delta: dt.timedelta) -> str:
    total = round(abs(delta.total_seconds()))
    hours, rest = divmod(total, 3600)
    mins, secs = divmod(rest, 60)
    if hours:
        text = f"{hours}h{mins:02d}m"
    elif mins:
        text = f"{mins}m"
    else:
        return f"{'-' if delta < dt.timedelta(0) else ''}{secs}s"
    if secs and not hours:
        text += f"{secs}s"
    return f"{'-' if delta < dt.timedelta(0) else ''}{text}"


def coarse(delta: dt.timedelta) -> dt.timedelta:
    seconds = abs(delta.total_seconds())
    if seconds >= 60:
        seconds = seconds // 60 * 60
    return dt.timedelta(seconds=seconds)


def default_reserve(budget: dt.timedelta) -> dt.timedelta:
    wanted = min(max(budget.total_seconds() * RESERVE_FRACTION, MIN_RESERVE_SECONDS),
                 MAX_RESERVE_SECONDS)
    return dt.timedelta(seconds=int(min(wanted, budget.total_seconds() // 2)))


# ------------------------------------------------------------ state storage


def _aware(value: object, field: str) -> dt.datetime:
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a string")
    parsed = dt.datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError(f"{field} has no UTC offset")
    return parsed


def _charter_from_json(raw: object) -> Charter:
    if not isinstance(raw, dict) or not isinstance(raw.get("name"), str):
        raise ValueError("charter entry must be an object with a name")
    if raw.get("status") not in STATUSES:
        raise ValueError(f"charter status must be one of {STATUSES}")
    note = raw.get("note", "")
    if not isinstance(note, str):
        raise ValueError("charter note must be a string")
    updated = raw.get("updated_at")
    return Charter(raw["name"], raw["status"], note,
                   None if updated is None else _aware(updated, "updated_at"))


def state_from_json(data: object) -> RunState:
    if not isinstance(data, dict) or data.get("version") != STATE_VERSION:
        raise ValueError("unsupported or missing version")
    seconds = []
    for key in ("budget_seconds", "reserve_seconds"):
        value = data.get(key)
        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            raise ValueError(f"{key} must be a positive integer")
        seconds.append(value)
    charters = data.get("charters")
    if not isinstance(charters, list):
        raise ValueError("charters must be a list")
    return RunState(
        started_at=_aware(data.get("started_at"), "started_at"),
        deadline=_aware(data.get("deadline"), "deadline"),
        budget_seconds=seconds[0],
        reserve_seconds=seconds[1],
        charters=tuple(_charter_from_json(item) for item in charters),
    )


def state_to_json(state: RunState) -> dict[str, object]:
    return {
        "version": STATE_VERSION,
        "started_at": state.started_at.isoformat(),
        "deadline": state.deadline.isoformat(),
        "budget_seconds": state.budget_seconds,
        "reserve_seconds": state.reserve_seconds,
        "charters": [
            {"name": c.name, "status": c.status, "note": c.note,
             "updated_at": c.updated_at.isoformat() if c.updated_at else None}
            for c in state.charters
        ],
    }


def load_state(path: Path) -> RunState:
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise ClockError(
            f"no run in progress: {path} not found; run `session-clock start` first"
        ) from None
    except UnicodeDecodeError:
        raise ClockError(
            f"state file {path} is corrupt (not valid UTF-8); fix it or restart "
            "with `start --force`"
        ) from None
    except OSError as exc:
        raise ClockError(f"cannot read state file {path}: {exc}") from exc
    try:
        return state_from_json(json.loads(text))
    except ValueError as exc:  # JSONDecodeError is a ValueError
        raise ClockError(
            f"state file {path} is corrupt ({exc}); fix it or restart with "
            "`start --force`"
        ) from exc


def replace_with_retry(src: str, dst: Path, sleep: Callable[[float], None]) -> None:
    """os.replace, retrying briefly on PermissionError (Windows: file in use)."""
    for attempt in range(1, REPLACE_TRIES + 1):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == REPLACE_TRIES:
                raise
            sleep(REPLACE_PAUSE_SECONDS)


def save_state(path: Path, state: RunState,
               sleep: Callable[[float], None] = time.sleep) -> None:
    """Write atomically: temporary file in the same directory, then replace."""
    payload = json.dumps(state_to_json(state), indent=2) + "\n"
    tmp_name = ""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp",
                                        dir=path.parent)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(payload)
        replace_with_retry(tmp_name, path, sleep)
    except OSError as exc:
        if tmp_name:
            with contextlib.suppress(OSError):
                os.unlink(tmp_name)
        raise ClockError(f"cannot write state file {path}: {exc}") from exc


# ------------------------------------------------------------- pure logic


def clean_name(name: str) -> str:
    cleaned = " ".join(name.split())
    if not cleaned:
        raise ClockError("charter name must not be blank")
    if cleaned.isascii() and cleaned.isdigit():
        raise ClockError(f"charter name {cleaned!r} is only digits; a number selects "
                         "a charter by position, so name it with some text")
    return cleaned


def check_unique(names: Sequence[str]) -> None:
    seen: set[str] = set()
    for name in names:
        if name.casefold() in seen:
            raise ClockError(f"duplicate charter: {name!r}")
        seen.add(name.casefold())


def build_state(budget: dt.timedelta, reserve: dt.timedelta | None,
                names: Sequence[str], no_charters: bool, now: dt.datetime) -> RunState:
    if not MIN_BUDGET <= budget <= MAX_BUDGET:
        raise ClockError(f"budget must be between {format_duration(MIN_BUDGET)} "
                         f"and {format_duration(MAX_BUDGET)}")
    reserve = default_reserve(budget) if reserve is None else reserve
    if reserve >= budget:
        raise ClockError(f"reserve ({format_duration(reserve)}) must be smaller "
                         f"than the budget ({format_duration(budget)})")
    if names and no_charters:
        raise ClockError("use either --charter or --no-charters, not both")
    if not names and not no_charters:
        raise ClockError("give at least one --charter, or --no-charters for none")
    cleaned = tuple(clean_name(n) for n in names)
    check_unique(cleaned)
    return RunState(now, now + budget, int(budget.total_seconds()),
                    int(reserve.total_seconds()),
                    tuple(Charter(n, updated_at=now) for n in cleaned))


def list_charters(state: RunState) -> str:
    if not state.charters:
        return "  (no charters)"
    return "\n".join(f"  {i}. {c.name} [{c.status}]"
                     for i, c in enumerate(state.charters, 1))


def resolve_charter(state: RunState, ref: str) -> int:
    known = f"known charters:\n{list_charters(state)}"
    ref = " ".join(ref.split())  # names are stored with whitespace collapsed (clean_name)
    if ref.isascii() and ref.isdigit():
        index = int(ref) - 1
        if 0 <= index < len(state.charters):
            return index
        raise ClockError(f"unknown charter number {ref}; {known}")
    names = [c.name.casefold() for c in state.charters]
    if ref.casefold() in names:
        return names.index(ref.casefold())
    hits = [i for i, n in enumerate(names) if ref and n.startswith(ref.casefold())]
    if len(hits) == 1:
        return hits[0]
    if hits:
        raise ClockError(f"ambiguous charter {ref!r}; {known}")
    raise ClockError(f"unknown charter {ref!r}; {known}")


def set_charter_status(state: RunState, ref: str, status: str, note: str,
                       now: dt.datetime) -> RunState:
    index = resolve_charter(state, ref)
    changed = replace(state.charters[index], status=status, note=note, updated_at=now)
    charters = state.charters[:index] + (changed,) + state.charters[index + 1:]
    return replace(state, charters=charters)


def add_charter(state: RunState, name: str, note: str, now: dt.datetime) -> RunState:
    cleaned = clean_name(name)
    check_unique([c.name for c in state.charters] + [cleaned])
    added = Charter(cleaned, note=note, updated_at=now)
    return replace(state, charters=state.charters + (added,))


def advise(state: RunState, now: dt.datetime) -> str:
    remaining = state.deadline - now
    pending = sum(1 for c in state.charters if c.status == "pending")
    left = format_duration(coarse(remaining))
    if remaining < dt.timedelta(0):
        return f"past deadline by {left}: close now"
    if remaining <= dt.timedelta(seconds=state.reserve_seconds):
        return "close now: reserve reached"
    if pending == 0:
        label = "all charters covered" if state.charters else "no charters listed"
        return f"{label}, {left} left: pick the next risk or close"
    noun = "charter" if pending == 1 else "charters"
    return f"continue: {left} left, {pending} {noun} not covered"


def snapshot(state: RunState, now: dt.datetime) -> dict[str, object]:
    def names(status: str) -> list[str]:
        return [c.name for c in state.charters if c.status == status]

    return {
        "now": now.isoformat(),
        "started_at": state.started_at.isoformat(),
        "deadline": state.deadline.isoformat(),
        "elapsed": format_duration(now - state.started_at),
        "elapsed_seconds": round((now - state.started_at).total_seconds()),
        "remaining": format_duration(state.deadline - now),
        "remaining_seconds": round((state.deadline - now).total_seconds()),
        "reserve_seconds": state.reserve_seconds,
        "charters": [
            {"number": i, "name": c.name, "status": c.status, "note": c.note}
            for i, c in enumerate(state.charters, 1)
        ],
        "charters_covered": names("done"),
        "charters_skipped": names("skipped"),
        "charters_remaining": names("pending"),
        "advice": advise(state, now),
    }


def compact_line(info: dict[str, object], total: int) -> str:
    covered = len(info["charters_covered"])  # type: ignore[arg-type]
    return (f"{info['now']} | elapsed {info['elapsed']} | remaining "
            f"{info['remaining']} | deadline {info['deadline']} | "
            f"covered {covered}/{total} | {info['advice']}")


# ----------------------------------------------------------------- commands


def cmd_start(args: argparse.Namespace, now: dt.datetime,
              sleep: Callable[[float], None]) -> str:
    if args.state.exists() and not args.force:
        raise ClockError(f"a run already exists in {args.state}; "
                         "pass --force to replace it")
    reserve = parse_duration(args.reserve) if args.reserve else None
    state = build_state(parse_duration(args.budget), reserve, args.charter,
                        args.no_charters, now)
    save_state(args.state, state, sleep)
    return (f"started {now.isoformat()}, budget {args.budget}, deadline "
            f"{state.deadline.isoformat()}, reserve "
            f"{format_duration(dt.timedelta(seconds=state.reserve_seconds))}, "
            f"{len(state.charters)} charters")


def cmd_now(args: argparse.Namespace, now: dt.datetime,
              sleep: Callable[[float], None]) -> str:
    state = load_state(args.state)
    info = snapshot(state, now)
    if args.json:
        return json.dumps(info, indent=2)
    return compact_line(info, len(state.charters))


def cmd_stamp(args: argparse.Namespace, now: dt.datetime,
              sleep: Callable[[float], None]) -> str:
    return now.isoformat()


def cmd_charter(args: argparse.Namespace, now: dt.datetime,
              sleep: Callable[[float], None]) -> str:
    state = load_state(args.state)
    if args.action == "add":
        updated = add_charter(state, args.name, args.note, now)
        label = updated.charters[-1].name
    else:
        status = "done" if args.action == "done" else "skipped"
        updated = set_charter_status(state, args.name, status, args.note, now)
        label = updated.charters[resolve_charter(state, args.name)].name
    save_state(args.state, updated, sleep)
    pending = sum(1 for c in updated.charters if c.status == "pending")
    return f"{args.action}: {label} ({pending} not covered)"


# ---------------------------------------------------------------------- CLI


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="session-clock", description=HELP_DESCRIPTION,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--state", type=Path, default=Path(DEFAULT_STATE_NAME),
        help=f"state file (default: ./{DEFAULT_STATE_NAME}, so run it from the "
             "record directory)")
    sub = parser.add_subparsers(dest="command", required=True)

    start = sub.add_parser("start", parents=[common], help="begin a run")
    start.add_argument("--budget", required=True, help="total time, e.g. 20m, 1h30m")
    start.add_argument("--reserve", help="time kept for summary and report "
                       "(default: 10%% of budget, between 1m and 5m)")
    start.add_argument("--charter", action="append", default=[], help="repeatable")
    start.add_argument("--no-charters", action="store_true",
                       help="explicitly start without charters")
    start.add_argument("--force", action="store_true",
                       help="replace a run already in progress")
    start.set_defaults(func=cmd_start)

    now = sub.add_parser("now", parents=[common], help="time, coverage and advice")
    now.add_argument("--json", action="store_true", help="machine-readable output")
    now.set_defaults(func=cmd_now)

    stamp = sub.add_parser("stamp", parents=[common],
                           help="print only the ISO timestamp for log entries")
    stamp.set_defaults(func=cmd_stamp)

    charter = sub.add_parser("charter", parents=[common], help="update coverage")
    charter.add_argument("action", choices=("done", "skip", "add"))
    charter.add_argument("name", help="a number selects a charter by position "
                         "(1 is the first); otherwise an exact name or unique "
                         "prefix (the new name for add; digit-only names are "
                         "refused)")
    charter.add_argument("--note", default="", help="optional short note")
    charter.set_defaults(func=cmd_charter)
    return parser


def current_time() -> dt.datetime:
    """Same expression append-session-note.py uses for its default timestamp."""
    return dt.datetime.now().astimezone().replace(microsecond=0)


def make_output_robust() -> None:
    """Never let an unencodable character fail a command that already ran."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            with contextlib.suppress(OSError, ValueError):
                reconfigure(errors="backslashreplace")


def main(argv: Sequence[str] | None = None, now: dt.datetime | None = None,
         sleep: Callable[[float], None] = time.sleep) -> int:
    make_output_robust()
    args = build_parser().parse_args(argv)
    moment = current_time() if now is None else now.replace(microsecond=0)
    handler: Callable[..., str] = args.func
    try:
        print(handler(args, moment, sleep))
    except ClockError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
