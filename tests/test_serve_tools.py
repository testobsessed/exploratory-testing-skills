"""Checks serve-tools.py: it serves the in-page scripts to the page under test and saves
the JSON the page posts back into the records folder, and nothing else."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "skills" / "observe-visual" / "scripts"
SERVER = SCRIPTS / "serve-tools.py"
APP = "http://app.test:3000"


class ServeToolsCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.records = Path(self._tmp.name) / "records"
        self.proc = subprocess.Popen(
            [sys.executable, str(SERVER), "--allow-origin", APP, "--records", str(self.records),
             "--host", "127.0.0.1", "--port", "0", "--max-bytes", "2000"],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(self.stop)
        line = self.proc.stdout.readline()
        self.assertTrue(line, self.proc.stderr.read() if self.proc.poll() is not None else "no ready line")
        self.ready = json.loads(line)
        self.base = self.ready["base"]

    def stop(self) -> None:
        self.proc.terminate()
        self.proc.wait(timeout=10)
        for stream in (self.proc.stdout, self.proc.stderr):
            stream.close()

    def request(self, path: str, method: str = "GET", body: bytes | None = None,
                headers: dict | None = None, base: str | None = None) -> tuple[int, dict, bytes]:
        req = urllib.request.Request((base or self.base) + path, data=body, method=method,
                                     headers={"Origin": APP, **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=10) as res:
                return res.status, dict(res.headers), res.read()
        except urllib.error.HTTPError as error:
            with error:
                return error.code, dict(error.headers), error.read()


class ReadyLineTests(ServeToolsCase):
    def test_ready_line_lists_the_scripts_and_how_to_load_and_save(self) -> None:
        self.assertIn("visual-probes.js", self.ready["scripts"])
        self.assertIn("width-sweep.js", self.ready["scripts"])
        self.assertTrue(self.base.startswith("http://127.0.0.1:"))
        self.assertRegex(self.base, r"/[0-9a-f]{32}/$", "a random token guards every path")
        self.assertIn("visual-probes.js", self.ready["load"])
        self.assertIn("save/", self.ready["save"])
        self.assertEqual(self.ready["records"], str(self.records.resolve()))


class ServeTests(ServeToolsCase):
    def test_a_script_is_served_with_cors_for_the_app_origin(self) -> None:
        status, headers, body = self.request("visual-probes.js")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Access-Control-Allow-Origin"], APP)
        self.assertIn("javascript", headers["Content-Type"])
        self.assertEqual(body, (SCRIPTS / "visual-probes.js").read_bytes())

    def test_preflight_allows_the_app_and_private_network_access(self) -> None:
        status, headers, _ = self.request("save/x.json", method="OPTIONS",
                                          headers={"Access-Control-Request-Method": "POST",
                                                   "Access-Control-Request-Private-Network": "true"})
        self.assertEqual(status, 204)
        self.assertEqual(headers["Access-Control-Allow-Origin"], APP)
        self.assertEqual(headers["Access-Control-Allow-Private-Network"], "true")
        self.assertIn("POST", headers["Access-Control-Allow-Methods"])

    def test_nothing_outside_the_scripts_is_served(self) -> None:
        for path in ("serve-tools.py", "../SKILL.md", "..%2FSKILL.md", "nope.js", ""):
            with self.subTest(path=path):
                self.assertEqual(self.request(path)[0], 404)

    def test_a_wrong_token_is_not_found(self) -> None:
        root = self.base.rsplit("/", 2)[0] + "/"
        self.assertEqual(self.request("visual-probes.js", base=root + "0" * 32 + "/")[0], 404)
        self.assertEqual(self.request("visual-probes.js", base=root)[0], 404)


class SaveTests(ServeToolsCase):
    def test_a_post_is_saved_in_the_records_folder(self) -> None:
        status, headers, body = self.request("save/sweep-hub.json", method="POST", body=b'{"ok":true}')
        self.assertEqual(status, 201)
        self.assertEqual(headers["Access-Control-Allow-Origin"], APP)
        self.assertEqual(json.loads(body)["saved"], "sweep-hub.json")
        self.assertEqual((self.records / "sweep-hub.json").read_bytes(), b'{"ok":true}')

    def test_an_existing_record_is_never_overwritten(self) -> None:
        self.request("save/a.json", method="POST", body=b"1")
        status, _, body = self.request("save/a.json", method="POST", body=b"2")
        self.assertEqual(status, 201)
        self.assertEqual(json.loads(body)["saved"], "a-2.json")
        self.assertEqual((self.records / "a.json").read_bytes(), b"1")
        self.assertEqual((self.records / "a-2.json").read_bytes(), b"2")

    def test_unsafe_or_unexpected_names_are_refused(self) -> None:
        for name in ("..%2Fescape.json", "shot.png", ".hidden.json", "a%5Cb.json", "x" * 120 + ".json", "",
                     "a.json%0A", "con.json", "NUL.txt", "com1.json"):
            with self.subTest(name=name):
                self.assertEqual(self.request("save/" + name, method="POST", body=b"{}")[0], 400)
        self.assertEqual([p.name for p in self.records.iterdir()] if self.records.exists() else [], [])

    def test_a_body_over_the_limit_is_refused(self) -> None:
        status, _, body = self.request("save/big.json", method="POST", body=b"x" * 2001)
        self.assertEqual(status, 413)
        self.assertIn(b"2000", body)
        self.assertFalse((self.records / "big.json").exists())

    def test_a_post_from_another_origin_is_refused(self) -> None:
        status, _, _ = self.request("save/a.json", method="POST", body=b"{}", headers={"Origin": "http://evil.test"})
        self.assertEqual(status, 403)
        self.assertFalse((self.records / "a.json").exists())


class OriginSpellingTests(unittest.TestCase):
    def test_the_origin_is_normalised_as_browsers_send_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proc = subprocess.Popen([sys.executable, str(SERVER), "--allow-origin", "HTTP://App.Test:80/", "--records", tmp,
                                     "--host", "127.0.0.1", "--port", "0"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                base = json.loads(proc.stdout.readline())["base"]
                req = urllib.request.Request(base + "save/a.json", data=b"{}", method="POST", headers={"Origin": "http://app.test"})
                with urllib.request.urlopen(req, timeout=10) as res:
                    self.assertEqual(res.status, 201)
                    self.assertEqual(res.headers["Access-Control-Allow-Origin"], "http://app.test")
            finally:
                proc.terminate()
                proc.wait(timeout=10)
                proc.stdout.close()
                proc.stderr.close()


class ArgumentTests(unittest.TestCase):
    def test_an_allow_origin_that_is_not_a_plain_origin_is_refused(self) -> None:
        for origin in ("http://app.test/x", "http://user@app.test", "ftp://app.test", "http://app.test:99999"):
            with self.subTest(origin=origin), tempfile.TemporaryDirectory() as tmp:
                done = subprocess.run([sys.executable, str(SERVER), "--allow-origin", origin, "--records", tmp,
                                       "--port", "0"], capture_output=True, text=True, timeout=20, check=False)
                self.assertEqual(done.returncode, 2, done.stdout)
                self.assertIn("error:", done.stderr)
                self.assertIn("origin", done.stderr)


if __name__ == "__main__":
    unittest.main()
