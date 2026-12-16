import { Option, Predicate, Schema } from 'effect';
import { DELEGATION_CUSTOM_TYPE, displayedReply, isPrivateAgentText, parseDelegation } from './delegation.ts';

/** Conversational turns carried from the Pi session into a fresh voice session. */
export const CARRYOVER_TURNS = 3;

/** Per-message character cap after stripping and whitespace normalization. */
export const CARRYOVER_MESSAGE_CHARS = 1000;

/** Total character cap across all carried messages (labels excluded). */
export const CARRYOVER_TOTAL_CHARS = 4500;

/** Fenced code blocks longer than this are replaced with a marker. */
export const CARRYOVER_CODE_BLOCK_CHARS = 240;

export const CARRYOVER_TRUNCATION = ' …[truncated]';

const OPEN_TAG = '<recent_pi_context>';

const CLOSE_TAG = '</recent_pi_context>';

const MIN_PARTIAL_CHARS = 120;

export interface CarryoverMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface CarryoverTurn {
  readonly user: string;
  readonly assistant?: string;
}

export interface CarryoverLimits {
  readonly turns: number;
  readonly messageChars: number;
  readonly totalChars: number;
}

export const DEFAULT_CARRYOVER_LIMITS: CarryoverLimits = {
  turns: CARRYOVER_TURNS,
  messageChars: CARRYOVER_MESSAGE_CHARS,
  totalChars: CARRYOVER_TOTAL_CHARS,
};

const TextPart = Schema.Struct({ type: Schema.Literal('text'), text: Schema.String });

const Content = Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]);

const MessageEntry = Schema.Struct({
  type: Schema.Literal('message'),
  message: Schema.Struct({
    role: Schema.String,
    content: Schema.optionalKey(Content),
    customType: Schema.optionalKey(Schema.String),
    stopReason: Schema.optionalKey(Schema.String),
    errorMessage: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Schema.Unknown),
  }),
});

const CustomMessageEntry = Schema.Struct({
  type: Schema.Literal('custom_message'),
  customType: Schema.String,
  content: Content,
});

const decodeMessageEntry = Schema.decodeUnknownOption(MessageEntry);

const decodeCustomMessageEntry = Schema.decodeUnknownOption(CustomMessageEntry);

const decodeTextPart = Schema.decodeUnknownOption(TextPart);

function failedAssistant(message: { readonly stopReason?: string; readonly errorMessage?: string; readonly error?: unknown }): boolean {
  if (message.errorMessage || message.error) return true;

  return message.stopReason === 'error' || message.stopReason === 'aborted' || message.stopReason === 'cancelled';
}

/** Keeps only text parts; images, thinking, tool calls and tool results drop out. */
function contentText(content: typeof Content.Type | undefined): string {
  if (content === undefined) return '';

  if (Predicate.isString(content)) return content;

  return content.flatMap(part => Option.match(decodeTextPart(part), { onNone: () => [], onSome: value => [value.text] })).join('\n');
}

function delegationText(content: typeof Content.Type | undefined): CarryoverMessage | undefined {
  const raw = contentText(content);
  const request = Option.match(parseDelegation(raw), { onNone: () => '', onSome: value => value.request });
  const text = cleanCarryoverText(request);

  return text ? { role: 'user', text } : undefined;
}

/** Removes bulky payloads and collapses whitespace so the text reads as one compact line. */
export function cleanCarryoverText(input: string): string {
  return input
    .replace(/```[^\n]*\n?[\s\S]*?(?:```|$)/g, block => block.length > CARRYOVER_CODE_BLOCK_CHARS ? ' [code block omitted] ' : block)
    .replace(/~~~[^\n]*\n?[\s\S]*?(?:~~~|$)/g, block => block.length > CARRYOVER_CODE_BLOCK_CHARS ? ' [code block omitted] ' : block)
    .replace(/data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=_-]+/g, '[data omitted]')
    .replace(/[A-Za-z0-9+/=]{200,}/g, '[binary omitted]')
    .replace(/<\/?recent_pi_context>/g, '')
    .replace(/<voice_reply_format>[\s\S]*?<\/voice_reply_format>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function truncateCarryover(text: string, max: number): string {
  if (max <= 0) return '';

  if (text.length <= max) return text;

  if (max <= CARRYOVER_TRUNCATION.length) return CARRYOVER_TRUNCATION.trimStart().slice(0, max);

  const room = max - CARRYOVER_TRUNCATION.length;
  const cut = text.slice(0, room);
  const space = cut.lastIndexOf(' ');
  const clean = space > room * 0.6 ? cut.slice(0, space) : cut;

  return `${clean.trimEnd()}${CARRYOVER_TRUNCATION}`;
}

/** Maps one session entry to a conversational message, or undefined when it is not chat. */
export function entryMessage(entry: unknown): CarryoverMessage | undefined {
  const message = decodeMessageEntry(entry);

  if (Option.isSome(message)) {
    const { role, content, customType } = message.value.message;

    if (role === 'user') {
      const text = cleanCarryoverText(contentText(content));

      return text ? { role, text } : undefined;
    }

    if (role === 'assistant') {
      if (failedAssistant(message.value.message)) return undefined;
      const raw = contentText(content);

      if (!raw.trim() || isPrivateAgentText(raw)) return undefined;
      const text = cleanCarryoverText(displayedReply(raw));

      return text ? { role, text } : undefined;
    }

    if (role === 'custom' && customType === DELEGATION_CUSTOM_TYPE) return delegationText(content);

    return undefined;
  }

  const custom = decodeCustomMessageEntry(entry);

  if (Option.isNone(custom) || custom.value.customType !== DELEGATION_CUSTOM_TYPE) return undefined;

  return delegationText(custom.value.content);
}

/**
 * Groups branch entries into turns: one user message plus the final assistant text that followed it.
 * Assistant text before any user message is dropped; tool, thinking, image and custom entries are skipped.
 */
export function carryoverTurns(entries: readonly unknown[]): CarryoverTurn[] {
  const turns: Array<{ user: string; assistant?: string }> = [];

  for (const entry of entries) {
    const message = entryMessage(entry);

    if (!message) continue;

    if (message.role === 'user') {
      turns.push({ user: message.text });
      continue;
    }

    const current = turns.at(-1);

    if (current) current.assistant = message.text;
  }

  return turns;
}

/**
 * Keeps the last N turns and enforces per-message and total caps.
 * The budget fills from newest to oldest; the oldest message that does not fit is cut, older ones are dropped.
 */
export function boundCarryover(turns: readonly CarryoverTurn[], limits: CarryoverLimits = DEFAULT_CARRYOVER_LIMITS): CarryoverMessage[] {
  if (limits.turns <= 0 || limits.messageChars <= 0 || limits.totalChars <= 0) return [];

  const recent = turns.slice(-limits.turns);

  const flat: CarryoverMessage[] = recent.flatMap(turn => turn.assistant === undefined
    ? [{ role: 'user' as const, text: turn.user }]
    : [{ role: 'user' as const, text: turn.user }, { role: 'assistant' as const, text: turn.assistant }]);

  const kept: CarryoverMessage[] = [];
  let remaining = limits.totalChars;

  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const message = flat[index];

    if (!message) continue;

    const capped = truncateCarryover(message.text, limits.messageChars);

    if (capped.length <= remaining) {
      kept.push({ role: message.role, text: capped });
      remaining -= capped.length;
      continue;
    }

    if (remaining >= MIN_PARTIAL_CHARS || (kept.length === 0 && remaining > 0)) {
      kept.push({ role: message.role, text: truncateCarryover(capped, remaining) });
    }

    break;
  }

  kept.reverse();

  return kept;
}

export function formatCarryover(messages: readonly CarryoverMessage[]): string {
  if (messages.length === 0) return '';

  const lines = messages.map(message => `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.text}`);

  return [
    'Recent conversation from this Pi session, oldest first. Use it as background so the conversation continues naturally.',
    'Do not reply to it, summarize it, or read it aloud unless the user asks; wait for the user to speak.',
    OPEN_TAG,
    ...lines,
    CLOSE_TAG,
  ].join('\n');
}

export interface BranchSource {
  readonly sessionManager?: { readonly getBranch?: () => readonly unknown[] } | undefined;
}

/** Reads the active branch and returns bounded carryover messages, or [] when nothing is available. Never throws. */
export function sessionCarryoverMessages(ctx: BranchSource | undefined, limits: CarryoverLimits = DEFAULT_CARRYOVER_LIMITS): CarryoverMessage[] {
  try {
    const branch = ctx?.sessionManager?.getBranch?.();

    if (!Array.isArray(branch) || branch.length === 0) return [];

    return boundCarryover(carryoverTurns(branch), limits);
  } catch {
    return [];
  }
}

/** Reads the active branch and returns the carryover block, or '' when nothing is available. Never throws. */
export function sessionCarryover(ctx: BranchSource | undefined, limits: CarryoverLimits = DEFAULT_CARRYOVER_LIMITS): string {
  return formatCarryover(sessionCarryoverMessages(ctx, limits));
}

export function withCarryover(instructions: string, carryover: string): string {
  return carryover ? `${instructions}\n\n${carryover}` : instructions;
}
