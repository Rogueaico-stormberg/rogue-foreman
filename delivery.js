import crypto from 'node:crypto';
import { saveReport } from './store.js';

export function sign(body, secret, timestamp) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export async function deliverReport(report, options = {}) {
  const { storeLocally = true, outbox } = options;
  if (outbox) {
    try {
      outbox.retain(report);
    } catch (error) {
      console.error('Could not write report to the persistent outbox:', error.code || 'storage unavailable');
      return { saved: false, delivered: false, reason: 'persistent report storage is unavailable' };
    }
    return outbox.deliver(report.report_id, original =>
      sendReportWebhook(original, options, { saved: true }));
  }
  if (storeLocally) saveReport(report);
  return sendReportWebhook(report, options, { saved: storeLocally });
}

export async function sendReportWebhook(
  report,
  { url = process.env.WEBHOOK_URL, secret = process.env.WEBHOOK_SECRET, attempts = 3 } = {},
  { saved = false } = {},
) {
  if (!url) return { saved, delivered: false, reason: 'no webhook configured' };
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
      if (res.ok) {
        const receipt = await res.json().catch(() => null);
        const taskResult = Number.isInteger(receipt?.task_updates_applied) && Number.isInteger(receipt?.task_updates_skipped)
          ? { task_updates_applied: receipt.task_updates_applied, task_updates_skipped: receipt.task_updates_skipped }
          : {};
        return { saved: true, delivered: true, ...taskResult };
      }
      console.error(`webhook attempt ${i} failed: HTTP ${res.status}`);
    } catch (err) {
      console.error(`webhook attempt ${i} error:`, err.message);
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
  return { saved, delivered: false, reason: 'webhook failed after retries' };
}
