// Launches (or attaches to) a normal Google Chrome window that uses a dedicated
// profile directory. You sign in to Google in that window yourself; the
// connector only attaches to it over the local DevTools port. Nothing here
// hides automation or touches bot checks.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FLOW_URL = 'https://flow.google.com/';
export const HOME = process.env.FLOW_MCP_HOME || path.join(os.homedir(), '.flow-mcp');
export const PROFILE_DIR = path.join(HOME, 'chrome-profile');
export const DOWNLOAD_DIR = process.env.FLOW_MCP_DOWNLOADS || path.join(HOME, 'downloads');
export const DIAGNOSTICS_DIR = path.join(HOME, 'diagnostics');
export const PORT = Number(process.env.FLOW_MCP_PORT || 9333);

const CANDIDATES = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  win32: [
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
};

/** Path of the Chrome binary to launch, or null if none was found. */
export function findChrome() {
  if (process.env.FLOW_MCP_CHROME) return process.env.FLOW_MCP_CHROME;
  return (CANDIDATES[process.platform] || []).find((p) => p && fs.existsSync(p)) || null;
}

const endpoint = `http://127.0.0.1:${PORT}`;

export async function cdpUp() {
  try {
    const r = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

export async function ensureChrome() {
  if (await cdpUp()) return;
  const chrome = findChrome();
  if (!chrome) {
    throw new Error('CHROME_NOT_FOUND: Google Chrome was not found. Install it, or set FLOW_MCP_CHROME to the browser binary.');
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const child = spawn(
    chrome,
    [`--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE_DIR}`, '--no-first-run', '--no-default-browser-check', FLOW_URL],
    { detached: true, stdio: 'ignore' },
  );
  child.on('error', () => {});
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpUp()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(
    `CHROME_NOT_STARTED: Could not start Chrome at "${chrome}" with DevTools port ${PORT}. If a Chrome window with the connector's profile is already open without that port, close it and retry, or set FLOW_MCP_PORT.`,
  );
}

let browser;

export async function getContext() {
  await ensureChrome();
  if (!browser || !browser.isConnected()) browser = await chromium.connectOverCDP(endpoint);
  return browser.contexts()[0];
}

/** Returns the Flow tab, opening one if needed. */
export async function getPage() {
  const ctx = await getContext();
  let page = ctx.pages().find((p) => p.url().startsWith('https://flow.google.com'));
  if (!page) {
    page = await ctx.newPage();
    await page.goto(FLOW_URL, { waitUntil: 'domcontentloaded' });
  }
  return page;
}

export async function disconnect() {
  // Leaves Chrome running so the sign-in and any in-flight generation survive.
  if (browser?.isConnected()) await browser.close().catch(() => {});
}
