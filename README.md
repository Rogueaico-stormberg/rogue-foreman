# Rogue Foreman

**Call a number, talk through your day, and a structured daily report lands in your project management system.**

Foremen don't type on a phone with dusty gloves. This agent picks up the phone, asks the questions a daily report needs (crew, work completed, weather, delays, materials, safety, tomorrow's plan), reads the summary back to confirm numbers, and then pushes a signed JSON report to any system through a webhook. A read API lets other tools pull the same reports.

Built for the Twilio Voice AI Hackathon, Track 1 (The Voice AI Agent).

## How it works

```
Foreman's phone
      |  PSTN call
      v
Twilio number --> POST /voice --> TwiML <ConversationRelay>
      |
      |  Twilio handles speech-to-text, text-to-speech, and turn-taking
      v
WebSocket /relay  (this server)
      |  caller's words as text
      v
Claude (Anthropic API, streaming + tool use)
      |  asks follow-ups, confirms numbers, then calls submit_daily_report
      v
Delivery: save locally + signed webhook POST (retries, idempotency key)
      |
      v
Your project management system  (or GET /api/projects/:id/daily-reports)
```

## Quick start

```bash
git clone <this repo> && cd rogue-foreman
npm install
cp .env.example .env              # add your ANTHROPIC_API_KEY, WEBHOOK_URL, secrets
cp projects.example.json projects.json   # list your projects (name + PIN)
npm start
```

Expose the server to Twilio (for example `ngrok http 8080`), put the ngrok host in `PUBLIC_HOST`, then in the Twilio console set your phone number's **"A call comes in"** webhook to `https://<your-host>/voice` (HTTP POST). Call the number.

## Connecting your project management system

Set `WEBHOOK_URL` and `WEBHOOK_SECRET`. Every confirmed report is sent as `daily_report.created` with an HMAC signature. See [docs/webhook-contract.md](docs/webhook-contract.md) for the payload, signature verification, and a receiver example.

Works with Zapier, Make, or n8n out of the box (point them at a webhook trigger), or with any app that can accept a POST.

Prefer pulling over pushing?

```bash
curl -H "Authorization: Bearer $API_KEY" https://<your-host>/api/projects/cnc/daily-reports
```

## Reliability choices

- The agent reads back every number and only submits after the caller confirms, because phone transcription mishears quantities.
- Reports are always saved locally first, then delivered with retries and an idempotency key, so a receiver outage doesn't lose a report.
- Callers can interrupt the agent mid-sentence and correct themselves.

## Project layout

| File | Purpose |
| --- | --- |
| `src/server.js` | Express + WebSocket server, TwiML endpoint, read API |
| `src/agent.js` | Per-call Claude conversation, streaming, interruption handling |
| `src/tools.js` | `submit_daily_report` tool definition and handler |
| `src/delivery.js` | Local save + signed webhook delivery with retries |
| `src/projects.js` | Project lookup by name or PIN |
| `src/prompt.js` | Voice-tuned system prompt |

## Hardening before real customers

This is a hackathon build. Before production: validate Twilio's `X-Twilio-Signature` on `/voice`, replace the JSONL store with a database, add per-company phone numbers and API keys, and store call recordings only with caller consent.

## License

MIT. See [LICENSE](LICENSE).

## Managed company phone lines

Run the shared server as one instance so the HTTPS voice request and its single-use ConversationRelay ticket reach the same process. Set `PUBLIC_HOST`, `ANTHROPIC_API_KEY`, the Twilio account's `TWILIO_AUTH_TOKEN`, `ESTIMATOR_PRO_WEBHOOK_URL` (the voice-daily-report Edge Function), and `ROGUE_FOREMAN_CONFIG_TOKEN` (the same private token configured in Supabase). Use `https://<PUBLIC_HOST>/voice` as the platform voice callback. Company projects and signing credentials are fetched for the dialed number. Managed reports are delivered directly to Estimator Pro, and the standalone report read route is disabled in managed mode.
