// After every deploy: one real message through the deployed app's own code (the live site's pages,
// its Firebase SDK and Gemini), and a real reply must come back. A deploy isn't done until this
// passes. On 18 November every ordinary message on the live site failed (the app sent Gemini two
// fields it doesn't accept) while every other check passed, because nothing had sent a real message
// through the deployed app.
//
// It makes a throwaway Northumbria account that's already verified (the live app only lets verified
// Northumbria accounts in): a made-up address, imported with firebase-tools (auth:import, through the
// same login as the deploys), so no email is sent. It logs in on the live site in headless Chrome,
// waits for Gemini's first message, sends one ordinary message, and checks Gemini answered every
// request (HTTP 200) and the chat showed a reply rather than its error message. Then the account
// deletes itself, even if the check failed halfway or was stopped (scripts/lib/throwaway-accounts.mjs,
// which also deletes any an earlier run left behind).
//
// Then, signed in as the same account but not from the app: the deadlines function (readDeadlines)
// must refuse a call with no App Check token, which is what App Check is for (agent1.md A16, for the
// group's Log 3). No link is sent, so nothing can be fetched whichever way it goes: a refusal as
// unauthenticated means App Check stopped it; a complaint about the link means the call got through,
// which would be a real hole, and the check says to stop and tell Thomas.
//
// About three Gemini requests (the first message, then the message and a search), counted in the
// scripts' daily budget. App Check: the debug token stands in for
// reCAPTCHA, which doesn't score headless Chrome as a person; it's set before the site's own code runs
// and never printed.
//
// From the project folder:
//   node --env-file=.env --env-file=.env.development.local scripts/check-live-chat.mjs [--base https://ag2-dev-thomas.web.app]

import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import { ERROR_MESSAGE, UNAVAILABLE_MESSAGE } from '#lib/checkin/chat-turns.js';
import { BUDGET_FILE, budgetFrom, countRequest, requestsOn, today } from './lib/gemini-rest.mjs';
import { openChrome, sleep } from './lib/emulator-app.mjs';
import { cleanUpWhenStopped, deleteLeftovers, deleteThrowaway, writeDown } from './lib/throwaway-accounts.mjs';

const at = process.argv.indexOf('--base');
const BASE = (at === -1 ? 'https://ag2-dev-thomas.web.app' : process.argv[at + 1]).replace(/\/$/, '');
/** An ordinary message: no walkthrough, no action, just the chat (with the society short list). */
const MESSAGE = 'Hi! Are there any salsa societies?';

const env = process.env;
for (const name of ['VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_PROJECT_ID', 'VITE_FIREBASE_APP_ID', 'VITE_APPCHECK_DEBUG_TOKEN']) {
  if (!env[name]) {
    console.log(`Missing ${name}. See the top of this file for how to run it.`);
    process.exit(2);
  }
}
const budgetFile = env.GEMINI_BUDGET_FILE || BUDGET_FILE;
if (requestsOn(budgetFile, today()) >= budgetFrom(env)) {
  console.log('Stopped: the scripts have used their Gemini budget for today. Set GEMINI_SCRIPT_BUDGET=<n> to go over it on purpose.');
  process.exit(1);
}

/** @type {boolean[]} */
const results = [];
/** @param {string} name @param {boolean} ok @param {string} [detail] */
const report = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

// The throwaway account: made inside the part that cleans up, below, and written down first
// (throwaway-accounts.mjs), so it's never left behind, even if the check fails halfway or is stopped.
const client = initializeApp({ apiKey: env.VITE_FIREBASE_API_KEY, authDomain: env.VITE_FIREBASE_AUTH_DOMAIN, projectId: env.VITE_FIREBASE_PROJECT_ID, appId: env.VITE_FIREBASE_APP_ID });
const PROJECT = env.VITE_FIREBASE_PROJECT_ID ?? '';
// Any an earlier run left behind (it was killed before it could clean up) go first.
const leftovers = await deleteLeftovers(client, PROJECT);
if (leftovers) console.log(`Deleted ${leftovers} throwaway account${leftovers === 1 ? '' : 's'} an earlier run left behind.`);
const account = { email: `ag2-chat-check-${randomBytes(4).toString('hex')}@northumbria.ac.uk`, password: randomBytes(18).toString('base64url') };
const uid = `chatcheck${randomBytes(10).toString('hex')}`;
/** Chrome, once it's open. @type {Awaited<ReturnType<typeof openChrome>> | undefined} */
let chrome;
let cleanedUp = false;
/** Closes Chrome and deletes the account, with anything it saved: at the end, after a failure, or when stopped. */
async function cleanUp() {
  if (cleanedUp) return;
  cleanedUp = true;
  await chrome?.close();
  if ((await deleteThrowaway(client, account)) === 'failed') {
    console.log("Couldn't delete the throwaway account: it's written down, so the next run deletes it (or node --env-file=.env scripts/delete-check-accounts.mjs now).");
  }
}
cleanUpWhenStopped(cleanUp);
try {
  // Imported already verified. Its password is hashed with a one-off key (HMAC-SHA256), which is how
  // auth:import takes passwords; Firebase checks it when it logs in.
  writeDown(account, PROJECT);
  const hashKey = randomBytes(32);
  const folder = mkdtempSync(join(tmpdir(), 'ag2-live-chat-'));
  try {
    const file = join(folder, 'account.json');
    const passwordHash = createHmac('sha256', hashKey).update(account.password).digest('base64');
    writeFileSync(file, JSON.stringify({ users: [{ localId: uid, email: account.email, emailVerified: true, passwordHash }] }));
    execFileSync('npx', ['--yes', '--engine-strict=false', 'firebase-tools', 'auth:import', file, '--hash-algo=HMAC_SHA256', `--hash-key=${hashKey.toString('base64')}`, '--project', PROJECT], { stdio: 'ignore' });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }

  const page = (chrome = await openChrome(BASE));
  // Before the site's own code runs: App Check's debug mode, as on localhost.
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `self.FIREBASE_APPCHECK_DEBUG_TOKEN = ${JSON.stringify(env.VITE_APPCHECK_DEBUG_TOKEN)};` });
  /** Gemini's answers to the page (HTTP status), and errors the page logged. */
  const statuses = /** @type {number[]} */ ([]);
  const errors = /** @type {string[]} */ ([]);
  /** The Gemini requests themselves (POST), not the browser's cross-origin checks before them. */
  const posts = new Set();
  page.listen((message) => {
    if (message.method === 'Network.requestWillBeSent' && message.params.request.method === 'POST' && /generateContent/.test(message.params.request.url)) {
      posts.add(message.params.requestId);
    } else if (message.method === 'Network.responseReceived' && posts.has(message.params.requestId)) {
      statuses.push(message.params.response.status);
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map((/** @type {any} */ arg) => arg.value ?? arg.description ?? '').join(' ').slice(0, 300));
    }
  });
  await page.send('Network.enable');

  const loggedIn = await page.logIn(account.email, account.password);
  report('A verified Northumbria account logs in on the live site', loggedIn);
  await page.go('/check-in');
  const ready = await page.waitFor(`document.querySelector('[data-chat-ready]') !== null`, 30000);
  // Gemini writes the first message when the chat opens: wait for it (a message sent meanwhile waits).
  const opened = await page.waitFor(`document.querySelectorAll('.bubble:not(.user)').length > 0 && !document.querySelector('.bubble.typing')`, 45000);
  report('Opening the chat: Gemini’s first message comes back', opened, `“${(await page.evaluate(`[...document.querySelectorAll('.bubble:not(.user)')].at(-1)?.innerText.trim() ?? ''`)).slice(0, 120)}”`);
  const before = await page.evaluate(`document.querySelectorAll('.bubble').length`);
  await page.answer(MESSAGE);
  const answered = await page.waitFor(
    `document.querySelectorAll('.bubble').length > ${before} + 1 && !document.querySelector('.bubble.typing') && !document.querySelector('.bubble:last-of-type.user')`,
    45000
  );
  await sleep(500);
  const reply = await page.evaluate(`[...document.querySelectorAll('.bubble:not(.user)')].map((b) => b.innerText.trim()).filter(Boolean).at(-1) ?? ''`);
  const cards = await page.evaluate(`[...document.querySelectorAll('.cards')].at(-1)?.querySelectorAll('a, article, [aria-label]').length ?? 0`);
  const failed = reply === ERROR_MESSAGE || reply === UNAVAILABLE_MESSAGE;
  report(
    `A real message ("${MESSAGE}") through the deployed app gets a real reply, and Gemini accepted the request`,
    ready && answered && !failed && statuses.length > 0 && statuses.every((status) => status === 200),
    `Gemini HTTP ${statuses.join(', ') || 'none'}; reply: "${reply.slice(0, 140)}"${cards ? `; ${cards} card parts` : ''}`
  );
  // Every request Gemini answered counts in the scripts' daily budget.
  for (let i = 0; i < statuses.length; i++) countRequest(budgetFile, today());
  const geminiErrors = errors.filter((error) => /AI:|generateContent|Gemini/.test(error));
  report('No Gemini errors in the page', geminiErrors.length === 0, geminiErrors.join(' | ').slice(0, 400));

  // A signed-in call that isn't from the app: a real sign-in token, but no App Check token, and no link.
  const auth = getAuth(client);
  const { user } = await signInWithEmailAndPassword(auth, account.email, account.password);
  const called = await fetch(`https://europe-west2-${PROJECT}.cloudfunctions.net/readDeadlines`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${await user.getIdToken()}` },
    body: JSON.stringify({ data: {} }),
    signal: AbortSignal.timeout(20_000)
  }).then(async (response) => ({ status: response.status, body: await response.text() }), (err) => ({ status: 0, body: String(err?.name ?? err) }));
  await signOut(auth);
  const refused = called.status === 401 && /UNAUTHENTICATED/.test(called.body);
  report('Signed in, but not from the app: the deadlines function refuses a call with no App Check token, as unauthenticated',
    refused, refused ? 'HTTP 401 UNAUTHENTICATED' : `HTTP ${called.status}: ${called.body.slice(0, 160)}${called.status === 400 ? ' - THE CALL GOT THROUGH WITHOUT APP CHECK: stop and tell Thomas' : ''}`);
} finally {
  await cleanUp();
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} checks passed (${BASE})`);
process.exit(passed === results.length ? 0 : 1);
