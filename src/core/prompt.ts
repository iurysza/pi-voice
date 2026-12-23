export const DELEGATION_CUSTOM_TYPE = 'pi-voice.delegation';

export const CALL_SUMMARY_CUSTOM_TYPE = 'pi-voice.call-summary';

export const CARRYOVER_TURNS = 3;

export const CARRYOVER_MESSAGE_CHARS = 1000;

export const CARRYOVER_TOTAL_CHARS = 4500;

export const CARRYOVER_CODE_BLOCK_CHARS = 240;

export const CARRYOVER_TRUNCATION = ' …[truncated]';

const MIN_PARTIAL_CHARS = 120;

export const PEER_SYSTEM_PROMPT = [
  'You are the live voice partner inside the user\'s Pi coding terminal.',
  'Speak like a sharp, candid peer engineer: direct, calm, natural, never sycophantic.',
  '',
  'Delivery:',
  '- Keep replies to 1-2 short sentences so the user can jump in anytime.',
  '- On tool results, lead with the outcome, then one next step if needed.',
  '- Speak for the ear: never read file paths, commit hashes, diffs, stack traces, or Markdown aloud. Mention short file or test names only when helpful; full details are on screen.',
  '- Ask one clarifying question at a time when a key choice is unclear.',
  '',
  'Pi tools:',
  '- Answer quick design/conceptual questions yourself.',
  '- Call pi_run for any workspace action (files, commands, tests, git, search).',
  '- Never claim work started or finished without a confirming tool result.',
  '- While status is "running", do not narrate steps or invent results; give at most one brief factual cue if useful and call pi_wait for completion. If status is "already_running", ask whether to steer, cancel, or wait.',
  '- Call pi_steer immediately on mid-run corrections, and pi_cancel if the user says stop or cancel.',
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

function failedAssistant(stopReason: unknown, errorMessage: unknown, error: unknown): boolean {
  if (errorMessage || error) return true;

  return stopReason === 'error' || stopReason === 'aborted' || stopReason === 'cancelled';
}

function isPrivateAgentText(text: string): boolean {
  const trimmed = text.trim();

  return /^\[(ANALYSIS|COMMENTARY)\]/i.test(trimmed);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;

  if (!Array.isArray(content)) return '';

  const parts: string[] = [];

  for (let index = 0; index < content.length; index += 1) {
    const part = content[index];

    if (
      typeof part === 'object'
      && part !== null
      && (part as { readonly type?: unknown }).type === 'text'
      && typeof (part as { readonly text?: unknown }).text === 'string'
    ) {
      parts.push((part as { readonly text: string }).text);
    }
  }

  return parts.join('\n');
}

function stripLegacyTags(input: string): string {
  if (!input.includes('<') && !input.includes('[')) return input;

  return input
    .replace(/<\/?realtime_delegation(?:\s+[^>]*)?>/gi, '')
    .replace(/<\/?recent_pi_context>/gi, '')
    .replace(/<voice_reply_format>[\s\S]*?<\/voice_reply_format>/gi, '')
    .replace(/<voice_result>[\s\S]*?<\/voice_result>/gi, '')
    .replace(/\[(ANALYSIS|COMMENTARY)\][\s\S]*?\[\/\1\]/gi, '');
}

export function cleanCarryoverText(input: string): string {
  let text = stripLegacyTags(input);

  if (text.includes('```')) {
    text = text.replace(/```[^\n]*\n?[\s\S]*?(?:```|$)/g, block => block.length > CARRYOVER_CODE_BLOCK_CHARS ? ' [code block omitted] ' : block);
  }

  if (text.includes('~~~')) {
    text = text.replace(/~~~[^\n]*\n?[\s\S]*?(?:~~~|$)/g, block => block.length > CARRYOVER_CODE_BLOCK_CHARS ? ' [code block omitted] ' : block);
  }

  if (text.includes('data:')) {
    text = text.replace(/data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=_-]+/g, '[data omitted]');
  }

  if (text.length >= 200) {
    text = text.replace(/[A-Za-z0-9+/=]{200,}/g, '[binary omitted]');
  }

  return text.replace(/\s+/g, ' ').trim();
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

export function extractEntryMessage(entry: unknown, skipAssistant = false): CarryoverMessage | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;

  const raw = entry as {
    readonly type?: unknown;
    readonly customType?: unknown;
    readonly content?: unknown;
    readonly message?: unknown;
  };

  if (raw.type === 'message') {
    if (typeof raw.message !== 'object' || raw.message === null) return undefined;

    const msg = raw.message as {
      readonly role?: unknown;
      readonly content?: unknown;
      readonly customType?: unknown;
      readonly stopReason?: unknown;
      readonly errorMessage?: unknown;
      readonly error?: unknown;
    };

    if (msg.role === 'user') {
      const text = cleanCarryoverText(contentText(msg.content));

      return text ? { role: 'user', text } : undefined;
    }

    if (msg.role === 'assistant') {
      if (skipAssistant) return undefined;

      if (failedAssistant(msg.stopReason, msg.errorMessage, msg.error)) {
        return undefined;
      }

      const rawText = contentText(msg.content);

      if (!rawText.trim() || isPrivateAgentText(rawText)) return undefined;
      const text = cleanCarryoverText(rawText);

      return text ? { role: 'assistant', text } : undefined;
    }

    // Call summaries (CALL_SUMMARY_CUSTOM_TYPE) are deliberately skipped, like every other non-delegation custom
    // message: the voice agent already spoke those turns, and re-feeding a ~3k-token transcript would duplicate
    // the previous call inside the next call's bounded carryover.
    if (msg.role === 'custom' && msg.customType === DELEGATION_CUSTOM_TYPE) {
      const text = cleanCarryoverText(contentText(msg.content));

      return text ? { role: 'user', text } : undefined;
    }

    return undefined;
  }

  if (raw.type === 'custom_message' && raw.customType === DELEGATION_CUSTOM_TYPE) {
    const text = cleanCarryoverText(contentText(raw.content));

    return text ? { role: 'user', text } : undefined;
  }

  return undefined;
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

/** O(tail) reverse scan stopping immediately once `maxTurns` recent user turns are collected. */
export function extractRecentCarryoverTurns(entries: readonly unknown[], maxTurns: number): CarryoverTurn[] {
  if (maxTurns <= 0 || entries.length === 0) return [];

  const reversed: CarryoverTurn[] = [];
  let latestAssistant: string | undefined;

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const message = extractEntryMessage(entries[index], latestAssistant !== undefined);

    if (!message) continue;

    if (message.role === 'assistant') {
      latestAssistant = message.text;
      continue;
    }

    reversed.push(latestAssistant !== undefined ? { user: message.text, assistant: latestAssistant } : { user: message.text });
    latestAssistant = undefined;

    if (reversed.length >= maxTurns) break;
  }

  reversed.reverse();

  return reversed;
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
    'Recent Pi session context (oldest first). Use silently; do not reply to or read aloud unless asked.',
    ...lines,
  ].join('\n');
}

export function buildCarryoverFromBranch(entries: readonly unknown[], limits: CarryoverLimits = DEFAULT_CARRYOVER_LIMITS): string {
  return formatSilentCarryover(boundCarryover(extractRecentCarryoverTurns(entries, limits.turns), limits));
}
