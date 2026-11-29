# Tests

Tests for the scripts shipped in the skills. They are not installed with the skills.

## Browser tests

The in-page scripts are tested in a real browser with `node --test` and `playwright-core`. No browser is downloaded: the launcher uses Playwright's Chromium when present, then an installed Chrome or Edge.

```
cd tests
npm install
npm test
```

`helpers/browser.mjs` serves the repository over HTTP on a local port, so fixtures and scripts share an origin, which the frame-based tools need. Fixtures are in `fixtures/`, prefixed by tool.

## Python tests

The script server, `serve-tools.py`, is tested with `unittest` and needs only the standard library.

```
python -m unittest discover -s tests -p "test_*.py"
```

Run this from the repository root.
