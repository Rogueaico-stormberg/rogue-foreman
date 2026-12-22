import crypto from 'node:crypto';
import { resolveProject } from './projects.js';
import { deliverReport } from './delivery.js';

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

  const { project: _spoken, ...fields } = input;
  const report = {
    report_id: crypto.randomUUID(),
    call_sid: ctx.callSid,
    source: 'phone',
    project_id: project.id,
    project_name: project.name,
    report_date: today(process.env.REPORT_TIMEZONE || 'America/Los_Angeles'),
    created_at: new Date().toISOString(),
    caller_number: ctx.from,
    called_number: ctx.to,
    ...fields,
  };

  const result = await deliverReport(report, ctx.delivery);
  return JSON.stringify({ ok: ctx.delivery ? result.delivered : true, report_id: report.report_id, ...result });
}
