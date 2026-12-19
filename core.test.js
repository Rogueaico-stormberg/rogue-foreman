import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resolveProject } from '../src/projects.js';
import { deliverReport, sign } from '../src/delivery.js';

const projects = [
  { id: 'cnc', name: 'CNC', pin: '1111' },
  { id: 'maple-street', name: 'Maple Street', pin: '2222' },
];

test('resolves projects by name, PIN, and loose speech', () => {
  assert.equal(resolveProject(projects, 'cnc').id, 'cnc');
  assert.equal(resolveProject(projects, '2 2 2 2').id, 'maple-street');
  assert.equal(resolveProject(projects, 'the Maple Street job').id, 'maple-street');
  assert.equal(resolveProject(projects, 'unknown yard'), null);
});

test('webhook delivery is signed and verifiable', async () => {
  let received;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received = { headers: req.headers, body };
      res.end('ok');
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const url = `http://127.0.0.1:${srv.address().port}/hook`;

  const report = { report_id: 'r1', project_id: 'cnc', work_completed: ['test'] };
  const out = await deliverReport(report, { url, secret: 's3cret', attempts: 1 });
  srv.close();

  assert.equal(out.delivered, true);
  const expected = sign(received.body, 's3cret', received.headers['x-timestamp']);
  assert.equal(received.headers['x-signature'], expected);
  assert.equal(JSON.parse(received.body).data.report_id, 'r1');
});
