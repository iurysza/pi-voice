import { Option, Predicate, Schema } from 'effect';

export const OPEN = '<realtime_delegation>';

export const CLOSE = '</realtime_delegation>';

export const DELEGATION_CUSTOM_TYPE = 'pi-voice.delegation';

export const MAX_FIELD_BYTES = 4 * 1024;

export const TRUNCATION = '…';

export const MAX_SPEAKABLE_TOKENS = 990;

export const VOICE_REPLY_FORMAT_TAG = 'voice_reply_format';

export const VOICE_REPLY_FORMAT = 'End the final message with one voice_result block. Put a tiny description of the actual result in summary, including failures or unfinished work. Put the complete user-facing response in answer. The summary must not imply success when the answer does not. Leave private reasoning out of the answer.';

const DelegationFields = Schema.Struct({
  request: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  source: Schema.Literals(['handoff', 'transcript_tail_flush']),
});

export type DelegationFields = typeof DelegationFields.Type;

export interface VoiceReply {
  readonly summary?: string;
  readonly answer: string;
  readonly returnedToVoice: boolean;
}

export function approxTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

export function escapeXml(input: string): string {
  return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function unescapeXml(input: string): string {
  return input.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

function boundField(input: string, retain: 'start' | 'end'): string {
  const escaped = escapeXml(input);

  if (Buffer.byteLength(escaped, 'utf8') <= MAX_FIELD_BYTES) return escaped;
  const budget = MAX_FIELD_BYTES - Buffer.byteLength(TRUNCATION, 'utf8');

  if (retain === 'start') {
    let end = escaped.length;

    while (end > 0 && Buffer.byteLength(escaped.slice(0, end), 'utf8') > budget) end -= 1;

    return `${escaped.slice(0, end)}${TRUNCATION}`;
  }

  let start = 0;

  while (start < escaped.length && Buffer.byteLength(escaped.slice(start), 'utf8') > budget) start += 1;

  return `${TRUNCATION}${escaped.slice(start)}`;
}

export function wrapDelegation(input: { readonly request: string; readonly summary?: string; readonly source?: string }): string {
  const request = boundField(input.request, 'start');
  const summary = input.summary?.trim() ? `  <summary>${boundField(input.summary.trim(), 'start')}</summary>\n` : '';
  const sourceLine = input.source === 'transcript_tail_flush' ? '  <source>transcript_tail_flush</source>\n' : '';

  return `${OPEN}\n${sourceLine}${summary}  <request>${request}</request>\n${CLOSE}`;
}

export function delegationContentForModel(content: string, offerFormat: boolean): string {
  const stripped = content.replace(/\s*<voice_reply_format>[\s\S]*?<\/voice_reply_format>/g, '');

  if (!offerFormat) return stripped;

  const format = `  <${VOICE_REPLY_FORMAT_TAG}>${escapeXml(VOICE_REPLY_FORMAT)}</${VOICE_REPLY_FORMAT_TAG}>\n`;

  return stripped.replace(CLOSE, `${format}${CLOSE}`);
}

function xmlField(inner: string, name: string): string | undefined {
  return inner.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`))?.[1];
}

export function parseDelegation(text: string): Option.Option<DelegationFields> {
  const raw = text.trim();

  if (!raw.startsWith(OPEN) || !raw.endsWith(CLOSE)) return Option.none();
  const inner = raw.slice(OPEN.length, raw.length - CLOSE.length);
  const request = xmlField(inner, 'request') ?? xmlField(inner, 'input');

  if (request === undefined) return Option.none();
  const summary = xmlField(inner, 'summary');
  const source = inner.includes('<source>transcript_tail_flush</source>') ? 'transcript_tail_flush' : 'handoff';

  return Schema.decodeUnknownOption(DelegationFields)(summary === undefined
    ? { request: unescapeXml(request), source }
    : { request: unescapeXml(request), summary: unescapeXml(summary), source });
}

export function isPrivateAgentText(text: string): boolean {
  const value = text.trimStart();

  return value.startsWith('[ANALYSIS]') || value.startsWith('[COMMENTARY]');
}

function voiceResultBlock(text: string): { summary?: string; answer: string } | undefined {
  const blocks = [...text.matchAll(/<voice_result>([\s\S]*?)<\/voice_result>/g)];
  const inner = blocks.at(-1)?.[1];

  if (inner === undefined) return undefined;
  const answer = xmlField(inner, 'answer')?.trim();

  if (!answer) return undefined;
  const summary = xmlField(inner, 'summary')?.trim();

  return summary ? { summary, answer } : { answer };
}

/** Text shown in the transcript: the answer alone when a voice_result block is present. */
export function displayedReply(text: string): string {
  const structured = voiceResultBlock(text);

  if (!structured) return text;
  const before = text.slice(0, text.search(/<voice_result>/)).trimEnd();

  return before ? `${before}\n\n${structured.answer}` : structured.answer;
}

export function voiceReply(text: string): VoiceReply | undefined {
  const structured = voiceResultBlock(text);
  const answer = structured?.answer ?? text.trim();

  if (!answer || isPrivateAgentText(answer)) return undefined;

  const reply: { summary?: string; answer: string; returnedToVoice: boolean } = {
    answer,
    returnedToVoice: approxTokens(answer) <= MAX_SPEAKABLE_TOKENS,
  };

  if (structured?.summary) reply.summary = structured.summary;

  return reply;
}

export function speakableFinalText(text: string): string | undefined {
  const reply = voiceReply(text);

  return reply?.returnedToVoice ? reply.answer : undefined;
}

export function isVoiceDelegationMessage(value: unknown): boolean {
  const parsed = Schema.decodeUnknownOption(Schema.Struct({
    customType: Schema.optionalKey(Schema.String),
    content: Schema.optionalKey(Schema.Unknown),
    role: Schema.optionalKey(Schema.String),
  }))(value);

  if (Option.isNone(parsed)) return false;

  if (parsed.value.customType === DELEGATION_CUSTOM_TYPE) return true;

  if (Predicate.isString(parsed.value.content) && parsed.value.content.includes(OPEN)) return true;

  return false;
}

export function isVoiceDelegationTurn(event: unknown): boolean {
  const payload = Schema.decodeUnknownOption(Schema.Struct({
    messages: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    message: Schema.optionalKey(Schema.Unknown),
  }))(event);

  if (Option.isNone(payload)) return false;

  if (payload.value.message && isVoiceDelegationMessage(payload.value.message)) return true;

  return (payload.value.messages ?? []).some(isVoiceDelegationMessage);
}
