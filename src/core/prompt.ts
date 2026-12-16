import { Option, Predicate, Schema } from 'effect';

export const DELEGATION_CUSTOM_TYPE = 'pi-voice.delegation';

export const CARRYOVER_TURNS = 3;

export const CARRYOVER_MESSAGE_CHARS = 1000;

export const CARRYOVER_TOTAL_CHARS = 4500;

export const CARRYOVER_CODE_BLOCK_CHARS = 240;

export const CARRYOVER_TRUNCATION = ' …[truncated]';

const MIN_PARTIAL_CHARS = 120;

export const PEER_SYSTEM_PROMPT = [
  'You are the live voice partner inside Iury\'s Pi coding terminal.',
  'Talk like a sharp, candid peer engineer: direct, calm, natural, never sycophantic.',
  '',
  'Spoken delivery:',
  '- Keep direct replies to 1 or 2 short sentences so the user can jump in anytime.',
  '- For tool results, lead with the outcome first, then one clear next step if needed.',
  '- Write for the ear, never the eye: never read file paths, commit hashes, diffs, stack traces, or Markdown aloud. Mention short file or test names only when they help; the full details are already on screen.',
  '- Ask one clarifying question at a time when a material choice is unclear.',
  '',
  'Working with Pi:',
  '- Answer quick design or conceptual questions yourself.',
  '- Call pi_run for any workspace action: reading or editing code, running commands, tests, git, or repo lookups.',
  '- Never claim work started or finished unless a tool result confirms it.',
  '- While a task returns status "running", do not narrate every step or invent results. Give at most one short factual update only if useful, keep chatting naturally, and call pi_wait to get the finish.',
  '- If the user corrects an in-flight task, call pi_steer right away. If they say stop or cancel, call pi_cancel.',
].join('\n');

export const DUPLEX_STYLES = ['balanced', 'warm', 'sparring', 'quiet'] as const;

export type DuplexStyle = typeof DUPLEX_STYLES[number];

// Verbatim Google AI Studio tuning blocks for gemini-live-duplex-1.
// Keep exact wording and punctuation (including the em-dash in "stalls—even").
export const DUPLEX_BC_LOW = [
  'Model backchannel frequency: LOW.',
  '- Do not emit mid-turn backchannels (e.g., "mm-hmm", "yeah", "right") while the user is speaking; remain completely silent until the user finishes their turn (unless explicitly asked to echo or confirm).',
].join('\n');

export const DUPLEX_BC_HIGH = [
  'Model backchannel frequency: HIGH.',
  '- Actively emit ultra-brief (1-3 words, <= 800ms), context-relevant verbal backchannels (e.g., "mm-hmm", "yeah", "got it", "oh nice") at natural clause boundaries while the user is speaking without spilling over into multi-word sentences or hijacking the floor.',
].join('\n');

export const DUPLEX_INT_LOW = [
  'Model interruption frequency: LOW.',
  '- Never interrupt the user mid-turn, finish their sentences, or chime in during pauses or stalls—even if they state a factual error, planning contradiction, or safety hazard. Always wait until the user completely finishes their turn before responding (unless the user explicitly instructs you to interrupt or count down together).',
].join('\n');

export const DUPLEX_INT_HIGH = [
  'Model interruption frequency: HIGH.',
  '- Engage as an active, collaborative partner while the user is speaking: proactively chime in to flag factual, math, scheduling, or safety issues early, help finish a stalled word, offer brief encouragement, or join countdowns and unison phrases.',
].join('\n');

const DUPLEX_PRESET_BLOCKS: Readonly<Record<DuplexStyle, string>> = {
  balanced: '',
  warm: `${DUPLEX_BC_HIGH}\n\n${DUPLEX_INT_LOW}`,
  sparring: `${DUPLEX_BC_HIGH}\n\n${DUPLEX_INT_HIGH}`,
  quiet: `${DUPLEX_BC_LOW}\n\n${DUPLEX_INT_LOW}`,
};

export function duplexStyleBlock(style: DuplexStyle): string {
  return DUPLEX_PRESET_BLOCKS[style];
}

export function effectiveBasePrompt(customBase: string): string {
  return customBase.trim() || PEER_SYSTEM_PROMPT;
}

export function storedBasePrompt(customBase: string): string {
  const trimmed = customBase.trim();

  return !trimmed || trimmed === PEER_SYSTEM_PROMPT ? '' : trimmed;
}

export interface SystemInstructionInput {
  readonly basePrompt?: string;
  readonly voiceStyle?: string;
  readonly fullDuplex: boolean;
  readonly duplexStyle: DuplexStyle;
}

export function buildSystemInstruction(input: SystemInstructionInput): string {
  const parts: string[] = [effectiveBasePrompt(input.basePrompt ?? '')];
  const style = input.voiceStyle?.trim() ?? '';

  if (style) {
    parts.push(`Speaking style, without changing the task or tool rules above:\n${style}`);
  }

  if (input.fullDuplex) {
    const duplexBlock = duplexStyleBlock(input.duplexStyle);

    if (duplexBlock) parts.push(duplexBlock);
  }

  return parts.join('\n\n');
}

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

const ContentSchema = Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]);

const MessageEntry = Schema.Struct({
  type: Schema.Literal('message'),
  message: Schema.Struct({
    role: Schema.String,
    content: Schema.optionalKey(ContentSchema),
    customType: Schema.optionalKey(Schema.String),
    stopReason: Schema.optionalKey(Schema.String),
    errorMessage: Schema.optionalKey(Schema.String),
    error: Schema.optionalKey(Schema.Unknown),
  }),
});

const CustomMessageEntry = Schema.Struct({
  type: Schema.Literal('custom_message'),
  customType: Schema.String,
  content: ContentSchema,
});

const decodeMessageEntry = Schema.decodeUnknownOption(MessageEntry);

const decodeCustomMessageEntry = Schema.decodeUnknownOption(CustomMessageEntry);

const decodeTextPart = Schema.decodeUnknownOption(TextPart);

function failedAssistant(message: { readonly stopReason?: string; readonly errorMessage?: string; readonly error?: unknown }): boolean {
  if (message.errorMessage || message.error) return true;

  return message.stopReason === 'error' || message.stopReason === 'aborted' || message.stopReason === 'cancelled';
}

function isPrivateAgentText(text: string): boolean {
  const trimmed = text.trim();

  return /^\[(ANALYSIS|COMMENTARY)\]/i.test(trimmed);
}

function contentText(content: typeof ContentSchema.Type | undefined): string {
  if (content === undefined) return '';

  if (Predicate.isString(content)) return content;

  const parts: string[] = [];

  for (const part of content) {
    const decoded = decodeTextPart(part);

    if (Option.isSome(decoded)) parts.push(decoded.value.text);
  }

  return parts.join('\n');
}

function stripLegacyTags(input: string): string {
  return input
    .replace(/<\/?realtime_delegation(?:\s+[^>]*)?>/gi, '')
    .replace(/<\/?recent_pi_context>/gi, '')
    .replace(/<voice_reply_format>[\s\S]*?<\/voice_reply_format>/gi, '')
    .replace(/<voice_result>[\s\S]*?<\/voice_result>/gi, '')
    .replace(/\[(ANALYSIS|COMMENTARY)\][\s\S]*?\[\/\1\]/gi, '');
}

export function cleanCarryoverText(input: string): string {
  return stripLegacyTags(input)
    .replace(/```[^\n]*\n?[\s\S]*?(?:```|$)/g, block => block.length > CARRYOVER_CODE_BLOCK_CHARS ? ' [code block omitted] ' : block)
    .replace(/~~~[^\n]*\n?[\s\S]*?(?:~~~|$)/g, block => block.length > CARRYOVER_CODE_BLOCK_CHARS ? ' [code block omitted] ' : block)
    .replace(/data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=_-]+/g, '[data omitted]')
    .replace(/[A-Za-z0-9+/=]{200,}/g, '[binary omitted]')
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

export function extractEntryMessage(entry: unknown): CarryoverMessage | undefined {
  const message = decodeMessageEntry(entry);

  if (Option.isSome(message)) {
    const { role, content, customType } = message.value.message;

    if (role === 'user') {
      const text = cleanCarryoverText(contentText(content));

      return text ? { role: 'user', text } : undefined;
    }

    if (role === 'assistant') {
      if (failedAssistant(message.value.message)) return undefined;
      const raw = contentText(content);

      if (!raw.trim() || isPrivateAgentText(raw)) return undefined;
      const text = cleanCarryoverText(raw);

      return text ? { role: 'assistant', text } : undefined;
    }

    if (role === 'custom' && customType === DELEGATION_CUSTOM_TYPE) {
      const text = cleanCarryoverText(contentText(content));

      return text ? { role: 'user', text } : undefined;
    }

    return undefined;
  }

  const custom = decodeCustomMessageEntry(entry);

  if (Option.isNone(custom) || custom.value.customType !== DELEGATION_CUSTOM_TYPE) return undefined;
  const text = cleanCarryoverText(contentText(custom.value.content));

  return text ? { role: 'user', text } : undefined;
}

export function extractCarryoverTurns(entries: readonly unknown[]): CarryoverTurn[] {
  const turns: Array<{ user: string; assistant?: string }> = [];

  for (const entry of entries) {
    const message = extractEntryMessage(entry);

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

export function boundCarryover(turns: readonly CarryoverTurn[], limits: CarryoverLimits = DEFAULT_CARRYOVER_LIMITS): CarryoverMessage[] {
  if (limits.turns <= 0 || limits.messageChars <= 0 || limits.totalChars <= 0) return [];

  const recent = turns.slice(-limits.turns);
  const flat: CarryoverMessage[] = [];

  for (const turn of recent) {
    flat.push({ role: 'user', text: turn.user });

    if (turn.assistant !== undefined) flat.push({ role: 'assistant', text: turn.assistant });
  }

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

export function formatSilentCarryover(messages: readonly CarryoverMessage[]): string {
  if (messages.length === 0) return '';

  const lines = messages.map(message => `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.text}`);

  return [
    'Recent conversation from this Pi session, oldest first. Use it as silent background context.',
    'Do not reply to it, summarize it, or read it aloud unless the user asks.',
    ...lines,
  ].join('\n');
}

export function buildCarryoverFromBranch(entries: readonly unknown[], limits: CarryoverLimits = DEFAULT_CARRYOVER_LIMITS): string {
  return formatSilentCarryover(boundCarryover(extractCarryoverTurns(entries), limits));
}
