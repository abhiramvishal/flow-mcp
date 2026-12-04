// Small on-disk state: generation jobs (so a job outlives one tool call or a
// server restart) and an append-only ledger of the credits each submission cost.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOME } from './browser.js';

const JOBS = path.join(HOME, 'jobs.json');
const LEDGER = path.join(HOME, 'ledger.jsonl');
const KEEP = 200;

function readJobs() {
  try {
    return JSON.parse(fs.readFileSync(JOBS, 'utf8'));
  } catch {
    return [];
  }
}

function writeJobs(jobs) {
  fs.mkdirSync(HOME, { recursive: true });
  const tmp = `${JOBS}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(jobs.slice(-KEEP), null, 1));
  fs.renameSync(tmp, JOBS);
}

export function createJob(fields) {
  const job = { id: `job_${crypto.randomBytes(4).toString('hex')}`, createdAt: new Date().toISOString(), ...fields };
  writeJobs([...readJobs(), job]);
  return job;
}

/** Flow and Flow Music share this file; a job with no `service` is a Flow job. */
const ofService = (service) => (j) => (service === 'music' ? j.service === 'music' : j.service !== 'music');

/** The job with this id, or with no id the latest job of that service ('flow' or 'music'). */
export function getJob(id, service = 'flow') {
  const jobs = readJobs();
  return id ? jobs.find((j) => j.id === id) : jobs.filter(ofService(service)).at(-1);
}

export function updateJob(id, patch) {
  const jobs = readJobs();
  const i = jobs.findIndex((j) => j.id === id);
  if (i < 0) return null;
  jobs[i] = { ...jobs[i], ...patch };
  writeJobs(jobs);
  return jobs[i];
}

/** The newest jobs of one service, newest first. */
export function listJobs(limit = 10, service = 'flow') {
  return readJobs().filter(ofService(service)).slice(-limit).reverse();
}

export function recordSpend(entry) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.appendFileSync(LEDGER, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

export function readLedger() {
  try {
    return fs
      .readFileSync(LEDGER, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
