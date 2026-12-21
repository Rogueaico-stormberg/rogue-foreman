import 'dotenv/config';
import http from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { WebSocketServer } from 'ws';
import { CallSession, WELCOME_GREETING } from './agent.js';
import { loadProjects } from './projects.js';
import { listReports } from './store.js';

const app = express();
app.use(express.urlencoded({ extended: false }));

const managed = Boolean(process.env.ESTIMATOR_PRO_WEBHOOK_URL || process.env.ROGUE_FOREMAN_CONFIG_TOKEN);
const estimatorUrl = process.env.ESTIMATOR_PRO_WEBHOOK_URL;
const configToken = process.env.ROGUE_FOREMAN_CONFIG_TOKEN;
const twilioToken = process.env.TWILIO_AUTH_TOKEN;
const publicHost = process.env.PUBLIC_HOST || 'localhost:8080';
if (managed && (!estimatorUrl || !configToken || !twilioToken || new URL(estimatorUrl).protocol !== 'https:' || !process.env.PUBLIC_HOST)) {
  throw Error('Managed calls require the HTTPS Estimator Pro endpoint, config token, Twilio auth token, and public host.');
}
const projects = managed ? [] : loadProjects();
const pendingCalls = new Map();

function verifiedTwilioCall(req) {
  const signature = req.get('X-Twilio-Signature');
  if (!signature || Object.values(req.body || {}).some(value => typeof value !== 'string')) return false;
  const params = Object.keys(req.body || {}).sort().map(key => key + req.body[key]).join('');
  const expected = createHmac('sha1', twilioToken).update('https://'+publicHost+'/voice'+params).digest('base64');
  return signature.length === expected.length && /^[A-Za-z0-9+/=]+$/.test(signature)
    && timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

async function companyCall(to) {
  const response = await fetch(estimatorUrl, {
    method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: {'Content-Type':'application/json','X-Rogue-Foreman-Config-Token':configToken},
    body: JSON.stringify({action:'agent-config',called_number:to}),
  });
  if (!response.ok) throw Error('Company voice line is unavailable.');
  const data = await response.json();
  if (typeof data.secret !== 'string' || !Array.isArray(data.projects) || !data.projects.length) throw Error('No reportable projects.');
  return {
    projects: data.projects.map(project => ({id:project.id,name:project.spoken_name || project.project_name})),
    delivery: {url:estimatorUrl,secret:data.secret,storeLocally:false},
  };
}
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

app.get('/health', (_req, res) => res.json({ ok: true }));

// Twilio hits this when someone calls your number. It hands the call to ConversationRelay,
// which does speech-to-text and text-to-speech and streams text to /relay.
app.post('/voice', async (req, res) => {
  let relayUrl = 'wss://'+publicHost+'/relay';
  if (managed) {
    if (!verifiedTwilioCall(req)) return res.sendStatus(403);
    if (!/^\+1\d{10}$/.test(req.body.To || '') || !req.body.CallSid) return res.sendStatus(400);
    try {
      const settings = await companyCall(req.body.To);
      const ticket = randomBytes(32).toString('hex');
      pendingCalls.set(ticket,{...settings,to:req.body.To,from:req.body.From,callSid:req.body.CallSid});
      setTimeout(()=>pendingCalls.delete(ticket),30000).unref();
      relayUrl += '?ticket='+ticket;
    } catch {
      return res.type('text/xml').send('<Response><Say>This daily report line is unavailable. Please contact your project office.</Say><Hangup/></Response>');
    }
  }
  res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="${esc(relayUrl)}" welcomeGreeting="${esc(WELCOME_GREETING)}" language="en-US" interruptible="true" />
  </Connect>
</Response>`);
});

// Read API: pull a project's daily reports into any other system.
app.get('/api/projects/:id/daily-reports', (req, res) => {
  if (managed) return res.sendStatus(404);
  if (!process.env.API_KEY || req.get('authorization') !== `Bearer ${process.env.API_KEY}`) return res.status(401).json({ error: 'unauthorized' });
  res.json({ project_id: req.params.id, reports: listReports(req.params.id) });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/relay' });

wss.on('connection', (ws, req) => {
  const ticket = new URL(req.url,'http://localhost').searchParams.get('ticket');
  const settings = managed ? pendingCalls.get(ticket) : null;
  if (managed && !settings) { ws.close(1008); return; }
  if (settings) pendingCalls.delete(ticket);
  let session = null;
  const send = (obj) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(obj));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { ws.close(1003); return; }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'setup':
        if (session || (settings && msg.callSid !== settings.callSid)) { ws.close(1008); return; }
        const call = settings || {callSid:msg.callSid,from:msg.from,to:msg.to,projects};
        session = new CallSession({ send, ...call });
        console.log(`call started ${msg.callSid}`);
        break;
      case 'prompt':
        if (session && msg.last !== false) session.handlePrompt(msg.voicePrompt);
        break;
      case 'interrupt':
        session?.interrupt();
        break;
      case 'error':
        console.error('relay error:', msg.description);
        break;
    }
  });
  ws.on('close', () => session?.interrupt());
});

const port = process.env.PORT || 8080;
server.listen(port, () => console.log(`Rogue Foreman listening on :${port}`));
