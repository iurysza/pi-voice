import { Predicate } from 'effect';
import type { Json, ToolDeclaration } from './live-interactions.ts';
import type { ModeCapabilities } from './session.ts';

export const INITIAL_ACK_MS = 10_000;

export const POLL_WAIT_MS = 12_000;

export const ANSWER_VERBATIM_MAX_CHARS = 14_000;

export const ANSWER_HEAD_CHARS = 1_800;

export const ANSWER_TAIL_CHARS = 1_800;

export const MAX_RECENT_STEPS = 8;

export const PI_RUN_TOOL: ToolDeclaration = {
  name: 'pi_run',
  description: 'Start a Pi coding task in the workspace (read/edit files, run commands, tests, git, searches). Fast tasks return the result immediately; slower tasks return a live progress snapshot after ~10 seconds.',
  parameters: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: '3-6 word label for the TUI card (e.g. \'Fix session timeout test\').' },
      request: { type: 'string', description: 'Self-contained engineering brief with exact file/symbol names, constraints, and decisions. Never include raw transcript.' },
    },
    required: ['summary', 'request'],
  },
};

export const PI_WAIT_TOOL: ToolDeclaration = {
  name: 'pi_wait',
  description: 'Wait up to 12 seconds for the active Pi task to finish, hit a prompt, or reach a new milestone. Call this while a task is running so you can announce the real result as soon as it finishes.',
  parameters: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'The active task_id returned by pi_run.' },
    },
    required: ['task_id'],
  },
};

export const PI_STEER_TOOL: ToolDeclaration = {
  name: 'pi_steer',
  description: 'Redirect the currently running Pi coding task immediately when the user changes approach, adds a constraint, or corrects a detail mid-run.',
  parameters: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'The active task_id to steer.' },
      instruction: { type: 'string', description: 'The exact correction or new constraint to inject into Pi.' },
    },
    required: ['task_id', 'instruction'],
  },
};

export const PI_CANCEL_TOOL: ToolDeclaration = {
  name: 'pi_cancel',
  description: 'Immediately stop the currently running Pi coding task when the user says stop, cancel, or never mind.',
  parameters: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'The active task_id to cancel.' },
    },
    required: ['task_id'],
  },
};

export const ALL_VOICE_TOOLS: readonly ToolDeclaration[] = [PI_RUN_TOOL, PI_WAIT_TOOL, PI_STEER_TOOL, PI_CANCEL_TOOL];

export const IDLE_VOICE_TOOLS: readonly ToolDeclaration[] = [PI_RUN_TOOL];

export const RUNNING_VOICE_TOOLS: readonly ToolDeclaration[] = [PI_WAIT_TOOL, PI_STEER_TOOL, PI_CANCEL_TOOL];

export interface TaskStep {
  readonly tool: string;
  readonly label: string;
  readonly startedAtMs: number;
  readonly finishedAtMs?: number;
  readonly failed?: boolean;
}

export type ActiveWaiter =
  | { readonly tag: 'none' }
  | { readonly tag: 'initial_ack'; readonly callId: string; readonly deadlineMs: number }
  | { readonly tag: 'poll'; readonly callId: string; readonly deadlineMs: number };

export type TaskLedgerState =
  | { readonly tag: 'idle'; readonly nextSeq: number }
  | {
      readonly tag: 'running';
      readonly nextSeq: number;
      readonly taskId: string;
      readonly version: number;
      readonly summary: string;
      readonly startedAtMs: number;
      readonly steps: readonly TaskStep[];
      readonly blockingPrompt: string | null;
      readonly waiter: ActiveWaiter;
    }
  | {
      readonly tag: 'finished_unreported';
      readonly nextSeq: number;
      readonly taskId: string;
      readonly version: number;
      readonly summary: string;
      readonly outcome: 'done' | 'failed';
      readonly answer: string;
      readonly steps: readonly TaskStep[];
      readonly finishedAtMs: number;
    };

export type LedgerEvent =
  | { readonly tag: 'tool_call'; readonly callId: string; readonly name: string; readonly args: Readonly<Record<string, Json>> }
  | { readonly tag: 'pi_step_started'; readonly tool: string; readonly label: string }
  | { readonly tag: 'pi_step_finished'; readonly tool: string; readonly failed: boolean }
  | { readonly tag: 'pi_prompt_started'; readonly prompt: string }
  | { readonly tag: 'pi_prompt_ended' }
  | { readonly tag: 'pi_settled'; readonly outcome: 'done' | 'failed'; readonly answer: string }
  | { readonly tag: 'tick' }
  | { readonly tag: 'session_stopped' };

export type LedgerEffect =
  | { readonly tag: 'start_pi_turn'; readonly taskId: string; readonly summary: string; readonly request: string }
  | { readonly tag: 'steer_pi'; readonly taskId: string; readonly version: number; readonly instruction: string }
  | { readonly tag: 'abort_pi'; readonly taskId: string }
  | { readonly tag: 'send_tool_result'; readonly callId: string; readonly name: string; readonly result: Json; readonly isError: boolean }
  | { readonly tag: 'send_context_text'; readonly text: string }
  | { readonly tag: 'update_tools'; readonly scope: 'idle' | 'running' };

export interface LedgerTransition {
  readonly state: TaskLedgerState;
  readonly effects: readonly LedgerEffect[];
}

export function initialLedgerState(): TaskLedgerState {
  return { tag: 'idle', nextSeq: 1 };
}

export function boundPiAnswer(raw: string): string {
  const cleaned = raw
    .replace(/\[(ANALYSIS|COMMENTARY)\][\s\S]*?\[\/\1\]/gi, '')
    .replace(/^(?:\[(ANALYSIS|COMMENTARY)\][^\n]*\n?)+/i, '')
    .replace(/data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=_-]+/g, '[binary data omitted]')
    .replace(/[A-Za-z0-9+/=]{240,}/g, '[binary data omitted]')
    .trim();

  if (!cleaned) return 'Completed with no text output. Check the terminal for details.';

  if (cleaned.length <= ANSWER_VERBATIM_MAX_CHARS) return cleaned;

  return `${cleaned.slice(0, ANSWER_HEAD_CHARS).trimEnd()}\n\n[full details visible in terminal]\n\n${cleaned.slice(-ANSWER_TAIL_CHARS).trimStart()}`;
}

export function formatStepLabel(tool: string, detail?: string): string {
  const cleanTool = tool.trim() || 'tool';
  const cleanDetail = detail?.trim().replace(/\s+/g, ' ') ?? '';

  if (!cleanDetail) return `running ${cleanTool}`;
  const shortDetail = cleanDetail.length > 32 ? `${cleanDetail.slice(0, 31).trimEnd()}…` : cleanDetail;

  if (/^read/i.test(cleanTool)) return `reading ${shortDetail}`;

  if (/^edit/i.test(cleanTool)) return `editing ${shortDetail}`;

  if (/^write/i.test(cleanTool)) return `writing ${shortDetail}`;

  if (/^(bash|exec|shell|run_command)/i.test(cleanTool)) return `running ${shortDetail}`;

  return `${cleanTool} ${shortDetail}`;
}

function stringArg(args: Readonly<Record<string, Json>>, key: string): string {
  const value = args[key];

  return Predicate.isString(value) ? value.trim() : '';
}

function currentStepLabel(steps: readonly TaskStep[], summary: string): string {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];

    if (step && step.finishedAtMs === undefined) return step.label;
  }

  return steps.at(-1)?.label ?? summary;
}

function recentStepLabels(steps: readonly TaskStep[]): string[] {
  return steps.slice(-MAX_RECENT_STEPS).map(step => step.failed ? `${step.label} (failed)` : step.label);
}

function waiterToolName(waiter: Exclude<ActiveWaiter, { readonly tag: 'none' }>): string {
  return waiter.tag === 'initial_ack' ? 'pi_run' : 'pi_wait';
}

function toolReply(callId: string, name: string, result: Json, isError = false): LedgerEffect {
  return { tag: 'send_tool_result', callId, name, result, isError };
}

function runningSnapshot(state: Extract<TaskLedgerState, { readonly tag: 'running' }>, nowMs: number): Json {
  return {
    status: 'running',
    completed: false,
    task_id: state.taskId,
    version: state.version,
    current_step: currentStepLabel(state.steps, state.summary),
    recent_steps: recentStepLabels(state.steps),
    elapsed_s: Math.max(1, Math.round((nowMs - state.startedAtMs) / 1000)),
    instruction: 'Task is STILL RUNNING, not finished. Give one brief factual progress cue or wait quietly, then call pi_wait.',
  };
}

export function reduceLedger(
  state: TaskLedgerState,
  event: LedgerEvent,
  nowMs: number,
  caps: Pick<ModeCapabilities, 'midSessionText'>,
): LedgerTransition {
  switch (event.tag) {
    case 'tool_call': {
      switch (event.name) {
        case 'pi_run': {
          const summary = stringArg(event.args, 'summary');
          const request = stringArg(event.args, 'request');

          if (state.tag === 'running') {
            return {
              state,
              effects: [toolReply(event.callId, 'pi_run', {
                status: 'already_running',
                completed: false,
                task_id: state.taskId,
                version: state.version,
                current_step: currentStepLabel(state.steps, state.summary),
                instruction: 'A task is already running. Ask whether to steer, cancel, or wait for it.',
              })],
            };
          }

          if (!request) {
            return { state, effects: [toolReply(event.callId, 'pi_run', { status: 'error', completed: false, error: 'pi_run requires a non-empty request.' }, true)] };
          }

          const taskId = `t${state.nextSeq}`;
          const effectiveSummary = summary || request.slice(0, 48).trim();

          return {
            state: {
              tag: 'running',
              nextSeq: state.nextSeq + 1,
              taskId,
              version: 1,
              summary: effectiveSummary,
              startedAtMs: nowMs,
              steps: [],
              blockingPrompt: null,
              waiter: { tag: 'initial_ack', callId: event.callId, deadlineMs: nowMs + INITIAL_ACK_MS },
            },
            effects: [
              { tag: 'start_pi_turn', taskId, summary: effectiveSummary, request },
              { tag: 'update_tools', scope: 'running' },
            ],
          };
        }

        case 'pi_wait': {
          const requestedId = stringArg(event.args, 'task_id');

          if (state.tag === 'finished_unreported') {
            if (requestedId && requestedId !== state.taskId) {
              return { state, effects: [toolReply(event.callId, 'pi_wait', { status: 'not_found', completed: false, latest_task_id: state.taskId, instruction: 'No active task with that ID.' })] };
            }

            return {
              state: { tag: 'idle', nextSeq: state.nextSeq },
              effects: [
                toolReply(event.callId, 'pi_wait', { status: state.outcome, completed: true, task_id: state.taskId, version: state.version, answer: state.answer, steps: recentStepLabels(state.steps) }),
                { tag: 'update_tools', scope: 'idle' },
              ],
            };
          }

          if (state.tag === 'running') {
            if (requestedId && requestedId !== state.taskId) {
              return { state, effects: [toolReply(event.callId, 'pi_wait', { status: 'not_found', completed: false, active_task_id: state.taskId, instruction: `No task with ID ${requestedId}. Active task is ${state.taskId}.` })] };
            }

            if (state.blockingPrompt !== null) {
              return { state, effects: [toolReply(event.callId, 'pi_wait', { status: 'needs_user_input', completed: false, task_id: state.taskId, version: state.version, prompt: state.blockingPrompt })] };
            }

            const effects: LedgerEffect[] = state.waiter.tag === 'none'
              ? []
              : [toolReply(state.waiter.callId, waiterToolName(state.waiter), runningSnapshot(state, nowMs))];

            return { state: { ...state, waiter: { tag: 'poll', callId: event.callId, deadlineMs: nowMs + POLL_WAIT_MS } }, effects };
          }

          return { state, effects: [toolReply(event.callId, 'pi_wait', { status: 'not_found', completed: false, instruction: 'No active task with that ID.' })] };
        }

        case 'pi_steer': {
          const requestedId = stringArg(event.args, 'task_id');
          const instruction = stringArg(event.args, 'instruction');

          if (state.tag !== 'running' || (requestedId && requestedId !== state.taskId)) {
            return { state, effects: [toolReply(event.callId, 'pi_steer', { status: 'not_found', completed: false, instruction: 'No active task to steer.' })] };
          }

          if (!instruction) {
            return { state, effects: [toolReply(event.callId, 'pi_steer', { status: 'error', completed: false, error: 'pi_steer requires a non-empty instruction.' }, true)] };
          }

          const nextVersion = state.version + 1;

          return {
            state: { ...state, version: nextVersion },
            effects: [
              { tag: 'steer_pi', taskId: state.taskId, version: nextVersion, instruction },
              toolReply(event.callId, 'pi_steer', { status: 'steered', completed: false, task_id: state.taskId, version: nextVersion, current_step: currentStepLabel(state.steps, state.summary) }),
            ],
          };
        }

        case 'pi_cancel': {
          const requestedId = stringArg(event.args, 'task_id');

          if (state.tag === 'running' && (!requestedId || requestedId === state.taskId)) {
            const effects: LedgerEffect[] = [{ tag: 'abort_pi', taskId: state.taskId }];

            if (state.waiter.tag !== 'none') {
              effects.push(toolReply(state.waiter.callId, waiterToolName(state.waiter), { status: 'cancelled', completed: true, task_id: state.taskId }));
            }

            effects.push(
              toolReply(event.callId, 'pi_cancel', { status: 'cancelled', completed: true, task_id: state.taskId }),
              { tag: 'update_tools', scope: 'idle' },
            );

            return { state: { tag: 'idle', nextSeq: state.nextSeq }, effects };
          }

          if (state.tag === 'finished_unreported' && (!requestedId || requestedId === state.taskId)) {
            return {
              state: { tag: 'idle', nextSeq: state.nextSeq },
              effects: [
                toolReply(event.callId, 'pi_cancel', { status: 'cancelled', completed: true, task_id: state.taskId }),
                { tag: 'update_tools', scope: 'idle' },
              ],
            };
          }

          return { state, effects: [toolReply(event.callId, 'pi_cancel', { status: 'not_found', completed: false, instruction: 'No active task to cancel.' })] };
        }

        default:
          return { state, effects: [toolReply(event.callId, event.name, { status: 'error', error: `Unknown tool: ${event.name}` }, true)] };
      }
    }

    case 'pi_step_started': {
      if (state.tag !== 'running') return { state, effects: [] };
      const step: TaskStep = { tool: event.tool, label: event.label, startedAtMs: nowMs };

      return { state: { ...state, steps: [...state.steps, step].slice(-MAX_RECENT_STEPS) }, effects: [] };
    }

    case 'pi_step_finished': {
      if (state.tag !== 'running') return { state, effects: [] };
      const updated = [...state.steps];

      for (let index = updated.length - 1; index >= 0; index -= 1) {
        const candidate = updated[index];

        if (candidate && candidate.tool === event.tool && candidate.finishedAtMs === undefined) {
          updated[index] = event.failed ? { ...candidate, finishedAtMs: nowMs, failed: true } : { ...candidate, finishedAtMs: nowMs };

          return { state: { ...state, steps: updated }, effects: [] };
        }
      }

      return { state, effects: [] };
    }

    case 'pi_prompt_started': {
      if (state.tag !== 'running') return { state, effects: [] };
      const prompt = event.prompt.trim() || 'Pi is waiting for approval in the terminal.';

      if (state.waiter.tag !== 'none') {
        return {
          state: { ...state, blockingPrompt: prompt, waiter: { tag: 'none' } },
          effects: [toolReply(state.waiter.callId, waiterToolName(state.waiter), { status: 'needs_user_input', completed: false, task_id: state.taskId, version: state.version, prompt })],
        };
      }

      return { state: { ...state, blockingPrompt: prompt }, effects: [] };
    }

    case 'pi_prompt_ended':
      return state.tag === 'running' && state.blockingPrompt !== null
        ? { state: { ...state, blockingPrompt: null }, effects: [] }
        : { state, effects: [] };

    case 'pi_settled': {
      if (state.tag !== 'running') return { state, effects: [] };
      const answer = boundPiAnswer(event.answer);
      const steps = recentStepLabels(state.steps);

      if (state.waiter.tag !== 'none') {
        return {
          state: { tag: 'idle', nextSeq: state.nextSeq },
          effects: [
            toolReply(state.waiter.callId, waiterToolName(state.waiter), { status: event.outcome, completed: true, task_id: state.taskId, version: state.version, answer, steps }),
            { tag: 'update_tools', scope: 'idle' },
          ],
        };
      }

      if (caps.midSessionText) {
        return {
          state: { tag: 'idle', nextSeq: state.nextSeq },
          effects: [
            { tag: 'send_context_text', text: `Pi task ${state.taskId} (${state.summary}) ${event.outcome}: ${answer}` },
            { tag: 'update_tools', scope: 'idle' },
          ],
        };
      }

      return {
        state: {
          tag: 'finished_unreported',
          nextSeq: state.nextSeq,
          taskId: state.taskId,
          version: state.version,
          summary: state.summary,
          outcome: event.outcome,
          answer,
          steps: state.steps,
          finishedAtMs: nowMs,
        },
        effects: [],
      };
    }

    case 'tick':
      if (state.tag !== 'running' || state.waiter.tag === 'none' || nowMs < state.waiter.deadlineMs) {
        return { state, effects: [] };
      }

      return {
        state: { ...state, waiter: { tag: 'none' } },
        effects: [toolReply(state.waiter.callId, waiterToolName(state.waiter), runningSnapshot(state, nowMs))],
      };

    case 'session_stopped':
      return state.tag === 'idle' ? { state, effects: [] } : { state: { tag: 'idle', nextSeq: state.nextSeq }, effects: [] };
  }
}
