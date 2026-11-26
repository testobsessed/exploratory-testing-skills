// Checks the shared helpers: the server serves the repository, a browser
// launches, and the probes evaluate in a fixture page.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { PROBES_PATH, evaluateFile, startSession } from './helpers/browser.mjs';

let session;

before(async () => {
  session = await startSession();
});

after(async () => {
  await session.close();
});

test('the probes survey a fixture served from the repository', async () => {
  const page = await session.newPage();
  await page.goto(`${session.origin}/tests/fixtures/smoke.html`);
  await evaluateFile(page, PROBES_PATH);
  const survey = await page.evaluate(() => globalThis.visualProbes.survey('#main'));
  assert.equal(survey.conditions.viewport, '1280x800');
  assert.ok(
    survey.nearMissEdges.some((edge) => edge.side === 'bottom' && edge.gap === 6),
    'the two fields miss each other by 6 pixels at the bottom',
  );
  await page.close();
});

test('the server refuses paths outside the repository', async () => {
  const response = await fetch(`${session.origin}/..%2f..%2fsecret.txt`);
  assert.notEqual(response.status, 200);
});

test('the server answers 400 to a malformed percent escape', async () => {
  const response = await fetch(`${session.origin}/tests/%E0%A4%A`);
  assert.equal(response.status, 400);
});
