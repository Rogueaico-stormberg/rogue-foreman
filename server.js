import 'dotenv/config';
import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';
import { CallSession, WELCOME_GREETING } from './agent.js';
import { loadProjects } from './projects.js';
import { listReports } from './store.js';

const app = express();
app.use(express.urlencoded({ extended: false }));

const projects = loadProjects();
const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

app.get('/health', (_req, res) => res.json({ ok: true }));

// Twilio hits this when someone calls your number. It hands the call to ConversationRelay,
// which does speech-to-text and text-to-speech and streams text to /relay.
app.post('/voice', (_req, res) => {
  const host = process.env.PUBLIC_HOST || 'localhost:8080';
  res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="wss://${esc(host)}/relay" welcomeGreeting="${esc(WELCOME_GREETING)}" language="en-US" interruptible="true" />
  </Connect>
</Response>`);
});

// Read API: pull a project's daily reports into any other system.
app.get('/api/projects/:id/daily-reports', (req, res) => {
  if (req.get('authorization') !== `Bearer ${process.env.API_KEY}`) return res.status(401).json({ error: 'unauthorized' });
  res.json({ project_id: req.params.id, reports: listReports(req.params.id) });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/relay' });

wss.on('connection', (ws) => {
  let session = null;
  const send = (obj) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(obj));

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    switch (msg.type) {
      case 'setup':
        session = new CallSession({ send, callSid: msg.callSid, from: msg.from, to: msg.to, projects });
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
