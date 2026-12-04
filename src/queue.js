// One Chrome tab, so one job at a time: for this process (a promise chain) and
// across processes (a lock file in FLOW_MCP_HOME). The MCP server and a
// standalone studio both run every Flow call through run(), and each publishes
// its running and waiting jobs so the studio can show one combined queue.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { HOME } from './browser.js';
import { FlowError } from './errors.js';

const LOCK = path.join(HOME, 'chrome.lock');
export const QUEUE_DIR = path.join(HOME, 'queue');
const MINE = path.join(QUEUE_DIR, `${process.pid}.json`);
const STALE_MS = 20000; // a lock or queue file not refreshed for this long belongs to a dead or hung process
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const events = new EventEmitter();
let owner = 'mcp';
let items = [];
let chain = Promise.resolve();
let heartbeat = null;
let holding = false;

/** Names this process in the shared queue: "mcp" (the agent's server) or "studio". */
export function setOwner(name) {
  owner = name;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const view = (i) => ({ id: i.id, label: i.label, kind: i.kind, film: i.film, shotId: i.shotId, state: i.state, progress: i.progress, note: i.note, enqueuedAt: i.enqueuedAt, startedAt: i.startedAt, owner: i.owner, pid: process.pid });

function publish() {
  try {
    if (items.length) {
      fs.mkdirSync(QUEUE_DIR, { recursive: true });
      const tmp = `${MINE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now(), items: items.map(view) }));
      fs.renameSync(tmp, MINE);
      if (holding) fs.utimesSync(LOCK, new Date(), new Date());
    } else fs.rmSync(MINE, { force: true });
  } catch {
    // The queue file is for display and fairness; the lock file is what keeps jobs apart.
  }
  if (items.length && !heartbeat) {
    heartbeat = setInterval(publish, 4000);
    heartbeat.unref();
  } else if (!items.length && heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

function changed() {
  publish();
  events.emit('change');
}

/** Jobs of other live processes, read from their queue files. */
function others() {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(QUEUE_DIR);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json') || name === path.basename(MINE)) continue;
    const file = path.join(QUEUE_DIR, name);
    const data = readJson(file);
    if (!data || !alive(data.pid) || Date.now() - data.at > STALE_MS) {
      if (data && !alive(data.pid)) fs.rmSync(file, { force: true });
      continue;
    }
    out.push(...data.items);
  }
  return out;
}

/** Every job on this machine, running first, then waiting in the order they were queued. */
export function snapshot() {
  const all = [...items.map(view), ...others()].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  return { running: all.filter((i) => i.state === 'running'), waiting: all.filter((i) => i.state === 'waiting') };
}

/** Who holds the Chrome tab right now, or null. */
export function holder() {
  const lock = readJson(LOCK);
  if (!lock) return null;
  const age = Date.now() - (fs.statSync(LOCK, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  return alive(lock.pid) && age < STALE_MS ? lock : null;
}

function tryLock(item) {
  fs.mkdirSync(HOME, { recursive: true });
  try {
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, owner: item.owner, label: item.label, at: Date.now() }), { flag: 'wx' });
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (!holder()) fs.rmSync(LOCK, { force: true }); // its process is gone; the next try takes it
    return false;
  }
}

async function acquire(item, maxWaitMs) {
  const deadline = maxWaitMs == null ? Infinity : Date.now() + maxWaitMs;
  for (;;) {
    if (item.cancelled) throw new FlowError('CANCELLED', `"${item.label}" was removed from the queue before it started. Nothing was sent to Flow.`);
    // Let a job that another process queued earlier go first.
    const ahead = others().some((o) => o.state === 'waiting' && o.enqueuedAt < item.enqueuedAt);
    if (!ahead && tryLock(item)) return;
    if (Date.now() > deadline) {
      const h = holder();
      throw new FlowError('BUSY', `The Flow tab is busy${h ? ` with "${h.label}" (${h.owner})` : ''}, and "${item.label}" waited ${Math.round(maxWaitMs / 1000)}s for its turn. Nothing was sent to Flow. Try again shortly.`);
    }
    await sleep(350);
  }
}

function release() {
  holding = false;
  const lock = readJson(LOCK);
  if (lock?.pid === process.pid) fs.rmSync(LOCK, { force: true });
}

/**
 * Queues `fn` to run alone with the Chrome tab. `meta` describes it for the
 * queue display: { label, kind, film, shotId }. `fn` receives a `report`
 * function for progress: report({ progress: 0-100, note }).
 */
export function run(meta, fn, { maxWaitMs } = {}) {
  const item = { id: `q_${crypto.randomBytes(3).toString('hex')}`, owner, state: 'waiting', enqueuedAt: Date.now(), ...meta };
  items.push(item);
  changed();
  const exec = async () => {
    try {
      await acquire(item, maxWaitMs);
      holding = true;
      item.state = 'running';
      item.startedAt = Date.now();
      changed();
      return await fn((update) => {
        Object.assign(item, update);
        changed();
      });
    } finally {
      release();
      items = items.filter((i) => i !== item);
      changed();
    }
  };
  const next = chain.then(exec, exec);
  chain = next.catch(() => {});
  next.id = item.id;
  return next;
}

/** Drops a job of this process that has not started. Returns whether it was found. */
export function cancel(id) {
  const item = items.find((i) => i.id === id && i.state === 'waiting');
  if (!item) return false;
  item.cancelled = true;
  items = items.filter((i) => i !== item);
  changed();
  return true;
}

export const idle = () => chain;

process.on('exit', () => {
  release();
  fs.rmSync(MINE, { force: true });
});
