"""Serve the in-page scripts of observe-visual to the page under test, and save the JSON
the page posts back into the records folder.

The scripts are too long to paste into a browser tool's JavaScript call, and long results
come back cut. Run this in the shell, then in the page:

    (0, eval)(await (await fetch(BASE + 'visual-probes.js')).text());
    await fetch(BASE + 'save/survey-hub.json', { method: 'POST', body: JSON.stringify(result) });

BASE is the "base" of the ready line. It holds a random token: without it nothing answers.
Only the .js files next to this script are served. A save writes one .json or .txt file of
at most --max-bytes into --records and never overwrites: an existing name gets -2, -3...
Cross-origin access is granted to --allow-origin only.

Prints one JSON line when ready, then runs until stopped (Ctrl+C). Exit code 2 and one
`error:` line when it cannot start.
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import re
import secrets
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

SCRIPTS_DIR = Path(__file__).resolve().parent
DEFAULT_PORT = 8765
DEFAULT_MAX_BYTES = 5_000_000
MAX_SAVES = 2000
SAVE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(json|txt)")
# Windows opens a device, not a file, for these names whatever the extension.
RESERVED = re.compile(r"(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?", re.IGNORECASE)
LOOPBACK = "127.0.0.1"
DEFAULT_PORTS = {"http": 80, "https": 443}
READ_TIMEOUT_S = 30


class ServeError(Exception):
    pass


def parse_origin(text: str) -> str:
    """The origin as a browser sends it: lower case, no default port, IPv6 in brackets."""
    parts = urlsplit(text.strip())
    scheme = parts.scheme.lower()
    try:
        port = parts.port
    except ValueError:
        port = -1
    if (scheme not in DEFAULT_PORTS or not parts.hostname or parts.username is not None or port == -1
            or parts.path not in ("", "/") or parts.query or parts.fragment):
        raise ServeError(f"--allow-origin must be an origin such as http://localhost:3000, with no path or user (got {text!r})")
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    return f"{scheme}://{host}" + (f":{port}" if port not in (None, DEFAULT_PORTS[scheme]) else "")


def default_host(origin: str) -> str:
    """The app's own address when it is a literal IP or localhost, so the browser sees no
    request to a more private network than the page's; else loopback."""
    host = urlsplit(origin).hostname or ""
    if host == "localhost":
        return LOOPBACK
    try:
        return str(ipaddress.ip_address(host))
    except ValueError:
        return LOOPBACK


def served_scripts() -> dict[str, Path]:
    return {path.name: path for path in sorted(SCRIPTS_DIR.glob("*.js"))}


def write_new(records: Path, name: str, body: bytes) -> Path:
    """Write into a file that did not exist (name, name-2, name-3...), never through a link."""
    stem, suffix = Path(name).stem, Path(name).suffix
    for n in range(1, MAX_SAVES + 2):
        target = records / (name if n == 1 else f"{stem}-{n}{suffix}")
        try:
            with target.open("xb") as handle:
                handle.write(body)
            return target
        except FileExistsError:
            continue
    raise OSError(f"no free name left for {name}")


class Handler(BaseHTTPRequestHandler):
    server_version = "observe-visual-tools"
    timeout = READ_TIMEOUT_S  # a client that stalls cannot hold a thread forever
    config: dict = {}

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - signature of the base class
        pass  # one ready line on stdout, nothing else

    def cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", self.config["origin"])
        self.send_header("Vary", "Origin")
        self.send_header("Cache-Control", "no-store")

    def reply(self, status: int, body: bytes = b"", kind: str = "text/plain; charset=utf-8") -> None:
        self.send_response(status)
        self.cors()
        if body:
            self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def route(self) -> str | None:
        """The path after the token, or None when the token is missing or wrong."""
        parts = urlsplit(self.path).path.split("/", 2)  # ["", token, rest]
        if len(parts) < 3 or not secrets.compare_digest(parts[1].encode(), self.config["token"].encode()):
            return None
        return parts[2]

    def do_OPTIONS(self) -> None:  # noqa: N802 - http.server naming
        self.send_response(204)
        self.cors()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        if self.headers.get("Access-Control-Request-Private-Network") == "true":
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        rest = self.route()
        script = self.config["scripts"].get(rest) if rest else None
        if script is None:
            self.reply(404, b"not found")
            return
        self.reply(200, script.read_bytes(), "text/javascript; charset=utf-8")

    def do_POST(self) -> None:  # noqa: N802
        rest = self.route()
        if rest is None or not rest.startswith("save/"):
            self.reply(404, b"not found")
            return
        origin = self.headers.get("Origin")
        if origin is not None and origin != self.config["origin"]:
            self.reply(403, f"only {self.config['origin']} may save".encode())
            return
        name = unquote(rest[len("save/"):])  # a POST without Origin is allowed: the token guards it
        if not SAVE_NAME.fullmatch(name) or RESERVED.fullmatch(name):
            self.reply(400, b"name must be letters, digits, '.', '-' or '_', at most 100 characters, ending in .json or .txt")
            return
        self.save(name)

    def save(self, name: str) -> None:
        limit = self.config["max_bytes"]
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self.reply(411, b"Content-Length is required")
            return
        if length < 0 or length > limit:
            self.reply(413, f"body of {length} bytes is over the limit of {limit} bytes".encode())
            return
        body = self.rfile.read(length)
        if len(body) != length:
            self.reply(400, f"body ended after {len(body)} of {length} bytes; nothing saved".encode())
            return
        with self.config["lock"]:
            if self.config["saves"] >= MAX_SAVES:
                self.reply(507, f"already {MAX_SAVES} saves; restart the server".encode())
                return
            target = write_new(self.config["records"], name, body)
            self.config["saves"] += 1
        self.reply(201, json.dumps({"saved": target.name, "bytes": length}).encode(), "application/json")


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--allow-origin", required=True, help="origin of the page under test, e.g. http://localhost:3000")
    parser.add_argument("--records", required=True, type=Path, help="folder where posted results are saved (created if missing)")
    parser.add_argument("--host", help="address to listen on; default: the app's address when it is an IP or localhost, else 127.0.0.1")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"port; 0 picks a free one (default {DEFAULT_PORT})")
    parser.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES, help=f"largest body a save accepts (default {DEFAULT_MAX_BYTES})")
    return parser.parse_args(argv)


def start(args: argparse.Namespace) -> ThreadingHTTPServer:
    origin = parse_origin(args.allow_origin)
    if not 0 <= args.port <= 65535:
        raise ServeError(f"--port must be from 0 to 65535 (got {args.port})")
    if args.max_bytes < 1:
        raise ServeError(f"--max-bytes must be at least 1 (got {args.max_bytes})")
    records = args.records.resolve()
    try:
        records.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise ServeError(f"cannot create --records {records}: {error.strerror or error}") from error
    host = args.host or default_host(origin)
    config = {"origin": origin, "records": records, "max_bytes": args.max_bytes, "token": secrets.token_hex(16),
              "scripts": served_scripts(), "lock": threading.Lock(), "saves": 0}
    handler = type("ConfiguredHandler", (Handler,), {"config": config})
    try:
        server = ThreadingHTTPServer((host, args.port), handler)
    except OSError as error:
        raise ServeError(f"cannot listen on {host}:{args.port}: {error.strerror or error}") from error
    server.daemon_threads = True
    shown = f"[{host}]" if ":" in host else host
    base = f"http://{shown}:{server.server_address[1]}/{config['token']}/"
    print(json.dumps({
        "base": base,
        "scripts": list(config["scripts"]),
        "records": str(records),
        "load": f"(0, eval)(await (await fetch('{base}visual-probes.js')).text())",
        "save": f"await fetch('{base}save/NAME.json', {{ method: 'POST', body: JSON.stringify(result) }})",
        "note": "stop with Ctrl+C when the run ends; nothing is written outside records",
    }), flush=True)
    return server


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        server = start(args)
    except ServeError as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
