import { randomUUID } from 'node:crypto';
import type { AgentStartParams, AgentStartResult, AgentToolRequestParams } from '@meldova/shared';
import { createLogger, errorFields } from './log';
import type { ProviderAdapter, ChatMessage } from './providers/types';

const log = createLogger({ component: 'agent' });

export interface AgentEvents {
  status: (p: any) => void;
  delta: (p: { sessionId: string; text: string }) => void;
  toolRequest: (p: AgentToolRequestParams) => void;
  toolDone: (p: any) => void;
  finish: (p: { sessionId: string; conversationId: string; cancelled: boolean; finishReason: string | null }) => void;
  error: (p: { sessionId: string; code: string; message: string }) => void;
}

type PendingTool = { resolve: (v: any) => void; reject: (e: Error) => void };

type Session = {
  id: string;
  cancelled: boolean;
  pendingTools: Map<string, PendingTool>;
};

export class AgentRunner {
  #events: AgentEvents;
  #resolveAdapter: (providerId: string, apiKey: string | null) => Promise<ProviderAdapter>;
  #sessions = new Map<string, Session>();

  constructor(opts: { events: AgentEvents; resolveAdapter: (providerId: string, apiKey: string | null) => Promise<ProviderAdapter> }) {
    this.#events = opts.events;
    this.#resolveAdapter = opts.resolveAdapter;
  }

  cancel(sessionId: string) {
    const s = this.#sessions.get(sessionId);
    if (!s) return { cancelled: false };
    s.cancelled = true;
    for (const [, p] of s.pendingTools) p.reject(new Error('cancelled'));
    s.pendingTools.clear();
    return { cancelled: true };
  }

  provideToolResult(sessionId: string, toolCallId: string, payload: { approved: boolean; result?: unknown; error?: string }) {
    const s = this.#sessions.get(sessionId);
    if (!s) throw new Error('unknown session');
    const p = s.pendingTools.get(toolCallId);
    if (!p) throw new Error('unknown tool call');
    s.pendingTools.delete(toolCallId);
    p.resolve(payload);
    return { ok: true };
  }

  async start(params: AgentStartParams, onStarted: (s: AgentStartResult) => void): Promise<void> {
    const adapter = await this.#resolveAdapter(params.providerId, params.apiKey ?? null);
    const model = params.model ?? adapter.defaultModel;
    if (!model) throw new Error(`provider ${params.providerId} has no model`);
    const sessionId = randomUUID();
    const conversationId = params.conversationId ?? randomUUID();
    const session: Session = { id: sessionId, cancelled: false, pendingTools: new Map() };
    this.#sessions.set(sessionId, session);

    onStarted({ sessionId, providerId: params.providerId, model, conversationId });

    void this.#run(session, adapter, model, params, conversationId);
  }

  async #run(session: Session, adapter: ProviderAdapter, model: string, params: AgentStartParams, conversationId: string) {
    const maxSteps = 20;
    const mode = params.mode ?? 'ask';
    const system = this.#systemPrompt(params.projectPath, mode);
    const prior = (params.messages ?? []).filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');
    const messages: ChatMessage[] = [
      ...prior,
      { role: 'user', content: system + "\n\nUser request:\n" + params.prompt },
    ];

    try {
      for (let step = 0; step < maxSteps; step++) {
        if (session.cancelled) break;
        this.#events.status({ sessionId: session.id, state: 'thinking', step, message: `Step ${step + 1}` });

        let reply = await this.#complete(adapter, model, messages, params.reasoning, session);
        if (session.cancelled) break;

        // Some models/router routes return empty stop; retry once with a nudge.
        if (!reply.trim()) {
          this.#events.status({ sessionId: session.id, state: 'thinking', step, message: 'Retrying empty response...' });
          const nudge = [...messages, { role: 'user' as const, content: 'Continue. Reply with the next action or answer. If you need to inspect the project, use a tool call.' }];
          reply = await this.#complete(adapter, model, nudge, params.reasoning, session);
          if (session.cancelled) break;
        }

        const tool = parseToolCall(reply);
        if (!tool) {
          if (reply.trim()) {
            this.#events.delta({ sessionId: session.id, text: reply });
            messages.push({ role: 'assistant', content: reply });
            this.#events.finish({ sessionId: session.id, conversationId, cancelled: false, finishReason: 'stop' });
          } else {
            this.#events.error({ sessionId: session.id, code: 'empty_response', message: 'Model returned an empty response (finish: stop). Try a different model or resend.' });
          }
          return;
        }

        const before = reply.split('```tool')[0]?.trim();
        if (before) this.#events.delta({ sessionId: session.id, text: before + '\n' });
        messages.push({ role: 'assistant', content: reply });

        const toolCallId = randomUUID();
        const requiresApproval = needsApproval(tool.name, mode);
        this.#events.status({ sessionId: session.id, state: requiresApproval ? 'waiting_approval' : 'tool', step, message: `Tool: ${tool.name}` });
        this.#events.toolRequest({
          sessionId: session.id,
          toolCallId,
          name: tool.name as any,
          args: tool.args,
          summary: summarizeTool(tool.name, tool.args),
          requiresApproval,
        });

        const result = await this.#waitForTool(session, toolCallId);
        if (session.cancelled) break;
        this.#events.toolDone({ sessionId: session.id, toolCallId, name: tool.name, approved: result.approved, ok: !result.error });

        const toolText = result.error
          ? `TOOL_ERROR: ${result.error}`
          : `TOOL_RESULT: ${JSON.stringify(result.result ?? null)}`;
        messages.push({ role: 'user', content: `Tool ${tool.name} (${toolCallId}) ${result.approved ? 'approved' : 'denied'}.\n${toolText}\nContinue. If the task is complete, reply with a normal message (no tool block).` });
      }

      if (session.cancelled) {
        this.#events.finish({ sessionId: session.id, conversationId, cancelled: true, finishReason: 'cancelled' });
      } else {
        this.#events.finish({ sessionId: session.id, conversationId, cancelled: false, finishReason: 'max_steps' });
      }
    } catch (err) {
      if (session.cancelled) {
        this.#events.finish({ sessionId: session.id, conversationId, cancelled: true, finishReason: 'cancelled' });
        return;
      }
      log.warn('agent failed', errorFields(err));
      this.#events.error({ sessionId: session.id, code: 'agent_error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      this.#sessions.delete(session.id);
    }
  }

  async #complete(adapter: ProviderAdapter, model: string, messages: ChatMessage[], reasoning: AgentStartParams['reasoning'], session: Session): Promise<string> {
    const controller = new AbortController();
    if (session.cancelled) controller.abort(new Error('cancelled'));
    const handle = await adapter.stream({ model, messages, signal: controller.signal, reasoning });
    let text = '';
    for await (const delta of handle.text) {
      if (session.cancelled) { controller.abort(); break; }
      text += delta;
      if (!text.includes('```tool')) this.#events.delta({ sessionId: session.id, text: delta });
    }
    try { await handle.result(); } catch {}
    try { await handle.close(); } catch {}
    return text;
  }

  #waitForTool(session: Session, toolCallId: string): Promise<{ approved: boolean; result?: unknown; error?: string }> {
    return new Promise((resolve) => {
      session.pendingTools.set(toolCallId, { resolve, reject: (e) => resolve({ approved: false, error: e.message }) });
      const timer: any = setTimeout(() => {
        if (session.pendingTools.has(toolCallId)) {
          session.pendingTools.delete(toolCallId);
          resolve({ approved: false, error: 'Tool approval timed out' });
        }
      }, 10 * 60 * 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
  }

  #systemPrompt(projectPath: string, mode: string): string {
    return `You are Meldova Build agent. Project root: ${projectPath}. Mode: ${mode}.

To use a tool, reply with EXACTLY one tool block:
\`\`\`tool
{"name":"TOOL_NAME","args":{...}}
\`\`\`

Tools: read_file {"path":"."} | list_dir {"path":"."} | search {"query":"text","maxResults":50} | edit_file {"path":"file","oldString":"...","newString":"...","replaceAll":false} | write_file {"path":"file","content":"..."} | run_command {"command":"...","timeoutMs":120000,"background":false} | fetch_url {"url":"https://..."}

Rules: Use tools to inspect/edit the real project. Inspect before answering. Use relative paths. Never claim changes without tool result. After tool result continue until done. When done reply normally (no tool block). On Windows use PowerShell-compatible commands.`;
  }
}

function parseToolCall(text: string): { name: string; args: Record<string, unknown> } | null {
  const m = text.match(/```tool\s*([\s\S]*?)```/i);
  const body = m?.[1];
  if (!body) return null;
  try {
    const obj = JSON.parse(body.trim());
    if (obj && typeof obj.name === 'string' && obj.args && typeof obj.args === 'object') return { name: obj.name, args: obj.args as Record<string, unknown> };
  } catch {}
  return null;
}

function needsApproval(name: string, mode: string): boolean {
  if (mode === 'plan') return true;
  if (name === 'read_file' || name === 'list_dir' || name === 'search' || name === 'fetch_url') return false;
  if (mode === 'auto-edit' && (name === 'write_file' || name === 'edit_file')) return false;
  return true;
}

function summarizeTool(name: string, args: Record<string, unknown>): string {
  const p = typeof args.path === 'string' ? args.path : '';
  const cmd = typeof args.command === 'string' ? args.command : '';
  const q = typeof args.query === 'string' ? args.query : '';
  switch (name) {
    case 'write_file': return `Write file ${p}`;
    case 'edit_file': return `Edit file ${p}`;
    case 'read_file': return `Read file ${p}`;
    case 'list_dir': return `List directory ${p || '.'}`;
    case 'search': return `Search "${q}"`;
    case 'run_command': return `Run command: ${cmd.slice(0, 120)}`;
    case 'fetch_url': return `Fetch URL ${String(args.url ?? '')}`;
    default: return `Run tool ${name}`;
  }
}
