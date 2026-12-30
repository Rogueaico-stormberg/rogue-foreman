import 'dotenv/config';
import http from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { WebSocketServer } from 'ws';
import { CallSession, WELCOME_GREETING } from './agent.js';
import { loadProjects } from './projects.js';
import { listReports } from './store.js';
import { openReportOutbox } from './outbox.js';
import { sendReportWebhook } from './delivery.js';

const app = express();
app.use(express.urlencoded({ extended: false }));

const managedSettings = Object.fromEntries(
  ['ESTIMATOR_PRO_WEBHOOK_URL', 'ROGUE_FOREMAN_CONFIG_TOKEN', 'TWILIO_AUTH_TOKEN', 'PUBLIC_HOST']
    .map(name => [name, process.env[name]?.trim() || '']),
);
const {
  ESTIMATOR_PRO_WEBHOOK_URL: estimatorUrl,
  ROGUE_FOREMAN_CONFIG_TOKEN: configToken,
  TWILIO_AUTH_TOKEN: twilioToken,
  PUBLIC_HOST: configuredHost,
} = managedSettings;
const managed = Boolean(estimatorUrl || configToken);
const publicHost = configuredHost || 'localhost:8080';
if (managed) {
  const problems = Object.entries(managedSettings)
    .filter(([, value]) => !value)
    .map(([name]) => name + ' is missing or empty');
  if (estimatorUrl && URL.parse(estimatorUrl)?.protocol !== 'https:') {
    problems.push('ESTIMATOR_PRO_WEBHOOK_URL must be a valid https:// URL');
  }
  if (configuredHost && !/^[a-z0-9.-]+$/i.test(configuredHost)) {
    problems.push('PUBLIC_HOST must be a hostname without https://, a port, or a path');
  }
  if (problems.length) throw Error('Managed call configuration: ' + problems.join('; '));
}
const projects = managed ? [] : loadProjects();
const pendingCalls = new Map();
const diskRequired = managed && (process.env.RENDER === 'true' || publicHost.endsWith('.onrender.com'));
let outbox;
if (diskRequired) {
  try {
    outbox = openReportOutbox('/var/data');
    console.log('Persistent phone report outbox ready at /var/data');
  } catch (error) {
    console.error('Persistent phone report outbox unavailable:', error.code || error.message);
  }
}

function verifiedTwilioCall(req, path = '/voice') {
  const signature = req.get('X-Twilio-Signature');
  if (!signature || Object.values(req.body || {}).some(value => typeof value !== 'string')) return false;
  const params = Object.keys(req.body || {}).sort().map(key => key + req.body[key]).join('');
  const expected = createHmac('sha1', twilioToken).update('https://'+publicHost+path+params).digest('base64');
  return signature.length === expected.length && /^[A-Za-z0-9+/=]+$/.test(signature)
    && timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

// Only the configured demo line can use keypad access.
const demoLine = process.env.ROGUE_FOREMAN_JUDGES_LINE?.trim();
const pendingPinCalls = new Map();
const demoPin = process.env.ROGUE_FOREMAN_JUDGES_PIN?.trim() || '';
let pinWindowStarted = 0;
let pinAttempts = 0;

function authorizeDemoPin(pin, to, from, callSid) {
  if (!/^\d{8}$/.test(demoPin) || !/^\d{8}$/.test(pin)) return null;
  if (Date.now() - pinWindowStarted >= 60000) {
    pinWindowStarted = Date.now();
    pinAttempts = 0;
  }
  if (++pinAttempts > 20 || !timingSafeEqual(Buffer.from(pin), Buffer.from(demoPin))) return null;
  return demoProof(to, from, callSid);
}

function demoProof(to, from, callSid) {
  return createHmac('sha256', configToken).update(JSON.stringify(['judge-demo-v1', to, from, callSid])).digest('hex');
}

function requestDemoPin(req, res) {
  if (pendingPinCalls.size >= 100) return res.sendStatus(503);
  const {CallSid, To, From} = req.body;
  if (!pendingPinCalls.has(CallSid)) {
    pendingPinCalls.set(CallSid, {to:To, from:From});
    setTimeout(() => pendingPinCalls.delete(CallSid), 90000).unref();
  }
  return res.type('text/xml').send('<Response><Gather input="dtmf" numDigits="8" timeout="10" action="/voice" method="POST"><Say>Enter your eight digit demo access PIN.</Say></Gather><Say>No PIN received. Goodbye.</Say><Hangup/></Response>');
}

async function companyCall(to, from, guest = false) {
  const response = await fetch(estimatorUrl, {
    method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: {'Content-Type':'application/json','X-Rogue-Foreman-Config-Token':configToken},
    body: JSON.stringify({action:guest ? 'agent-config' : 'agent-config-with-caller',called_number:to,caller_number:from}),
  });
  if (response.status === 403) return null;
  if (!response.ok) throw Error('Company voice line is unavailable.');
  const data = await response.json();
  if (typeof data.secret !== 'string' || !Array.isArray(data.projects) || !data.projects.length) throw Error('No reportable projects.');
  return {
    caller: data.caller,
    dailyLog: data.daily_log || null,
    projects: data.projects.map(project => ({id:project.id,name:project.spoken_name || project.project_name})),
    delivery: {url:estimatorUrl,secret:data.secret,storeLocally:false,outbox},
  };
}
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

app.get('/health', (_req, res) => res.json({ ok: true, reportOutboxReady: Boolean(outbox) }));

if (outbox) {
  const retry = () => outbox.retryPending(async report => {
    const guest = report.called_number === demoLine && /^\d{8}$/.test(demoPin)
      && report.demo_call_proof === demoProof(report.called_number,report.caller_number,report.call_sid);
    const settings = await companyCall(report.called_number, report.caller_number, guest);
    if (!settings?.projects.some(project => project.id === report.project_id)) return { delivered: false };
    return sendReportWebhook(report, { ...settings.delivery, attempts: 1 }, { saved: true });
  }).catch(error => console.error('Phone report outbox scan failed:', error.code || error.message));
  setInterval(retry, 30_000).unref();
  void retry();
}

// Twilio hits this when someone calls your number. It hands the call to ConversationRelay,
// which does speech-to-text and text-to-speech and streams text to /relay.
app.post('/voice', async (req, res) => {
  let relayUrl = 'wss://'+publicHost+'/relay';
  if (managed) {
    if (!verifiedTwilioCall(req)) return res.sendStatus(403);
    if (!/^\+1\d{10}$/.test(req.body.To || '') || !req.body.CallSid) return res.sendStatus(400);
    if (diskRequired && !outbox)
      return res.type('text/xml').send('<Response><Say>Report storage is temporarily unavailable. Please call again later.</Say><Hangup/></Response>');
    try {
      const {Digits, CallSid, To, From} = req.body;
      const pending = pendingPinCalls.get(CallSid);
      let guestProof = null;
      if (Digits != null) {
        pendingPinCalls.delete(CallSid);
        if (To !== demoLine || !pending || pending.to !== To || pending.from !== From || !/^\d{8}$/.test(Digits))
          return res.sendStatus(403);
        guestProof = authorizeDemoPin(Digits, To, From, CallSid);
        if (!guestProof) return res.type('text/xml').send('<Response><Say>That demo PIN was declined. Goodbye.</Say><Hangup/></Response>');
      }
      const settings = await companyCall(To, From, Boolean(guestProof));
      if (!settings && Digits == null && To === demoLine && /^\d{8}$/.test(demoPin)) return requestDemoPin(req,res);
      if (!settings) return res.type('text/xml').send('<Response><Say>This number is not registered for this workspace. Call from your registered number or contact your project office.</Say><Hangup/></Response>');
      const ticket = randomBytes(32).toString('hex');
      pendingCalls.set(ticket,{...settings,guestProof,to:req.body.To,from:req.body.From,callSid:req.body.CallSid});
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

// Twilio's signed MMS callback. Sending photo requests is enabled separately.
app.post('/messaging', async (req, res) => {
  if (!managed || !verifiedTwilioCall(req, '/messaging')) return res.sendStatus(403);
  if (process.env.ROGUE_FOREMAN_PHOTO_MESSAGING !== 'enabled') return res.sendStatus(503);
  const {To, From, MessageSid, AccountSid, NumMedia} = req.body;
  const phone = /^\+1\d{10}$/;
  const sid = /^(SM|MM)[a-f0-9]{32}$/i;
  if (!phone.test(To) || !phone.test(From) || !sid.test(MessageSid) || !/^AC[a-f0-9]{32}$/i.test(AccountSid)
    || !/^(10|[0-9])$/.test(NumMedia)) return res.sendStatus(400);
  const media = [];
  for (let index = 0; index < Number(NumMedia); index++) {
    const url = URL.parse(req.body['MediaUrl'+index] || '');
    const type = req.body['MediaContentType'+index];
    const path = '/2010-04-01/Accounts/'+AccountSid+'/Messages/'+MessageSid+'/Media/';
    if (!url || url.origin !== 'https://api.twilio.com' || !url.pathname.startsWith(path)
      || !/^ME[a-f0-9]{32}$/i.test(url.pathname.slice(path.length))
      || !['image/jpeg','image/png','image/webp'].includes(type)) continue;
    media.push({path:url.pathname,type});
  }
  if (!media.length) return res.type('text/xml').send('<Response/>');
  try {
    const endpoint = new URL('./voice-photo-message',estimatorUrl);
    const result = await fetch(endpoint, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(6000),
      headers:{'Content-Type':'application/json','X-Rogue-Foreman-Config-Token':configToken},
      body:JSON.stringify({called_number:To,sender_number:From,message_sid:MessageSid,media}),
    });
    if (!result.ok) return res.sendStatus(503);
    return res.type('text/xml').send('<Response/>');
  } catch {
    return res.sendStatus(503);
  }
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
