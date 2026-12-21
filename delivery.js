import crypto from 'node:crypto';
import { saveReport } from './store.js';

export function sign(body, secret, timestamp) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

// Always stores the report locally, then pushes it to the customer's webhook (if configured).
// Retries with backoff so a brief outage in the receiving app doesn't lose the report.
export async function deliverReport(report, { url = process.env.WEBHOOK_URL, secret = process.env.WEBHOOK_SECRET, attempts = 3, storeLocally = true } = {}) {
  if (storeLocally) saveReport(report);
  if (!url) return { saved: storeLocally, delivered: false, reason: 'no webhook configured' };

  const body = JSON.stringify({ event: 'daily_report.created', data: report });
  for (let i = 1; i <= attempts; i++) {
    try {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          'Content-Type': 'application/json',
          'X-Timestamp': timestamp,
          'X-Signature': sign(body, secret, timestamp),
          'Idempotency-Key': report.report_id,
        },
        body,
      });
      if (res.ok) return { saved: true, delivered: true };
      console.error(`webhook attempt ${i} failed: HTTP ${res.status}`);
    } catch (err) {
      console.error(`webhook attempt ${i} error:`, err.message);
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
  return { saved: true, delivered: false, reason: 'webhook failed after retries' };
}
