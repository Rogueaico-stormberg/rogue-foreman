import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const reportId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const pendingFile = /^[a-f0-9-]{36}\.json$/i;

function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function openReportOutbox(mountPath) {
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  if (!mounts.some(line => line.split(' ')[4] === mountPath)) {
    throw Error('Report outbox disk is not mounted');
  }
  const directory = join(mountPath, 'rogue-foreman-outbox');
  const outbox = createReportOutbox(directory);
  syncDirectory(mountPath);
  return outbox;
}

export function createReportOutbox(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const active = new Set();
  const retryAfter = new Map();
  let scanning = false;

  function pathFor(id) {
    if (typeof id !== 'string' || !reportId.test(id)) throw Error('Invalid report ID');
    return join(directory, id + '.json');
  }

  function retain(report) {
    const target = pathFor(report.report_id);
    const temporary = join(directory, '.' + randomUUID() + '.tmp');
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(report));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // A second submission with the same ID must never replace the queued payload.
      try { linkSync(temporary, target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally {
      unlinkSync(temporary);
    }
    syncDirectory(directory);
  }

  async function deliver(id, send) {
    if (active.has(id)) return { saved: true, delivered: false, pending: true };
    active.add(id);
    try {
      const original = JSON.parse(readFileSync(pathFor(id), 'utf8'));
      if (original.report_id !== id) throw Error('Queued report ID mismatch');
      const result = await send(original);
      if (result.delivered) {
        unlinkSync(pathFor(id));
        syncDirectory(directory);
        retryAfter.delete(id);
        return result;
      }
      return { saved: true, delivered: false, pending: true };
    } catch {
      return { saved: true, delivered: false, pending: true };
    } finally {
      active.delete(id);
    }
  }

  async function retryPending(send) {
    if (scanning) return;
    scanning = true;
    try {
      const files = readdirSync(directory).filter(name => pendingFile.test(name) && reportId.test(name.slice(0, -5)));
      for (const file of files) {
        const id = file.slice(0, -5);
        if (active.has(id) || (retryAfter.get(id)?.at ?? 0) > Date.now()) continue;
        const result = await deliver(id, send);
        if (result.delivered) continue;
        const tries = (retryAfter.get(id)?.tries ?? 0) + 1;
        retryAfter.set(id, { tries, at: Date.now() + Math.min(900_000, 30_000 * 2 ** Math.min(tries, 5)) });
      }
    } finally {
      scanning = false;
    }
  }

  return { retain, deliver, retryPending };
}
