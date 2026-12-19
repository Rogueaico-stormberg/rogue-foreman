import fs from 'node:fs';
import path from 'node:path';

const FILE = path.resolve('data/reports.jsonl');

export function saveReport(report) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.appendFileSync(FILE, JSON.stringify(report) + '\n');
}

export function listReports(projectId) {
  if (!fs.existsSync(FILE)) return [];
  return fs
    .readFileSync(FILE, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.project_id === projectId)
    .reverse();
}
