// Shared test helpers: a static server over the repository and a headless browser.
// The server makes fixtures and skill scripts same-origin, which iframe-based
// tools need. No browser is downloaded: the launcher falls back to an installed
// Chrome or Edge when Playwright's bundled Chromium is missing.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const PROBES_PATH = 'skills/observe-visual/scripts/visual-probes.js';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const LAUNCH_ATTEMPTS = [{}, { channel: 'chrome' }, { channel: 'msedge' }];

const respond = (res, status, body, type = 'text/plain; charset=utf-8') => {
  res.writeHead(status, { 'content-type': type });
  res.end(body);
};

/**
 * Serve files under `root` on a free local port.
 * @param {string} [root] directory to serve; defaults to the repository root
 * @returns {Promise<{ origin: string, close: () => Promise<void> }>}
 */
export async function startServer(root = REPO_ROOT) {
  const base = resolve(root);
  const server = createServer(async (req, res) => {
    let file;
    try {
      file = resolve(join(base, decodeURIComponent(new URL(req.url, 'http://localhost').pathname)));
    } catch (error) {
      // A malformed percent escape must not crash the test process.
      respond(res, 400, `bad request: ${error.message}`);
      return;
    }
    if (file !== base && !file.startsWith(base + sep)) {
      respond(res, 403, 'forbidden');
      return;
    }
    try {
      respond(res, 200, await readFile(file), CONTENT_TYPES[extname(file)] || 'application/octet-stream');
    } catch (error) {
      const missing = error.code === 'ENOENT' || error.code === 'EISDIR';
      respond(res, missing ? 404 : 500, missing ? 'not found' : `server error: ${error.message}`);
    }
  });
  await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((closed) => server.close(closed)),
  };
}

/**
 * Launch a headless Chromium-family browser without downloading one.
 * @returns {Promise<import('playwright-core').Browser>}
 */
export async function launchBrowser() {
  const failures = [];
  for (const options of LAUNCH_ATTEMPTS) {
    try {
      return await chromium.launch({ headless: true, ...options });
    } catch (error) {
      failures.push(`${options.channel || 'bundled chromium'}: ${error.message.split('\n')[0]}`);
    }
  }
  throw new Error(`No browser could be launched.\n${failures.join('\n')}`);
}

/**
 * Evaluate a repository script in the page, as an explorer's JavaScript tool would.
 * @param {import('playwright-core').Page | import('playwright-core').Frame} target
 * @param {string} repoPath path relative to the repository root
 * @returns {Promise<void>}
 */
export async function evaluateFile(target, repoPath) {
  const source = await readFile(join(REPO_ROOT, repoPath), 'utf8');
  await target.evaluate(source);
}

/**
 * Start a server and a browser together; call `close()` in an `after` hook.
 * @param {{ viewport?: { width: number, height: number } }} [options]
 */
export async function startSession({ viewport = { width: 1280, height: 800 } } = {}) {
  const server = await startServer();
  let browser;
  let context;
  try {
    browser = await launchBrowser();
    context = await browser.newContext({ viewport });
  } catch (error) {
    if (browser) await browser.close();
    await server.close();
    throw error;
  }
  return {
    origin: server.origin,
    browser,
    context,
    newPage: () => context.newPage(),
    close: async () => {
      await browser.close();
      await server.close();
    },
  };
}
