import crypto from 'node:crypto';
import { resolveProject } from './projects.js';
import { deliverReport, sign } from './delivery.js';

export const TOOLS = [
  {
    name: 'submit_daily_report',
    description:
      'Submit the finished daily report for a jobsite. Call this ONLY after you have read the summary back to the caller and they confirmed it is correct.',
    input_schema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name or PIN exactly as the caller gave it.' },
        submitted_by: { type: 'string', maxLength: 160, description: 'Caller name confirmed in the readback. Omit if declined.' },
        submitted_by_title: { type: 'string', maxLength: 160, description: 'Jobsite role or title confirmed in the readback. Omit if declined.' },
        crew_count: { type: 'integer', description: 'Number of workers on site today.' },
        trades_on_site: { type: 'array', items: { type: 'string' } },
        weather: { type: 'string' },
        hours_lost_weather: { type: 'number' },
        work_completed: { type: 'array', items: { type: 'string' }, description: 'One short item per piece of work.' },
        work_in_progress: { type: 'array', items: { type: 'string' }, description: 'Confirmed work started but not finished.' },
        task_updates: { type: 'array', maxItems: 12, items: {
          type: 'object', additionalProperties: false,
          properties: { task_id: { type: 'string' }, status: { enum: ['completed', 'in_progress', 'blocked'] } },
          required: ['task_id', 'status'],
        }, description: 'Only assigned task changes the caller confirmed during readback.' },
        delays_or_issues: { type: 'array', items: { type: 'string' } },
        materials_needed: {
          type: 'array',
          items: {
            type: 'object',
            properties: { item: { type: 'string' }, quantity: { type: 'string' } },
            required: ['item'],
          },
        },
        safety_notes: { type: 'string', description: "Use 'none reported' if the caller had nothing." },
        tomorrow_plan: { type: 'string' },
        daily_log_answers: { type: 'array', maxItems: 20, items: {
          type: 'object', additionalProperties: false, required: ['index','answer'],
          properties: {index:{type:'integer',minimum:0,maximum:19},answer:{type:'string',maxLength:1000}},
        } },
      },
      required: ['project', 'work_completed'],
    },
  },
];

function today(tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date()); // YYYY-MM-DD
}

export async function runTool(name, input, ctx) {
  if (name !== 'submit_daily_report') return JSON.stringify({ error: `unknown tool ${name}` });

  const project = resolveProject(ctx.projects, input.project);
  if (!project) {
    return JSON.stringify({
      error: 'project_not_found',
      message: 'Could not match that project. Ask the caller to repeat the project name or PIN.',
      valid_projects: ctx.projects.map((p) => p.name),
    });
  }

  const { project: _spoken, task_updates: proposed = [], daily_log_answers: suppliedAnswers = [], ...fields } = input;
  const assigned = (ctx.callerTasks || []).filter(task => task.project_id === project.id).slice(0, 12);
  const used = new Set();
  const task_updates = [];
  for (const update of proposed) {
    const task = assigned.find(candidate => candidate.id === update.task_id);
    if (!task?.updated_at || used.has(task.id) || !['completed','in_progress','blocked'].includes(update.status)) {
      return JSON.stringify({ error: 'Confirm the requested changes against the assigned task list before submitting.' });
    }
    used.add(task.id);
    task_updates.push({ task_id: task.id, status: update.status, expected_version: task.updated_at });
  }
  const template = ctx.dailyLog;
  const answers = {};
  for (const entry of suppliedAnswers) {
    if (template?.definition.fields[entry.index]?.source === 'caller' && typeof entry.answer === 'string' && entry.answer.trim())
      answers[entry.index] = entry.answer.trim().slice(0,1000);
  }
  if (template?.definition.fields.some((field,index) => field.source === 'caller' && field.required && !answers[index]))
    return JSON.stringify({error:'Ask the unanswered required daily log questions and confirm their answers before submitting.'});
  const report = {
    report_id: crypto.randomUUID(),
    call_sid: ctx.callSid,
    source: 'phone',
    project_id: project.id,
    project_name: project.name,
    report_date: today(process.env.REPORT_TIMEZONE || 'America/Los_Angeles'),
    created_at: new Date().toISOString(),
    caller_number: ctx.from,
    ...(ctx.guestProof ? {demo_call_proof:ctx.guestProof} : {}),
    called_number: ctx.to,
    ...fields,
    ...(template ? {daily_log_template_version_id:template.id,daily_log_answers:answers} : {}),
    task_updates,
  };

  const result = await deliverReport(report, ctx.delivery);
  return JSON.stringify({ ok: ctx.delivery ? result.delivered : true, report_id: report.report_id, ...result });
}

export const UPDATE_TOOLS = [
  {
    name: 'list_daily_reports',
    description: 'Find the three most recent daily reports for the selected project. Use report_date only if the caller asks for a particular day.',
    input_schema: { type: 'object', properties: { report_date: { type: 'string', format: 'date' } }, additionalProperties: false },
  },
  {
    name: 'update_daily_report',
    description: 'Save changes to one listed report. Call only after the caller selected that report and confirmed your readback. Omit every field the caller did not change.',
    input_schema: {
      type: 'object',
      properties: {
        report_id: { type: 'string' },
        changes: {
          type: 'object', additionalProperties: false, minProperties: 1,
          properties: {
            completed_work: { type: 'string' }, in_progress_work: { type: 'string' },
            blockers: { type: 'string' }, next_steps: { type: 'string' },
            crew_count: { type: 'integer' }, trades_on_site: { type: 'string' },
            weather: { type: 'string' }, hours_lost_weather: { type: 'number' },
            safety_notes: { type: 'string' },
            materials_needed: { type: 'array', items: {
              type: 'object', properties: { item: { type: 'string' }, quantity: { type: 'string' } },
              required: ['item', 'quantity'],
            } },
          },
        },
      },
      required: ['report_id', 'changes'], additionalProperties: false,
    },
  },
];

async function sendUpdateRequest(ctx, event, data, editId) {
  if (ctx.delivery?.storeLocally !== false) return { error: 'Phone updates are unavailable on this line.' };
  const body = JSON.stringify({ event, data: { ...data, called_number: ctx.to, caller_number: ctx.from, project_id: ctx.projectId } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  try {
    const res = await fetch(ctx.delivery.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), body,
      headers: {
        'Content-Type': 'application/json', 'X-Timestamp': timestamp,
        'X-Signature': sign(body, ctx.delivery.secret, timestamp),
        ...(editId ? { 'Idempotency-Key': editId } : {}),
      },
    });
    if (res.ok) return await res.json();
    console.error('phone report update API returned HTTP', res.status);
    return { error: res.status === 409 ? 'The report changed. List it again and reconfirm the edit.' : 'Estimator Pro could not confirm the request.' };
  } catch {
    return { error: 'Estimator Pro could not confirm the request.' };
  }
}

export async function runUpdateTool(name, input, ctx, identity) {
  if (name === 'list_daily_reports') {
    const result = await sendUpdateRequest(ctx, 'daily_report.recent', { report_date: input.report_date });
    ctx.recentReports = Array.isArray(result.reports) ? result.reports : [];
    return JSON.stringify(result);
  }
  if (name !== 'update_daily_report') return JSON.stringify({ error: 'Unknown report update action.' });
  const report = ctx.recentReports?.find(report => report.id === input.report_id);
  if (!report) return JSON.stringify({ error: 'List the reports, then confirm which report to edit.' });
  const request = {
    report_id: report.id, updated_at: report.updated_at, changes: input.changes,
    editor_name: identity.submitted_by, editor_title: identity.submitted_by_title,
  };
  const key = JSON.stringify(request);
  ctx.editIds ??= new Map();
  if (!ctx.editIds.has(key)) ctx.editIds.set(key, crypto.randomUUID());
  return JSON.stringify(await sendUpdateRequest(ctx, 'daily_report.updated', request, ctx.editIds.get(key)));
}
