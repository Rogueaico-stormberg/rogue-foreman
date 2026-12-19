# Webhook contract

The agent sends one `POST` per confirmed daily report.

## Headers

| Header | Meaning |
| --- | --- |
| `Content-Type` | `application/json` |
| `X-Timestamp` | Unix seconds when the request was signed |
| `X-Signature` | `sha256=` + hex HMAC-SHA256 of `"{X-Timestamp}.{raw body}"` using `WEBHOOK_SECRET` |
| `Idempotency-Key` | The `report_id`. Retries reuse it, so ignore duplicates |

## Body

```json
{
  "event": "daily_report.created",
  "data": {
    "report_id": "6f1c2a52-1d3e-4c9e-8b0a-3a8f0f2f9a11",
    "call_sid": "CA123...",
    "source": "phone",
    "project_id": "cnc",
    "project_name": "CNC",
    "report_date": "2026-12-18",
    "created_at": "2026-12-18T23:41:07.512Z",
    "caller_number": "+15035550100",
    "called_number": "+15035550199",
    "submitted_by": "Mike",
    "crew_count": 6,
    "trades_on_site": ["framers", "electrician"],
    "weather": "light rain",
    "hours_lost_weather": 2,
    "work_completed": ["Framed second floor north wall"],
    "delays_or_issues": ["Stud delivery arrived late"],
    "materials_needed": [{ "item": "2x6x12 studs", "quantity": "40" }],
    "safety_notes": "none reported",
    "tomorrow_plan": "Start south wall framing"
  }
}
```

Only `report_id`, `source`, `project_id`, `report_date`, and `work_completed` are guaranteed. Every other field appears only if the caller provided it.

`called_number` is the Twilio number the caller dialed. A receiving app can store each company's voice-line number and use it to work out which company a report belongs to, then match `project_name` (or `project_id`) within that company.

## Verifying and receiving (Node/Express)

```js
import crypto from 'node:crypto';

app.post('/webhooks/voice-daily-report', express.raw({ type: 'application/json' }), (req, res) => {
  const ts = req.get('X-Timestamp');
  const body = req.body.toString('utf8');

  // Reject stale requests (5 minute window)
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return res.sendStatus(400);

  const expected = 'sha256=' +
    crypto.createHmac('sha256', process.env.WEBHOOK_SECRET).update(`${ts}.${body}`).digest('hex');
  const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(req.get('X-Signature') || ''));
  if (!ok) return res.sendStatus(401);

  const { data } = JSON.parse(body);
  // 1. Skip if you already stored data.report_id
  // 2. Map data.project_id to your project record
  // 3. Save it as a daily report with source = "phone"
  res.sendStatus(200);
});
```

Respond with any `2xx` once saved. Non-2xx responses are retried three times with backoff.

## Mapping tips

- `project_id` is the id from this service's `projects.json`. Keep the same id (or a lookup table) in your system.
- Store `source: "phone"` so users can tell dictated reports from typed ones, and make them editable after the fact.
- `materials_needed` can feed a purchase list or task.
