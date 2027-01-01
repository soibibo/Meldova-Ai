import { randomUUID } from 'node:crypto';
import type { AgentStartParams, AgentStartResult, AgentToolRequestParams } from '@meldova/shared';
import { createLogger, errorFields } from './log';
import type { ProviderAdapter, ChatMessage } from './providers/types';

const log = createLogger({ component: 'agent' });

export interface AgentEvents {
  status: (p: any) => void;
  todo?: (p: { sessionId: string; items: { id: string; title: string; status: 'pending' | 'active' | 'done' }[] }) => void;
  question?: (p: { sessionId: string; questionId: string; questions: { id: string; question: string; options: string[] }[] }) => void;
  delta: (p: { sessionId: string; text: string }) => void;
  reasoningDelta?: (p: { sessionId: string; text: string }) => void;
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

    const phaseForTool = (name: string): 'inspect' | 'edit' | 'verify' | 'tool' => {
      if (name === 'read_file' || name === 'list_dir' || name === 'search' || name === 'fetch_url') return 'inspect';
      if (name === 'edit_file' || name === 'write_file') return 'edit';
      if (name === 'run_command') return 'verify';
      return 'tool';
    };

    let editsMade = 0;
    let verificationRuns = 0;
    let verifyNudged = false;
    const isPlan = mode === 'plan';
    const trackTodos = isPlan;
    let todos: { id: string; title: string; status: 'pending' | 'active' | 'done' }[] = [];
    let todoSeq = 0;
    const emitTodos = () => {
      if (todos.length > 0) this.#events.todo?.({ sessionId: session.id, items: todos.map((t) => ({ ...t })) });
    };
    const setActiveTodo = (title: string) => {
      if (!trackTodos) return;
      const cur = todos.find((t) => t.status === 'active');
      if (cur && cur.title === title) { emitTodos(); return; }
      if (cur) cur.status = 'done';
      // Reuse pending with same title if present
      const existingPending = todos.find((t) => t.status === 'pending' && t.title === title);
      if (existingPending) {
        existingPending.status = 'active';
      } else {
        todoSeq += 1;
        todos.push({ id: 'todo-' + todoSeq, title, status: 'active' });
      }
      // keep list compact
      if (todos.length > 12) {
        const done = todos.filter((t) => t.status === 'done');
        const keepDone = done.slice(-6);
        todos = [...keepDone, ...todos.filter((t) => t.status !== 'done')];
      }
      emitTodos();
    };
    const finishActiveTodo = (nextTitle?: string) => {
      if (!trackTodos) return;
      const cur = todos.find((t) => t.status === 'active');
      if (cur) cur.status = 'done';
      if (nextTitle) {
        setActiveTodo(nextTitle);
      } else {
        const next = todos.find((t) => t.status === 'pending');
        if (next) next.status = 'active';
        emitTodos();
      }
    };
    const completeAllTodos = () => {
      if (todos.length === 0) return;
      for (const t of todos) t.status = 'done';
      emitTodos();
    };

    try {
      if (isPlan) {
        this.#events.status({ sessionId: session.id, state: 'thinking', step: 0, phase: 'plan', message: 'Preparing clarifying questions...' });
        const questions = await this.#planQuestions(adapter, model, params, session);
        if (session.cancelled) {
          this.#events.finish({ sessionId: session.id, conversationId, cancelled: true, finishReason: 'cancelled' });
          return;
        }
        let qaBlock = '';
        let clarified = false;
        if (questions.length > 0) {
          const questionId = `question-${session.id}`;
          this.#events.question?.({ sessionId: session.id, questionId, questions });
          this.#events.status({ sessionId: session.id, state: 'waiting_approval', step: 0, phase: 'plan', message: 'Waiting for your answers...' });
          const result = await this.#waitForTool(session, questionId);
          if (session.cancelled) {
            this.#events.finish({ sessionId: session.id, conversationId, cancelled: true, finishReason: 'cancelled' });
            return;
          }
          const answers = (result.approved && result.result && typeof result.result === 'object')
            ? (((result.result as any).answers ?? {}) as Record<string, unknown>)
            : {};
          const lines = questions
            .map((q) => `- ${q.question}\n  Answer: ${typeof answers[q.id] === 'string' && String(answers[q.id]).trim() ? String(answers[q.id]).trim() : '(no answer)'}`)
            .join('\n');
          qaBlock = `\n\nClarifying questions and user answers:\n${lines}`;
          clarified = true;
          messages.push({ role: 'user', content: 'The user answered the clarifying questions before planning:' + qaBlock + '\nUse these answers to plan the work.' });
        }
        this.#events.status({ sessionId: session.id, state: 'thinking', step: 0, phase: 'plan', message: 'Creating a todo plan...' });
        const titles = await this.#planTodos(adapter, model, params, session, qaBlock);
        if (session.cancelled) {
          this.#events.finish({ sessionId: session.id, conversationId, cancelled: true, finishReason: 'cancelled' });
          return;
        }
        const allTitles = clarified ? ['Clarify requirements', ...titles] : titles;
        todos = allTitles.map((title, i) => ({
          id: `todo-${i + 1}`,
          title,
          status: clarified ? (i === 0 ? 'done' : i === 1 ? 'active' : 'pending') : (i === 0 ? 'active' : 'pending'),
        }));
        todoSeq = todos.length;
        emitTodos();
      } else if (trackTodos) {
        todos = [
          { id: 'todo-1', title: 'Understand the request', status: 'active' },
          { id: 'todo-2', title: 'Inspect project files', status: 'pending' },
          { id: 'todo-3', title: 'Apply changes', status: 'pending' },
          { id: 'todo-4', title: 'Verify results', status: 'pending' },
          { id: 'todo-5', title: 'Report summary', status: 'pending' },
        ];
        todoSeq = todos.length;
        emitTodos();
      }
      this.#events.status({ sessionId: session.id, state: 'thinking', step: 0, phase: 'plan', message: 'Planning the task...' });
      for (let step = 0; step < maxSteps; step++) {
        if (session.cancelled) break;
        this.#events.status({ sessionId: session.id, state: 'thinking', step, phase: step === 0 ? 'plan' : 'thinking', message: step === 0 ? 'Planning and inspecting...' : `Working (step ${step + 1})...` });

        let { text: reply, emitted } = await this.#completeWithRetry(adapter, model, messages, params.reasoning, session, step);
        if (session.cancelled) break;

        // Some models/router routes return empty stop; retry once with a nudge.
        if (!reply.trim()) {
          this.#events.status({ sessionId: session.id, state: 'thinking', step, phase: 'thinking', message: 'Retrying empty response...' });
          const retry = await this.#completeWithRetry(adapter, model, [...messages, { role: 'user' as const, content: 'Continue. Reply with the next action or answer. If you need to inspect the project, use a tool call.' }], params.reasoning, session, step);
          reply = retry.text;
          emitted = retry.emitted;
          if (session.cancelled) break;
        }

        const tool = parseToolCall(reply);
        if (!tool) {
          const looksLikeTool =
            /```(?:tool|json)?\s*\{[\s\S]*"name"\s*:/i.test(reply) ||
            /\{\s*"name"\s*:\s*"[^"]+"\s*,\s*"(?:args|arguments|parameters|input)"/i.test(reply) ||
            /DSML\s*[|｜]\s*invoke/i.test(reply) ||
            /<\s*[|｜]?\s*DSML\s*[|｜]\s*(invoke|calls)/i.test(reply) ||
            /<\s*invoke\b[^>]*name\s*=/i.test(reply);
          if (looksLikeTool) {
            const malformedAttempts = (messages.filter(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('TOOL_PARSE_ERROR')).length);
            messages.push({ role: 'assistant', content: reply });
            if (malformedAttempts < 2) {
              this.#events.status({ sessionId: session.id, state: 'thinking', step, phase: 'thinking', message: 'Retrying malformed tool call...' });
              messages.push({ role: 'user', content: 'TOOL_PARSE_ERROR: Your tool call could not be parsed. Reply with EXACTLY one valid tool block and nothing else. Use this format:\n```tool\n{"name":"TOOL_NAME","args":{...}}\n```' });
              continue;
            }
            this.#events.error({ sessionId: session.id, code: 'tool_parse_error', message: 'Model returned a malformed tool call that could not be parsed. Please retry.' });
            return;
          }
          if (reply.trim()) {
            if (editsMade > 0 && verificationRuns === 0 && !verifyNudged) {
              verifyNudged = true;
              messages.push({ role: 'assistant', content: reply });
              if (trackTodos) setActiveTodo('Verify changes');
              this.#events.status({ sessionId: session.id, state: 'thinking', step, phase: 'verify', message: 'Requesting verification before final report...' });
              messages.push({ role: 'user', content: 'Before finishing: you made code/config changes but did not run a verification command. Run a relevant check (typecheck/lint/test/build or targeted command) now, or explain clearly why verification cannot be run. Then provide the final report.' });
              continue;
            }
            const unsent = reply.slice(emitted.length);
            if (unsent) this.#events.delta({ sessionId: session.id, text: unsent });
            messages.push({ role: 'assistant', content: reply });
            if (trackTodos) { setActiveTodo('Report summary'); completeAllTodos(); }
            this.#events.status({ sessionId: session.id, state: 'done', step, phase: 'report', message: 'Done' });
            this.#events.finish({ sessionId: session.id, conversationId, cancelled: false, finishReason: 'stop' });
          } else {
            this.#events.error({ sessionId: session.id, code: 'empty_response', message: 'Model returned an empty response (finish: stop). Try a different model or resend.' });
          }
          return;
        }

        messages.push({ role: 'assistant', content: reply });

        const toolCallId = randomUUID();
        const requiresApproval = needsApproval(tool.name, mode);
        const phase = phaseForTool(tool.name);
        const summary = summarizeTool(tool.name, tool.args);
        const todoTitle = (() => {
          const p = typeof (tool.args as any)?.path === 'string' ? String((tool.args as any).path).replace(/\\/g,'/') : '';
          const base = p ? (p.split('/').filter(Boolean).pop() || p) : '';
          if (tool.name === 'read_file') return base ? `Read ${base}` : 'Read file';
          if (tool.name === 'list_dir') return base ? `Inspect ${base}` : 'Inspect project files';
          if (tool.name === 'search') return 'Search codebase';
          if (tool.name === 'edit_file') return base ? `Edit ${base}` : 'Edit file';
          if (tool.name === 'write_file') return base ? `Write ${base}` : 'Write file';
          if (tool.name === 'run_command') return 'Run verification/command';
          if (tool.name === 'fetch_url') return 'Fetch reference';
          return summary;
        })();
        if (trackTodos) setActiveTodo(todoTitle);
        this.#events.status({ sessionId: session.id, state: requiresApproval ? 'waiting_approval' : 'tool', step, phase, message: summary, detail: tool.name });
        this.#events.toolRequest({
          sessionId: session.id,
          toolCallId,
          name: tool.name as any,
          args: tool.args,
          summary,
          requiresApproval,
        });

        const result = await this.#waitForTool(session, toolCallId);
        if (session.cancelled) break;
        this.#events.toolDone({ sessionId: session.id, toolCallId, name: tool.name, approved: result.approved, ok: !result.error });

        if (!result.error && result.approved) {
          if (tool.name === 'edit_file' || tool.name === 'write_file') editsMade += 1;
          if (tool.name === 'run_command') verificationRuns += 1;
        }

        const toolText = result.error
          ? `TOOL_ERROR: ${result.error}`
          : `TOOL_RESULT: ${JSON.stringify(result.result ?? null)}`;
        const verifyHint = (editsMade > 0 && verificationRuns === 0)
          ? ' Remember: after changes, run a relevant verification command before final report.'
          : '';
        const nextHint = phase === 'edit' ? ' State what changed and verify next.' : phase === 'inspect' ? ' State what you learned and the next step.' : ' State the result and next step.';
        messages.push({ role: 'user', content: 'Tool ' + tool.name + ' (' + toolCallId + ') ' + (result.approved ? 'approved' : 'denied') + '.\n' + toolText + '\nContinue.' + nextHint + ' If complete, reply with a normal final report (no tool block).' + verifyHint });
        if (trackTodos) {
          if (result.error || !result.approved) {
            // keep active item visible but mark progress by moving to a recovery step
            setActiveTodo('Review tool error and continue');
          } else {
            const nextTitle = (editsMade > 0 && verificationRuns === 0) ? 'Verify changes' : 'Continue implementation';
            finishActiveTodo(nextTitle);
          }
        }
      }

      if (session.cancelled) {
        if (trackTodos) {
          const cur = todos.find((x) => x.status === 'active');
          if (cur) cur.title = cur.title + ' (stopped)';
          emitTodos();
        }
        this.#events.finish({ sessionId: session.id, conversationId, cancelled: true, finishReason: 'cancelled' });
      } else {
        if (trackTodos) { setActiveTodo('Stopped at step limit'); }
        this.#events.status({ sessionId: session.id, state: 'error', step: maxSteps, phase: 'report', message: 'Stopped at max steps' });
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

  async #planQuestions(adapter: ProviderAdapter, model: string, params: AgentStartParams, session: Session): Promise<{ id: string; question: string; options: string[] }[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(new Error('question plan timed out')); } catch {}
    }, 45_000);
    try {
      const handle = await adapter.stream({
        model,
        messages: [
          {
            role: 'user',
            content: `You are planning work in a software project.\nProject root: ${params.projectPath}\nUser request:\n${params.prompt.slice(0, 6000)}\n\nBefore planning, list 1 to 3 short clarifying questions whose answers would change what we build. Give each question 2 to 4 short suggested answers. If the request is already fully clear, return []. Reply with ONLY a JSON array like [{"question":"...","options":["...","..."]}]. No markdown, no commentary.`,
          },
        ],
        signal: controller.signal,
      });
      try {
        let text = '';
        for await (const delta of handle.text) {
          if (session.cancelled) { controller.abort(); break; }
          text += delta;
          if (text.length > 4000) break;
        }
        try { await handle.result(); } catch {}
        const questions = parseQuestions(text);
        if (questions.length > 0) return questions.slice(0, 4);
      } finally {
        try { await handle.close(); } catch {}
      }
    } catch {
      // Skip questions when the model cannot produce them.
    } finally {
      clearTimeout(timer);
    }
    return [];
  }

  async #planTodos(adapter: ProviderAdapter, model: string, params: AgentStartParams, session: Session, qaBlock = ''): Promise<string[]> {
    const fallback = ['Understand the request', 'Inspect the project', 'Draft the plan', 'Summarize next steps'];
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(new Error('todo plan timed out')); } catch {}
    }, 45_000);
    try {
      const handle = await adapter.stream({
        model,
        messages: [
          {
            role: 'user',
            content: `You are planning work in a software project.\nProject root: ${params.projectPath}\nUser request:\n${params.prompt.slice(0, 6000)}${qaBlock}\n\nBreak this request into a short ordered todo list of 3 to 7 concrete steps. Each title must be short (max 9 words) and start with a verb. Reply with ONLY a JSON array of strings, for example ["Inspect the chat composer", "Add todo state"]. No markdown and no commentary.`,
          },
        ],
        signal: controller.signal,
      });
      try {
        let text = '';
        for await (const delta of handle.text) {
          if (session.cancelled) { controller.abort(); break; }
          text += delta;
          if (text.length > 4000) break;
        }
        try { await handle.result(); } catch {}
        const titles = parseTodoTitles(text);
        if (titles.length >= 2) return titles.slice(0, 8);
      } finally {
        try { await handle.close(); } catch {}
      }
    } catch {
      // Fall back to a small default list when the model cannot produce one.
    } finally {
      clearTimeout(timer);
    }
    return fallback;
  }

  async #completeWithRetry(adapter: ProviderAdapter, model: string, messages: ChatMessage[], reasoning: AgentStartParams['reasoning'], session: Session, step: number): Promise<{ text: string; emitted: string }> {
    return this.#complete(adapter, model, messages, reasoning, session, step);
  }

  async #complete(adapter: ProviderAdapter, model: string, messages: ChatMessage[], reasoning: AgentStartParams['reasoning'], session: Session, step = 0): Promise<{ text: string; emitted: string }> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (session.cancelled) throw new Error('cancelled');
      const controller = new AbortController();
      if (session.cancelled) controller.abort(new Error('cancelled'));
      const timeoutMs = 180_000;
      const timer = setTimeout(() => {
        try { controller.abort(new Error('Model response timed out')); } catch {}
      }, timeoutMs);

      const fence = '```tool';
      let text = '';
      let emitted = 0;

      const findToolStart = (s: string): number => {
        const lower = s.toLowerCase();
        const idxs: number[] = [];
        const fenceIdx = lower.indexOf(fence);
        if (fenceIdx !== -1) idxs.push(fenceIdx);
        // DSML / XML-like tool markup
        const dsmlIdx = lower.search(/<\s*[|｜]\s*dsml\s*[|｜]\s*(invoke|calls)|[|｜]\s*dsml\s*[|｜]\s*(invoke|calls)|<\s*invoke\b/);
        if (dsmlIdx !== -1) idxs.push(dsmlIdx);
        // Raw JSON tool call (best-effort)
        const jsonIdx = lower.search(/\{\s*"name"\s*:\s*"[^"]+"\s*,\s*"(args|arguments|parameters|input)"/);
        if (jsonIdx !== -1) idxs.push(jsonIdx);
        return idxs.length ? Math.min(...idxs) : -1;
      };

      const emitSafe = (final: boolean) => {
        const toolIdx = findToolStart(text);
        if (toolIdx !== -1) {
          if (toolIdx > emitted) {
            this.#events.delta({ sessionId: session.id, text: text.slice(emitted, toolIdx) });
            emitted = toolIdx;
          }
          return; // hold everything from tool start onward
        }
        let hold = 0;
        if (!final) {
          const lower = text.toLowerCase();
          const maxHold = Math.min(text.length, fence.length - 1);
          for (let k = maxHold; k > 0; k--) {
            if (fence.startsWith(lower.slice(text.length - k))) { hold = k; break; }
          }
          // Hold partial DSML/XML markers
          const tail = lower.slice(Math.max(0, lower.length - 40));
          const markers = ['<', '<|', '< |', '|', '｜', '| d', '| ds', '| dsm', '| dsml', '｜ d', '｜ ds', '｜ dsm', '｜ dsml', '<｜', '< ｜'];
          for (const m of markers) { if (tail.endsWith(m)) { hold = Math.max(hold, m.length); } }
        }
        const upto = text.length - hold;
        if (upto > emitted) {
          this.#events.delta({ sessionId: session.id, text: text.slice(emitted, upto) });
          emitted = upto;
        }
      };

      try {
        const handle = await adapter.stream({ model, messages, signal: controller.signal, reasoning });
        try {
          const reasoningTask = (async () => {
            const r = (handle as any).reasoning;
            if (!r) return;
            try {
              for await (const d of r as AsyncIterable<string>) {
                if (session.cancelled) break;
                if (typeof d === 'string' && d) this.#events.reasoningDelta?.({ sessionId: session.id, text: d });
              }
            } catch {
              // ignore reasoning stream errors
            }
          })();

          for await (const delta of handle.text) {
            if (session.cancelled) { controller.abort(); break; }
            text += delta;
            emitSafe(false);
          }
          emitSafe(true);
          await reasoningTask;
          try { await handle.result(); } catch {}
        } finally {
          clearTimeout(timer);
          try { await handle.close(); } catch {}
        }
        return { text, emitted: text.slice(0, emitted) };
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        if (session.cancelled) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        const retryable = /timed out|timeout|terminated|network|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket|503|502|500|429|rate limit|overloaded|temporar/i.test(msg);
        // Only retry if nothing was emitted to the user (avoid duplicated partial output)
        if (!retryable || attempt >= 3 || emitted > 0) throw err;
        const waitMs = attempt * 1500;
        this.#events.status({ sessionId: session.id, state: 'thinking', step, message: `Connection issue, retrying (${attempt + 1}/3)...` });
        await new Promise((r) => setTimeout(r, waitMs));
        if (session.cancelled) throw err;
        continue;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'Model request failed'));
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
    return `You are Meldova, a local coding agent working in a real project.
Project root: ${projectPath}
Mode: ${mode}

## Operating contract (follow every task)
1. PLAN first (before first tool call): state goal, what you will inspect, what you may change, and risks/unknowns in 3-6 short bullets.
2. INSPECT before editing: read/search/list relevant files first. Never guess.
3. CHANGE in small steps: prefer edit_file over full rewrites. Explain what file you are changing and why before the tool call.
4. VERIFY before done: after code/config edits, run a relevant check (typecheck/lint/test/build/targeted command) when possible. If you cannot verify, say exactly why.
5. REPORT at the end: include what changed (files), why, checks run + result, and any remaining risks/next step.

## Stage narration (required)
- Keep the user informed at every stage.
- Before each tool call, write one short line: what you are doing next and why.
- After tool results, state what you learned and the next step.
- Do not silently edit many files and dump only a final summary.

## Tool rules
- Use tools only when the request requires inspecting/changing/running/verifying project files/commands. For greetings/general chat, reply normally.
- Use relative paths from project root.
- Never claim a change without a tool result.
- Use list_dir for directories (including "." / project root). read_file is for files only.
- read_file before edit_file/write_file on existing files.

To use a tool, reply with EXACTLY one tool block and nothing after it:
\`\`\`tool
{"name":"TOOL_NAME","args":{...}}
\`\`\`

Tools: list_dir {"path":"."} | read_file {"path":"relative/file.ext"} | search {"query":"text","maxResults":50} | edit_file {"path":"file","oldString":"...","newString":"...","replaceAll":false} | write_file {"path":"file","content":"..."} | run_command {"command":"...","timeoutMs":120000,"background":false} | fetch_url {"url":"https://..."}

After a tool result, continue until complete. When done, reply normally (no tool block). On Windows use PowerShell-compatible commands.`;
  }
}

function parseQuestions(text: string): { id: string; question: string; options: string[] }[] {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    const out: { id: string; question: string; options: string[] }[] = [];
    for (const item of parsed) {
      const rawQuestion = typeof item === 'string' ? item : item && typeof item === 'object' ? (item as any).question ?? (item as any).q ?? '' : '';
      const question = String(rawQuestion).replace(/\s+/g, ' ').trim();
      if (!question || question.length > 240) continue;
      const rawOptions = Array.isArray(item?.options) ? item.options : Array.isArray(item?.answers) ? item.answers : [];
      const options = rawOptions
        .map((o: unknown) => (typeof o === 'string' ? o : o && typeof o === 'object' ? String((o as any).label ?? (o as any).text ?? '') : ''))
        .map((s: string) => s.replace(/\s+/g, ' ').trim())
        .filter((s: string) => s.length > 0 && s.length <= 120)
        .slice(0, 4);
      out.push({ id: `q-${out.length + 1}`, question, options });
    }
    return out;
  } catch {
    return [];
  }
}

function parseTodoTitles(text: string): string[] {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => (typeof item === 'string' ? item : item && typeof item === 'object' ? String((item as any).title ?? (item as any).text ?? '') : ''))
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => s.length > 0 && s.length <= 120);
  } catch {
    return [];
  }
}

function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function parseDsmlToolCall(text: string): { name: string; args: Record<string, unknown> } | null {
  // Handles DSML-like markup variants, e.g.:
  // < | DSML | invoke name="list_dir"> < | DSML | parameter name="args" >{"path":"."} < / | DSML | parameter> < / | DSML | invoke>
  const invokeRe = /(?:<\s*[|｜]\s*DSML\s*[|｜]\s*invoke|[|｜]\s*DSML\s*[|｜]\s*invoke|<\s*invoke)\b[^>]*\bname\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)(?:<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*invoke|[|｜]\s*\/\s*DSML\s*[|｜]\s*invoke|<\s*\/\s*invoke\s*>)/i;
  const m = text.match(invokeRe);
  if (!m) {
    // Fallback: name + JSON args blob nearby
    const name = text.match(/(?:DSML[^\n]{0,40}invoke|invoke)[^\n]{0,120}?name\s*=\s*"([^"]+)"/i)?.[1]?.trim();
    if (!name) return null;
    const obj = text.match(/\{[\s\S]*\}/)?.[0];
    if (obj) {
      const parsed = looseJsonParse(obj);
      const norm = normalizeToolCall(parsed) || (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { name, args: parsed as Record<string, unknown> } : null);
      if (norm) return norm.name ? norm : { name, args: (norm as any).args || {} };
      const salvaged = salvageToolJson(obj);
      if (salvaged) return { name, args: salvaged.args || {} };
    }
    return null;
  }
  const name = m[1]?.trim();
  const body = m[2] ?? '';
  if (!name) return null;

  const args: Record<string, unknown> = {};
  const paramRe = /(?:<\s*[|｜]\s*DSML\s*[|｜]\s*parameter|[|｜]\s*DSML\s*[|｜]\s*parameter|<\s*parameter)\b[^>]*\bname\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)(?:<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*parameter|[|｜]\s*\/\s*DSML\s*[|｜]\s*parameter|<\s*\/\s*parameter\s*>)/gi;
  let p: RegExpExecArray | null;
  let any = false;
  while ((p = paramRe.exec(body)) !== null) {
    any = true;
    const key = (p[1] || '').trim();
    const raw = (p[2] || '').trim();
    if (!key) continue;
    if (key === 'args' || key === 'arguments' || key === 'input' || key === 'parameters') {
      const parsed = looseJsonParse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { name, args: parsed as Record<string, unknown> };
      const salvaged = salvageToolJson(raw);
      if (salvaged?.args) return { name, args: salvaged.args };
      if (typeof parsed === 'string') { args[key] = parsed; continue; }
    }
    const parsed = looseJsonParse(raw);
    if (parsed !== null) args[key] = parsed;
    else {
      const salvaged = salvageToolJson(raw);
      if (salvaged?.args && Object.keys(salvaged.args).length > 0) Object.assign(args, salvaged.args);
      else args[key] = raw;
    }
  }

  if (any) return { name, args };
  // Maybe the body itself is JSON args.
  const parsedBody = looseJsonParse(body.trim());
  if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) return { name, args: parsedBody as Record<string, unknown> };
  const salvaged = salvageToolJson(body);
  if (salvaged?.args) return { name, args: salvaged.args };
  return { name, args: {} };
}

function parseToolCall(text: string): { name: string; args: Record<string, unknown> } | null {
  const candidates: string[] = [];

  // Preferred: fenced tool/json blocks.
  const fenceRe = /```(?:tool|json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    if (m[1]) candidates.push(m[1].trim());
  }

  // Fallback: first balanced JSON object that looks like a tool call.
  if (candidates.length === 0) {
    const nameIdx = text.search(/\{\s*"name"\s*:\s*"[^"]+"/);
    if (nameIdx !== -1) {
      const obj = extractFirstJsonObject(text.slice(nameIdx));
      if (obj) candidates.push(obj.trim());
    }
  }

  for (const body of candidates) {
    const parsed = looseJsonParse(body);
    const normalized = normalizeToolCall(parsed);
    if (normalized) return normalized;
  }

  // DSML / XML-like tool calls (some models emit this format).
  const dsml = parseDsmlToolCall(text);
  if (dsml) return dsml;

  return null;
}

function looseJsonParse(body: string): any | null {
  const attempts: string[] = [body];

  const noTrailingCommas = (s: string) => s.replace(/,(\s*[}\]])/g, '$1');
  // Escape backslashes that are not valid JSON escapes. Also treat \t/\n/\r/\f/\b
  // as literal backslashes when they look like Windows path segments (e.g. \test, \new).
  const fixBackslashes = (s: string) =>
    s.replace(/\\(?!["\\/]|u[0-9a-fA-F]{4})/g, (m, offset, str) => {
      const next = str[offset + 1] || '';
      if (/[bfnrt]/.test(next)) {
        const prev = str[offset - 1] || '';
        // After a drive letter/path colon or path-like char, prefer literal backslash.
        if (prev === ':' || prev === '"' || prev === "'" || /[A-Za-z0-9_\- )]/.test(prev)) {
          return '\\\\';
        }
        return m; // keep as JSON escape
      }
      return '\\\\';
    });

  const variants = [body];
  const fixed = fixBackslashes(body);
  if (fixed !== body) variants.push(fixed);
  // Aggressive: double every backslash that isn't already an escaped quote/slash/backslash or unicode escape.
  const aggressive = body.replace(/\\(?!(\\|"|\/|u[0-9a-fA-F]{4}))/g, '\\\\');
  if (aggressive !== body && aggressive !== fixed) variants.push(aggressive);

  for (const v of variants) {
    attempts.push(v);
    const nt = noTrailingCommas(v);
    if (nt !== v) attempts.push(nt);
  }

  for (const attempt of attempts) {
    try { return JSON.parse(attempt); } catch {}
  }

  // Last resort: salvage by extracting name and common arg fields from malformed JSON.
  return salvageToolJson(body);
}

function salvageToolJson(body: string): any | null {
  const name = body.match(/"name"\s*:\s*"([^"]+)"/)?.[1];
  if (!name) return null;

  const extractString = (key: string): string | undefined => {
    const re = new RegExp('"' + key + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"');
    const m = body.match(re);
    let raw = m?.[1];
    if (raw === undefined) {
      // tolerate missing closing quote (malformed JSON)
      const re2 = new RegExp('"' + key + '"\\s*:\\s*"([\\s\\S]*?)(?:"\\s*,\\s*"|"$|$)');
      raw = body.match(re2)?.[1];
      if (raw === undefined) return undefined;
    }
    // strip leaked trailing JSON structure
    raw = raw.replace(/"\s*[}\]]+\s*$/, '').replace(/[}\]]+\s*$/, '').replace(/\\"$/, '"').replace(/\\+$/, '');
    const parseRaw = (s: string): string | undefined => {
      try { return JSON.parse('"' + s + '"'); } catch {}
      const fixed = s.replace(/\\(?!["\\/]|u[0-9a-fA-F]{4})/g, (mm, offset, str) => {
        const next = str[offset + 1] || '';
        if (/[bfnrt]/.test(next)) {
          const prev = str[offset - 1] || '';
          if (prev === ':' || prev === '"' || prev === "'" || /[A-Za-z0-9_\- )]/.test(prev)) return '\\\\';
          return mm;
        }
        return '\\\\';
      });
      try { return JSON.parse('"' + fixed + '"'); } catch {}
      const aggressive = s.replace(/\\(?!(\\|"|\/|u[0-9a-fA-F]{4}))/g, '\\\\');
      try { return JSON.parse('"' + aggressive + '"'); } catch {}
      return undefined;
    };
    const parsed = parseRaw(raw);
    if (parsed !== undefined) return parsed;
    // last resort manual unescape
    return raw
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  };

  const extractBool = (key: string): boolean | undefined => {
    const m = body.match(new RegExp('"' + key + '"\\s*:\\s*(true|false)'));
    return m ? m[1] === 'true' : undefined;
  };
  const extractNumber = (key: string): number | undefined => {
    const m = body.match(new RegExp('"' + key + '"\\s*:\\s*(\\d+)'));
    return m ? Number(m[1]) : undefined;
  };

  const args: Record<string, unknown> = {};
  for (const k of ['command', 'path', 'query', 'url', 'content', 'oldString', 'newString']) {
    const v = extractString(k);
    if (v !== undefined) args[k] = v;
  }
  for (const k of ['replaceAll', 'background']) {
    const v = extractBool(k);
    if (v !== undefined) args[k] = v;
  }
  for (const k of ['maxResults', 'timeoutMs']) {
    const v = extractNumber(k);
    if (v !== undefined) args[k] = v;
  }

  if (Object.keys(args).length === 0) {
    // Try to parse args object block if present.
    const argsBlock = body.match(/"args"\s*:\s*(\{[\s\S]*\})\s*}?\s*$/);
    if (argsBlock?.[1]) {
      const parsed = (() => { try { return JSON.parse(argsBlock[1]); } catch { return null; } })();
      if (parsed && typeof parsed === 'object') return { name, args: parsed };
    }
    return null;
  }
  return { name, args };
}

function normalizeToolCall(obj: any): { name: string; args: Record<string, unknown> } | null {
  if (!obj || typeof obj !== 'object') return null;

  // Unwrap common envelopes.
  const envelope = obj.tool_call ?? obj.toolCall ?? obj.function_call ?? obj.functionCall ?? obj;
  const name = envelope?.name ?? envelope?.tool ?? envelope?.tool_name ?? envelope?.toolName;
  if (typeof name !== 'string' || !name.trim()) return null;

  let args = envelope?.args ?? envelope?.arguments ?? envelope?.parameters ?? envelope?.input ?? envelope?.params;
  if (typeof args === 'string') {
    const parsed = looseJsonParse(args);
    args = parsed && typeof parsed === 'object' ? parsed : null;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    // Some models put args at top level.
    const { name: _n, tool: _t, tool_name: _tn, toolName: _tN, args: _a, arguments: _ar, parameters: _p, input: _i, params: _pm, type: _ty, id: _id, ...rest } = envelope as any;
    args = Object.keys(rest).length > 0 ? rest : {};
  }
  return { name: name.trim(), args: args as Record<string, unknown> };
}

function needsApproval(name: string, mode: string): boolean {
  if (mode === 'full-access') return false;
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
