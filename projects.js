import fs from 'node:fs';

export function loadProjects(file = process.env.PROJECTS_FILE || './projects.json') {
  // Easiest for cloud hosting: set PROJECTS_JSON to a JSON array, no file needed.
  if (process.env.PROJECTS_JSON) return JSON.parse(process.env.PROJECTS_JSON);
  const fallback = './projects.example.json';
  const path = fs.existsSync(file) ? file : fallback;
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Match by PIN, exact name, or a name that contains / is contained in what the caller said.
export function resolveProject(projects, spoken) {
  const q = norm(spoken);
  if (!q) return null;
  const digits = q.replace(/\s+/g, '');
  const byPin = projects.find((p) => p.pin && String(p.pin) === digits);
  if (byPin) return byPin;
  const exact = projects.find((p) => norm(p.name) === q || norm(p.id) === q);
  if (exact) return exact;
  const loose = projects.filter((p) => norm(p.name).includes(q) || q.includes(norm(p.name)));
  return loose.length === 1 ? loose[0] : null;
}
