import Anthropic from '@anthropic-ai/sdk';
import { TOOLS, runTool } from './tools.js';
import { buildSystemPrompt } from './prompt.js';
import { resolveProject } from './projects.js';

const client = new Anthropic();
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const GREETING = 'Rogue Foreman. Which project is this report for?';
export const WELCOME_GREETING = GREETING;

export class CallSession {
  constructor({ send, callSid, from, to, projects, delivery }) {
    this.send = send; // (obj) => void, writes a ConversationRelay message
    this.ctx = { callSid, from, to, projects, delivery };
    this.system = buildSystemPrompt({
      projects,
      dateText: new Intl.DateTimeFormat('en-US', {
        dateStyle: 'full',
        timeZone: process.env.REPORT_TIMEZONE || 'America/Los_Angeles',
      }).format(new Date()),
    });
    // The welcome greeting is spoken by Twilio, so seed it as the first assistant turn.
    this.messages = [
      { role: 'user', content: '(caller connected)' },
      { role: 'assistant', content: GREETING },
    ];
    this.intakeStep = 'project';
    this.callerIdentity = {};
    this.abort = null;
  }

  interrupt() {
    this.abort?.abort();
  }

  advanceIntake(text) {
    switch (this.intakeStep) {
      case 'project': {
        const project = resolveProject(this.ctx.projects, text);
        if (!project) return 'I couldn’t match that project. What is the project name?';
        this.intakeStep = 'name';
        return `I found ${project.name}. What’s your name?`;
      }
      case 'name':
        if (/^(?:skip|pass|no|no thanks|i(?:'d| would) rather not)[.!]?$/i.test(text.trim())) {
          return 'A name is required so the project team can follow up. What’s your name?';
        }
        this.callerIdentity.submitted_by = text.trim().slice(0, 160);
        this.intakeStep = 'role';
        return 'What’s your job title or role on this project?';
      case 'role':
        if (/^(?:skip|pass|no|no thanks|i(?:'d| would) rather not)[.!]?$/i.test(text.trim())) {
          return 'The report needs your role on the project. What’s your job title or role?';
        }
        this.callerIdentity.submitted_by_title = text.trim().slice(0, 160);
        this.intakeStep = null;
        return 'How many people were on site today?';
      default:
        return null;
    }
  }

  async handlePrompt(text) {
    if (!text?.trim()) return;
    this.interrupt();
    this.messages.push({ role: 'user', content: text });
    const question = this.advanceIntake(text);
    if (question) {
      this.messages.push({ role: 'assistant', content: question });
      this.send({ type: 'text', token: question, last: true });
      return;
    }
    const controller = new AbortController();
    this.abort = controller;
    try {
      await this.runTurn(controller.signal);
    } catch (err) {
      if (controller.signal.aborted) return;
      console.error('turn failed:', err);
      this.say("Sorry, I hit a problem. Could you say that again?");
    } finally {
      if (this.abort === controller) this.abort = null;
      this.send({ type: 'text', token: '', last: true });
    }
  }

  say(token) {
    this.send({ type: 'text', token, last: false });
  }

  async runTurn(signal) {
    // Loop so Claude can call a tool and then speak the result.
    for (let step = 0; step < 4; step++) {
      let spoken = '';
      const stream = client.messages.stream(
        { model: MODEL, max_tokens: 600, system: this.system, tools: TOOLS, messages: this.messages },
        { signal },
      );
      stream.on('text', (delta) => {
        spoken += delta;
        this.say(delta);
      });

      let message;
      try {
        message = await stream.finalMessage();
      } catch (err) {
        // Caller interrupted: keep what was said so the model knows where it was cut off.
        if (signal.aborted && spoken.trim()) this.messages.push({ role: 'assistant', content: spoken.trim() });
        throw err;
      }

      this.messages.push({ role: 'assistant', content: message.content });
      if (message.stop_reason !== 'tool_use') return;

      const results = [];
      for (const block of message.content.filter((b) => b.type === 'tool_use')) {
        const input = block.name === 'submit_daily_report' ? {
          ...block.input,
          submitted_by: block.input.submitted_by?.trim() || this.callerIdentity.submitted_by,
          submitted_by_title: block.input.submitted_by_title?.trim() || this.callerIdentity.submitted_by_title,
        } : block.input;
        const content = await runTool(block.name, input, this.ctx);
        results.push({ type: 'tool_result', tool_use_id: block.id, content });
      }
      this.messages.push({ role: 'user', content: results });
    }
  }
}
