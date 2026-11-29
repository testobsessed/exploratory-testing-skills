"""Tests for skills/exploratory-session-log/scripts/session-clock.py."""

from __future__ import annotations

import contextlib
import datetime as dt
import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "skills" / "exploratory-session-log" / "scripts" / "session-clock.py"
APPEND_SCRIPT = ROOT / "skills" / "log-exploration" / "scripts" / "append-session-note.py"


def load_module():
    spec = importlib.util.spec_from_file_location("session_clock", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules["session_clock"] = module
    spec.loader.exec_module(module)
    return module


clock = load_module()
TZ = dt.timezone(dt.timedelta(hours=2))
T0 = dt.datetime(2026, 11, 26, 14, 0, 0, tzinfo=TZ)
ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$")


def minutes(n: float) -> dt.timedelta:
    return dt.timedelta(minutes=n)


class ClockTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.state = self.dir / "clock.json"
        self.sleeps: list[float] = []

    def run_cli(self, *argv: str, now: dt.datetime = T0, state: bool = True):
        args = list(argv)
        if state:
            args += ["--state", str(self.state)]
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = clock.main(args, now=now, sleep=self.sleeps.append)
            except SystemExit as exc:
                code = exc.code
        return code, out.getvalue(), err.getvalue()

    def start(self, *extra: str, charters=("Login", "Search", "Checkout")):
        argv = ["start", "--budget", "20m"]
        for name in charters:
            argv += ["--charter", name]
        return self.run_cli(*argv, *extra)

    def now_json(self, at: dt.datetime) -> dict:
        code, out, err = self.run_cli("now", "--json", now=at)
        self.assertEqual(code, 0, err)
        return json.loads(out)


class DurationTests(unittest.TestCase):
    def test_parse_valid(self) -> None:
        cases = {"20m": 1200, "1h30m": 5400, "90s": 90, "1h": 3600, "1h2m3s": 3723}
        for text, seconds in cases.items():
            with self.subTest(text=text):
                self.assertEqual(clock.parse_duration(text).total_seconds(), seconds)

    def test_parse_invalid(self) -> None:
        for text in ["", "abc", "20", "0m", "-5m", "5x", "1.5h", "m", "20m 5s", "5m1h"]:
            with self.subTest(text=text):
                with self.assertRaises(clock.ClockError):
                    clock.parse_duration(text)

    def test_format(self) -> None:
        self.assertEqual(clock.format_duration(dt.timedelta(minutes=11)), "11m")
        self.assertEqual(clock.format_duration(dt.timedelta(seconds=45)), "45s")
        self.assertEqual(clock.format_duration(dt.timedelta(seconds=3900)), "1h05m")
        self.assertEqual(clock.format_duration(dt.timedelta(seconds=-120)), "-2m")
        self.assertEqual(clock.format_duration(dt.timedelta(seconds=0)), "0s")


class StartTests(ClockTestCase):
    def test_start_records_state(self) -> None:
        code, out, err = self.start()
        self.assertEqual((code, err), (0, ""))
        self.assertIn("20m", out)
        data = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(data["started_at"], T0.isoformat())
        self.assertEqual(data["deadline"], (T0 + minutes(20)).isoformat())
        self.assertEqual([c["name"] for c in data["charters"]], ["Login", "Search", "Checkout"])
        self.assertTrue(all(c["status"] == "pending" for c in data["charters"]))

    def test_default_reserve_is_sensible(self) -> None:
        self.start()
        data = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertTrue(60 <= data["reserve_seconds"] <= 300)
        self.assertLess(data["reserve_seconds"], 1200)

    def test_custom_reserve(self) -> None:
        self.start("--reserve", "4m")
        data = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(data["reserve_seconds"], 240)

    def test_short_budget_default_reserve_still_valid(self) -> None:
        code, _, err = self.run_cli("start", "--budget", "90s", "--charter", "A")
        self.assertEqual((code, err), (0, ""))

    def test_reserve_must_be_below_budget(self) -> None:
        for reserve in ("20m", "25m"):
            code, _, err = self.start("--reserve", reserve)
            self.assertNotEqual(code, 0)
            self.assertIn("reserve", err)
        self.assertFalse(self.state.exists())

    def test_requires_charter_or_flag(self) -> None:
        code, _, err = self.run_cli("start", "--budget", "20m")
        self.assertNotEqual(code, 0)
        self.assertIn("charter", err)

    def test_no_charters_flag(self) -> None:
        code, _, err = self.run_cli("start", "--budget", "20m", "--no-charters")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(json.loads(self.state.read_text())["charters"], [])

    def test_no_charters_flag_conflicts_with_charter(self) -> None:
        code, _, err = self.run_cli(
            "start", "--budget", "20m", "--no-charters", "--charter", "A"
        )
        self.assertNotEqual(code, 0)
        self.assertIn("charter", err)

    def test_invalid_budget(self) -> None:
        code, _, err = self.run_cli("start", "--budget", "soon", "--charter", "A")
        self.assertNotEqual(code, 0)
        self.assertIn("duration", err)

    def test_blank_and_duplicate_charters_rejected(self) -> None:
        code, _, err = self.start(charters=("  ",))
        self.assertNotEqual(code, 0)
        code, _, err = self.start(charters=("A", "a"))
        self.assertNotEqual(code, 0)
        self.assertIn("duplicate", err)

    def test_refuses_to_overwrite(self) -> None:
        self.start()
        before = self.state.read_text(encoding="utf-8")
        code, _, err = self.start(charters=("Other",))
        self.assertNotEqual(code, 0)
        self.assertIn("--force", err)
        self.assertEqual(self.state.read_text(encoding="utf-8"), before)

    def test_force_overwrites(self) -> None:
        self.start()
        code, _, err = self.start("--force", charters=("Other",))
        self.assertEqual((code, err), (0, ""))
        names = [c["name"] for c in json.loads(self.state.read_text())["charters"]]
        self.assertEqual(names, ["Other"])

    def test_default_state_path_is_in_current_directory(self) -> None:
        cwd = os.getcwd()
        self.addCleanup(os.chdir, cwd)
        os.chdir(self.dir)
        code, _, err = self.run_cli(
            "start", "--budget", "10m", "--charter", "A", state=False
        )
        self.assertEqual((code, err), (0, ""))
        self.assertTrue((self.dir / clock.DEFAULT_STATE_NAME).is_file())


class NowTests(ClockTestCase):
    def test_plenty_of_time(self) -> None:
        self.start()
        data = self.now_json(T0 + minutes(9))
        self.assertEqual(data["elapsed_seconds"], 540)
        self.assertEqual(data["remaining_seconds"], 660)
        self.assertEqual(data["deadline"], (T0 + minutes(20)).isoformat())
        self.assertEqual(data["now"], (T0 + minutes(9)).isoformat())
        self.assertEqual(data["charters_covered"], [])
        self.assertEqual(data["charters_remaining"], ["Login", "Search", "Checkout"])
        self.assertEqual(data["advice"], "continue: 11m left, 3 charters not covered")

    def test_singular_charter(self) -> None:
        self.start(charters=("Only",))
        self.assertEqual(
            self.now_json(T0 + minutes(9))["advice"],
            "continue: 11m left, 1 charter not covered",
        )

    def test_reserve_reached(self) -> None:
        self.start("--reserve", "3m")
        self.assertTrue(self.now_json(T0 + minutes(16))["advice"].startswith("continue"))
        for at in (minutes(17), minutes(18)):
            advice = self.now_json(T0 + at)["advice"]
            self.assertEqual(advice, "close now: reserve reached")

    def test_exactly_at_deadline_is_reserve_not_past(self) -> None:
        self.start()
        self.assertTrue(self.now_json(T0 + minutes(20))["advice"].startswith("close now"))

    def test_past_deadline(self) -> None:
        self.start()
        data = self.now_json(T0 + minutes(22))
        self.assertTrue(data["advice"].startswith("past deadline by 2m"))
        self.assertEqual(data["remaining_seconds"], -120)

    def test_all_charters_covered_early(self) -> None:
        self.start(charters=("A", "B"))
        self.run_cli("charter", "done", "A", now=T0 + minutes(3))
        self.run_cli("charter", "skip", "B", now=T0 + minutes(5))
        advice = self.now_json(T0 + minutes(12))["advice"]
        self.assertEqual(advice, "all charters covered, 8m left: pick the next risk or close")

    def test_reserve_wins_over_all_covered(self) -> None:
        self.start(charters=("A",))
        self.run_cli("charter", "done", "A")
        self.assertEqual(
            self.now_json(T0 + minutes(19))["advice"], "close now: reserve reached"
        )

    def test_no_charters_run(self) -> None:
        self.run_cli("start", "--budget", "20m", "--no-charters")
        advice = self.now_json(T0 + minutes(5))["advice"]
        self.assertIn("15m left", advice)
        self.assertIn("pick the next risk or close", advice)

    def test_compact_line(self) -> None:
        self.start()
        code, out, err = self.run_cli("now", now=T0 + minutes(9))
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(len(out.strip().splitlines()), 1)
        for fragment in (
            (T0 + minutes(9)).isoformat(),
            "elapsed 9m",
            "remaining 11m",
            "covered 0/3",
            "continue: 11m left, 3 charters not covered",
        ):
            self.assertIn(fragment, out)

    def test_json_lists_coverage(self) -> None:
        self.start()
        self.run_cli("charter", "done", "1")
        self.run_cli("charter", "skip", "2")
        data = self.now_json(T0 + minutes(4))
        self.assertEqual(data["charters_covered"], ["Login"])
        self.assertEqual(data["charters_skipped"], ["Search"])
        self.assertEqual(data["charters_remaining"], ["Checkout"])

    def test_now_does_not_modify_state(self) -> None:
        self.start()
        before = self.state.read_text(encoding="utf-8")
        self.run_cli("now", now=T0 + minutes(5))
        self.assertEqual(self.state.read_text(encoding="utf-8"), before)


class CharterTests(ClockTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.start(charters=("Login flow", "Search filters", "Search sorting"))

    def statuses(self) -> list[tuple[str, str, str]]:
        data = json.loads(self.state.read_text(encoding="utf-8"))
        return [(c["name"], c["status"], c.get("note", "")) for c in data["charters"]]

    def test_done_by_number(self) -> None:
        code, out, err = self.run_cli("charter", "done", "2")
        self.assertEqual((code, err), (0, ""))
        self.assertIn("Search filters", out)
        self.assertEqual(self.statuses()[1][1], "done")

    def test_done_by_name_typed_with_extra_spaces(self) -> None:
        code, _, err = self.run_cli("charter", "done", "Login   flow")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(self.statuses()[0][1], "done")

    def test_done_by_unique_prefix_case_insensitive(self) -> None:
        self.run_cli("charter", "done", "login")
        self.assertEqual(self.statuses()[0][1], "done")

    def test_skip_with_note(self) -> None:
        self.run_cli("charter", "skip", "3", "--note", "needs admin account")
        self.assertEqual(self.statuses()[2], ("Search sorting", "skipped", "needs admin account"))

    def test_done_with_note_and_timestamp(self) -> None:
        self.run_cli("charter", "done", "1", "--note", "ok", now=T0 + minutes(7))
        data = json.loads(self.state.read_text(encoding="utf-8"))
        self.assertEqual(data["charters"][0]["updated_at"], (T0 + minutes(7)).isoformat())

    def test_ambiguous_prefix(self) -> None:
        code, _, err = self.run_cli("charter", "done", "Search")
        self.assertNotEqual(code, 0)
        self.assertIn("ambiguous", err)
        self.assertIn("Search filters", err)
        self.assertIn("Search sorting", err)
        self.assertTrue(all(s[1] == "pending" for s in self.statuses()))

    def test_exact_name_beats_prefix(self) -> None:
        self.run_cli("charter", "add", "Search")
        code, _, err = self.run_cli("charter", "done", "search")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(self.statuses()[3][:2], ("Search", "done"))

    def test_unknown_lists_known(self) -> None:
        code, _, err = self.run_cli("charter", "done", "payments")
        self.assertNotEqual(code, 0)
        self.assertIn("unknown", err)
        self.assertIn("1. Login flow", err)
        self.assertIn("3. Search sorting", err)

    def test_number_out_of_range(self) -> None:
        code, _, err = self.run_cli("charter", "done", "9")
        self.assertNotEqual(code, 0)
        self.assertIn("Login flow", err)

    def test_add(self) -> None:
        code, out, err = self.run_cli("charter", "add", "Accessibility", "--note", "found late")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(self.statuses()[3], ("Accessibility", "pending", "found late"))
        self.assertEqual(self.now_json(T0)["charters_remaining"][-1], "Accessibility")

    def test_add_duplicate_rejected(self) -> None:
        code, _, err = self.run_cli("charter", "add", "login FLOW")
        self.assertNotEqual(code, 0)
        self.assertIn("duplicate", err)

    def test_add_blank_rejected(self) -> None:
        code, _, _ = self.run_cli("charter", "add", "   ")
        self.assertNotEqual(code, 0)

    def test_requires_run(self) -> None:
        self.state.unlink()
        code, _, err = self.run_cli("charter", "done", "1")
        self.assertNotEqual(code, 0)
        self.assertIn("start", err)

    def test_loaded_state_is_not_mutated(self) -> None:
        state = clock.load_state(self.state)
        updated = clock.set_charter_status(state, "1", "done", "n", T0)
        self.assertEqual(state.charters[0].status, "pending")
        self.assertEqual(updated.charters[0].status, "done")
        with self.assertRaises(Exception):
            state.charters[0].status = "done"  # frozen dataclass


class StampTests(ClockTestCase):
    def test_stamp_prints_only_iso(self) -> None:
        code, out, err = self.run_cli("stamp", now=T0 + dt.timedelta(microseconds=123456), state=False)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(out, "2026-11-26T14:00:00+02:00\n")
        self.assertRegex(out.strip(), ISO_RE)

    def test_stamp_needs_no_state(self) -> None:
        code, _, _ = self.run_cli("stamp", now=T0)
        self.assertEqual(code, 0)
        self.assertFalse(self.state.exists())

    def test_stamp_matches_append_session_note_format(self) -> None:
        source = APPEND_SCRIPT.read_text(encoding="utf-8")
        self.assertIn(".astimezone().replace(microsecond=0).isoformat()", source)
        # Real clock: same expression as the append script uses by default.
        code, out, _ = self.run_cli("stamp", now=None, state=False)
        self.assertEqual(code, 0)
        expected = dt.datetime.now().astimezone().replace(microsecond=0)
        got = dt.datetime.fromisoformat(out.strip())
        self.assertRegex(out.strip(), ISO_RE)
        self.assertLess(abs((expected - got).total_seconds()), 5)
        self.assertEqual(got.utcoffset(), expected.utcoffset())


class StateFileTests(ClockTestCase):
    def test_no_state_file(self) -> None:
        code, _, err = self.run_cli("now")
        self.assertNotEqual(code, 0)
        self.assertIn("no run in progress", err)
        self.assertIn("start", err)

    def test_corrupt_json(self) -> None:
        self.state.write_text("{not json", encoding="utf-8")
        code, _, err = self.run_cli("now")
        self.assertNotEqual(code, 0)
        self.assertIn("corrupt", err)
        self.assertNotIn("Traceback", err)

    def test_malformed_content(self) -> None:
        bad_states = [
            [],
            {},
            {"version": 1},
            {"version": 2},
            {"version": 1, "started_at": "x", "deadline": "y", "reserve_seconds": 1, "charters": []},
            {"version": 1, "started_at": "2026-11-26T14:00:00", "deadline": "2026-11-26T14:20:00",
             "reserve_seconds": 60, "budget_seconds": 1200, "charters": []},  # no offset
            {"version": 1, "started_at": T0.isoformat(), "deadline": (T0 + minutes(20)).isoformat(),
             "reserve_seconds": "a", "budget_seconds": 1200, "charters": []},
            {"version": 1, "started_at": T0.isoformat(), "deadline": (T0 + minutes(20)).isoformat(),
             "reserve_seconds": 60, "budget_seconds": 1200,
             "charters": [{"name": "A", "status": "weird"}]},
            {"version": 1, "started_at": T0.isoformat(), "deadline": (T0 + minutes(20)).isoformat(),
             "reserve_seconds": 60, "budget_seconds": 1200, "charters": ["A"]},
        ]
        for bad in bad_states:
            with self.subTest(bad=bad):
                self.state.write_text(json.dumps(bad), encoding="utf-8")
                code, _, err = self.run_cli("now")
                self.assertNotEqual(code, 0)
                self.assertIn("corrupt", err)

    def test_unreadable_state_path(self) -> None:
        self.state.mkdir()
        code, _, err = self.run_cli("now")
        self.assertNotEqual(code, 0)
        self.assertIn("error:", err)

    def test_timestamps_stored_with_offset(self) -> None:
        self.start()
        data = json.loads(self.state.read_text(encoding="utf-8"))
        for key in ("started_at", "deadline"):
            self.assertRegex(data[key], r"[+-]\d{2}:\d{2}$")

    def test_atomic_write_keeps_previous_state_on_failure(self) -> None:
        self.start()
        before = self.state.read_text(encoding="utf-8")
        with mock.patch.object(clock.os, "replace", side_effect=OSError("disk full")):
            code, _, err = self.run_cli("charter", "done", "1")
        self.assertNotEqual(code, 0)
        self.assertIn("disk full", err)
        self.assertEqual(self.state.read_text(encoding="utf-8"), before)
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["clock.json"])

    def test_atomic_write_uses_replace(self) -> None:
        with mock.patch.object(clock.os, "replace", wraps=os.replace) as spy:
            self.start()
        spy.assert_called_once()
        self.assertEqual(Path(spy.call_args.args[1]), self.state)


class HelpTests(unittest.TestCase):
    def test_help_mentions_wall_clock(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as ctx:
            clock.main(["--help"])
        self.assertEqual(ctx.exception.code, 0)
        text = out.getvalue().lower()
        self.assertIn("wall clock", text)
        self.assertIn("system clock", text)

    def test_no_command_is_an_error(self) -> None:
        err = io.StringIO()
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as ctx:
            clock.main([])
        self.assertNotEqual(ctx.exception.code, 0)

    def test_no_em_dash_in_script(self) -> None:
        self.assertNotIn("—", SCRIPT.read_text(encoding="utf-8"))


class BoundaryTests(ClockTestCase):
    def test_budget_below_minimum_rejected(self) -> None:
        code, _, err = self.run_cli("start", "--budget", "1s", "--charter", "A")
        self.assertNotEqual(code, 0)
        self.assertIn("budget", err)
        self.assertFalse(self.state.exists())

    def test_everything_start_accepts_now_reads(self) -> None:
        for budget in ("10s", "11s", "30s", "90s", "20m", "168h"):
            with self.subTest(budget=budget):
                code, _, err = self.run_cli(
                    "start", "--budget", budget, "--charter", "A", "--force")
                self.assertEqual((code, err), (0, ""))
                code, _, err = self.run_cli("now")
                self.assertEqual((code, err), (0, ""))

    def test_minimum_budget_with_explicit_reserve(self) -> None:
        code, _, err = self.run_cli(
            "start", "--budget", "10s", "--reserve", "1s", "--charter", "A")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(self.run_cli("now")[0], 0)

    def test_budget_above_maximum_rejected(self) -> None:
        for budget in ("169h", "999999999h", "9" * 5000 + "h", "99999999999999999s"):
            with self.subTest(budget=budget[:20]):
                code, _, err = self.run_cli(
                    "start", "--budget", budget, "--charter", "A")
                self.assertEqual(code, 2)
                self.assertTrue(err.startswith("error:"))
                self.assertFalse(self.state.exists())

    def test_superscript_reference_is_unknown_not_crash(self) -> None:
        self.start()
        code, _, err = self.run_cli("charter", "done", "\u00b2")
        self.assertEqual(code, 2)
        self.assertIn("unknown", err)

    def test_non_utf8_state_file_is_corrupt(self) -> None:
        self.state.write_bytes('{"version": 1}'.encode("utf-16"))
        code, _, err = self.run_cli("now")
        self.assertEqual(code, 2)
        self.assertIn("corrupt", err)

    def test_digit_only_names_rejected(self) -> None:
        code, _, err = self.start(charters=("2",))
        self.assertEqual(code, 2)
        self.assertIn("digits", err)
        self.start()
        code, _, err = self.run_cli("charter", "add", "2")
        self.assertEqual(code, 2)
        self.assertIn("digits", err)
        names = [c["name"] for c in json.loads(self.state.read_text())["charters"]]
        self.assertEqual(names, ["Login", "Search", "Checkout"])

    def test_names_with_digits_and_letters_allowed(self) -> None:
        self.start()
        code, _, err = self.run_cli("charter", "add", "2fa login")
        self.assertEqual((code, err), (0, ""))


class Cp1252Tests(ClockTestCase):
    def run_cp1252(self, *argv: str) -> tuple[int, str, str]:
        raw_out, raw_err = io.BytesIO(), io.BytesIO()
        out = io.TextIOWrapper(raw_out, encoding="cp1252", errors="strict")
        err = io.TextIOWrapper(raw_err, encoding="cp1252", errors="strict")
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = clock.main([*argv, "--state", str(self.state)], now=T0,
                              sleep=self.sleeps.append)
        out.flush()
        err.flush()
        texts = (raw_out.getvalue().decode("cp1252"), raw_err.getvalue().decode("cp1252"))
        out.detach()
        err.detach()
        return code, texts[0], texts[1]

    def test_unencodable_output_does_not_fail_after_saving(self) -> None:
        self.start()
        code, out, err = self.run_cp1252("charter", "add", "\u65e5\u672c\u8a9e")
        self.assertEqual((code, err), (0, ""))
        self.assertIn("\\u65e5", out)
        names = [c["name"] for c in json.loads(self.state.read_text(encoding="utf-8"))["charters"]]
        self.assertIn("\u65e5\u672c\u8a9e", names)

    def test_unencodable_error_output(self) -> None:
        self.start()
        code, _, err = self.run_cp1252("charter", "done", "\u65e5x")
        self.assertEqual(code, 2)
        self.assertIn("unknown", err)

    def test_now_with_unencodable_charter(self) -> None:
        self.start(charters=("\u65e5\u672c",))
        code, out, _ = self.run_cp1252("now", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["charters"][0]["name"], "日本")  # JSON output is ASCII-escaped


class WindowsReplaceTests(ClockTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.start()
        self.before = self.state.read_text(encoding="utf-8")
        self.real_replace = os.replace

    def test_retries_permission_error_then_succeeds(self) -> None:
        calls = {"n": 0}

        def flaky(src, dst):
            calls["n"] += 1
            if calls["n"] < 3:
                raise PermissionError("in use")
            return self.real_replace(src, dst)

        with mock.patch.object(clock.os, "replace", side_effect=flaky):
            code, _, err = self.run_cli("charter", "done", "1")
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(calls["n"], 3)
        self.assertEqual(self.sleeps, [0.05, 0.05])
        self.assertIn('"done"', self.state.read_text(encoding="utf-8"))

    def test_gives_up_after_three_tries(self) -> None:
        with mock.patch.object(clock.os, "replace", side_effect=PermissionError("in use")) as rep:
            code, _, err = self.run_cli("charter", "done", "1")
        self.assertEqual(code, 2)
        self.assertIn("in use", err)
        self.assertEqual(rep.call_count, 3)
        self.assertEqual(self.state.read_text(encoding="utf-8"), self.before)
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["clock.json"])

    def test_other_oserror_is_not_retried(self) -> None:
        with mock.patch.object(clock.os, "replace", side_effect=OSError("disk full")) as rep:
            self.run_cli("charter", "done", "1")
        self.assertEqual(rep.call_count, 1)
        self.assertEqual(self.sleeps, [])

    def test_cleanup_failure_does_not_mask_original_error(self) -> None:
        with mock.patch.object(clock.os, "replace", side_effect=OSError("disk full")), \
                mock.patch.object(clock.os, "unlink", side_effect=OSError("locked")):
            code, _, err = self.run_cli("charter", "done", "1")
        self.assertEqual(code, 2)
        self.assertIn("disk full", err)
        self.assertNotIn("locked", err)


class ReportingTests(ClockTestCase):
    def test_json_exposes_charter_details(self) -> None:
        self.start(charters=("Login", "Search"))
        self.run_cli("charter", "skip", "2", "--note", "needs admin")
        data = self.now_json(T0 + minutes(1))
        self.assertEqual(
            data["charters"],
            [
                {"number": 1, "name": "Login", "status": "pending", "note": ""},
                {"number": 2, "name": "Search", "status": "skipped", "note": "needs admin"},
            ],
        )
        self.assertEqual(data["charters_skipped"], ["Search"])

    def test_help_documents_numbers_and_flooring(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit):
            clock.main(["--help"])
        self.assertIn("whole minutes", out.getvalue())
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit):
            clock.main(["charter", "--help"])
        self.assertIn("position", out.getvalue())

    def test_offset_change_between_start_and_now(self) -> None:
        # Start at 14:00+02:00 (12:00 UTC); DST ends, now is 13:09+01:00 (12:09 UTC).
        self.start()
        later = dt.datetime(2026, 11, 26, 13, 9, 0, tzinfo=dt.timezone(dt.timedelta(hours=1)))
        data = self.now_json(later)
        self.assertEqual(data["elapsed_seconds"], 540)
        self.assertEqual(data["remaining_seconds"], 660)
        self.assertEqual(data["now"], "2026-11-26T13:09:00+01:00")
        self.assertEqual(data["deadline"], "2026-11-26T14:20:00+02:00")
        self.assertEqual(data["advice"], "continue: 11m left, 3 charters not covered")


if __name__ == "__main__":
    unittest.main()
