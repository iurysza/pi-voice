import { basename } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Option, Predicate, Schema } from 'effect';
import { DELEGATION_CUSTOM_TYPE } from '../core/prompt.ts';
import type { VoiceMode } from '../core/session.ts';
import { formatStepLabel } from '../core/task-ledger.ts';

export interface PiBridgeCallbacks {
  readonly onStepStarted: (tool: string, label: string) => void;
  readonly onStepFinished: (tool: string, failed: boolean) => void;
  readonly onPromptStarted: (prompt: string) => void;
  readonly onPromptEnded: () => void;
  readonly onDelegationSettled: (outcome: 'done' | 'failed', answer: string) => void;
}

export interface PiBridge {
  readonly startTurn: (input: {
    readonly ctx: ExtensionContext;
    readonly taskId: string;
    readonly summary: string;
    readonly request: string;
    readonly mode: VoiceMode;
    readonly model: string;
  }) => void;
  readonly steerTurn: (input: {
    readonly taskId: string;
    readonly version: number;
    readonly instruction: string;
    readonly mode: VoiceMode;
    readonly model: string;
  }) => void;
  readonly abortTurn: (ctx: ExtensionContext) => void;
  readonly resetTracking: () => void;
  readonly dispose: () => void;
}

const TextPart = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
});

const AssistantMessageRecord = Schema.Struct({
  role: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.Unknown),
  stopReason: Schema.optionalKey(Schema.String),
  errorMessage: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Unknown),
});

const ToolArgsPreview = Schema.Struct({
  command: Schema.optionalKey(Schema.String),
  CommandLine: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  Path: Schema.optionalKey(Schema.String),
  file_path: Schema.optionalKey(Schema.String),
  pattern: Schema.optionalKey(Schema.String),
  query: Schema.optionalKey(Schema.String),
});

function extractTextFromContent(content: unknown): string {
  if (Predicate.isString(content)) return content;

  const parts = Schema.decodeUnknownOption(Schema.Array(Schema.Union([Schema.String, TextPart])))(content);

  if (Option.isNone(parts)) return '';

  const texts: string[] = [];

  for (const part of parts.value) {
    if (Predicate.isString(part)) {
      if (part) texts.push(part);
      continue;
    }

    if (part.type !== undefined && part.type !== 'text') continue;

    if (part.text) texts.push(part.text);
  }

  return texts.join('\n\n');
}

function isFailedStop(reason: string | undefined): boolean {
  return reason === 'error' || reason === 'aborted' || reason === 'cancelled';
}

export function extractFinalAssistantReply(messages: readonly unknown[]): {
  readonly outcome: 'done' | 'failed';
  readonly answer: string;
} {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const parsed = Schema.decodeUnknownOption(AssistantMessageRecord)(messages[index]);

    if (Option.isNone(parsed) || parsed.value.role !== 'assistant') continue;

    const failed = Boolean(
      parsed.value.errorMessage
      || parsed.value.error
      || isFailedStop(parsed.value.stopReason),
    );

    const text = extractTextFromContent(parsed.value.content).trim();

    if (failed) {
      return {
        outcome: 'failed',
        answer: text || parsed.value.errorMessage || 'Pi task failed.',
      };
    }

    return { outcome: 'done', answer: text };
  }

  return { outcome: 'done', answer: '' };
}

export function toolStepDetail(args: unknown): string | undefined {
  const parsed = Schema.decodeUnknownOption(ToolArgsPreview)(args);

  if (Option.isNone(parsed)) return undefined;

  const command = parsed.value.command ?? parsed.value.CommandLine;

  if (command?.trim()) return command.trim().split('\n')[0]?.trim();

  const filePath = parsed.value.path ?? parsed.value.Path ?? parsed.value.file_path;

  if (filePath?.trim()) return basename(filePath.trim());

  const query = parsed.value.pattern ?? parsed.value.query;

  if (query?.trim()) return query.trim();

  return undefined;
}

export function createPiBridge(pi: ExtensionAPI, callbacks: PiBridgeCallbacks): PiBridge {
  let pendingDelegations = 0;
  let turnIsDelegation = false;
  let capturedReply: { readonly outcome: 'done' | 'failed'; readonly answer: string } | undefined;

  const unsubscribers: Array<() => void> = [];

  const subscribe = (unsub: (() => void) | void) => {
    if (typeof unsub === 'function') unsubscribers.push(unsub);
  };

  subscribe(pi.on('message_start', event => {
    const msg = event.message as { role?: string; customType?: string };

    if (msg.role === 'custom' && msg.customType === DELEGATION_CUSTOM_TYPE) {
      turnIsDelegation = true;

      if (pendingDelegations > 0) pendingDelegations -= 1;

      return;
    }

    if (msg.role === 'user') {
      // User typed directly in Pi: never treat as a voice delegation settlement.
      turnIsDelegation = false;
    }
  }));

  subscribe(pi.on('tool_execution_start', event => {
    const label = formatStepLabel(event.toolName, toolStepDetail(event.args));
    callbacks.onStepStarted(event.toolName, label);
  }));

  subscribe(pi.on('tool_execution_end', event => {
    callbacks.onStepFinished(event.toolName, event.isError);
  }));

  subscribe(pi.on('ui_prompt_start', event => {
    const prompt = event.title?.trim()
      ? `Pi is waiting for approval: ${event.title.trim()}`
      : 'Pi is waiting for approval in the terminal.';

    callbacks.onPromptStarted(prompt);
  }));

  subscribe(pi.on('ui_prompt_end', () => {
    callbacks.onPromptEnded();
  }));

  subscribe(pi.on('agent_end', event => {
    if (!turnIsDelegation && pendingDelegations === 0) return;

    const messages = Array.isArray(event.messages) ? event.messages : [];
    capturedReply = extractFinalAssistantReply(messages);
  }));

  subscribe(pi.on('agent_settled', event => {
    const wasDelegation = turnIsDelegation || capturedReply !== undefined;
    const reply = capturedReply;
    turnIsDelegation = false;
    capturedReply = undefined;

    if (!wasDelegation) return;

    if (event.aborted) {
      callbacks.onDelegationSettled('failed', reply?.answer || 'Pi task was aborted.');

      return;
    }

    callbacks.onDelegationSettled(reply?.outcome ?? 'done', reply?.answer ?? '');
  }));

  return {
    startTurn(input) {
      pendingDelegations += 1;
      const busy = input.ctx.hasPendingMessages() || !input.ctx.isIdle();

      const options = busy
        ? { triggerTurn: true as const, deliverAs: 'followUp' as const }
        : { triggerTurn: true as const };

      pi.sendMessage({
        customType: DELEGATION_CUSTOM_TYPE,
        content: input.request,
        display: true,
        details: {
          taskId: input.taskId,
          summary: input.summary,
          mode: input.mode,
          model: input.model,
        },
      }, options);
    },
    steerTurn(input) {
      pi.sendMessage({
        customType: DELEGATION_CUSTOM_TYPE,
        content: input.instruction,
        display: true,
        details: {
          taskId: input.taskId,
          version: input.version,
          summary: `Steer ${input.taskId} (v${input.version})`,
          steered: true,
          mode: input.mode,
          model: input.model,
        },
      }, { deliverAs: 'steer', triggerTurn: true });
    },
    abortTurn(ctx) {
      pendingDelegations = 0;
      turnIsDelegation = false;
      capturedReply = undefined;
      ctx.abort();
    },
    resetTracking() {
      pendingDelegations = 0;
      turnIsDelegation = false;
      capturedReply = undefined;
    },
    dispose() {
      for (const unsub of unsubscribers.splice(0)) unsub();
    },
  };
}
