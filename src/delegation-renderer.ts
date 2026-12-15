import type { MessageRenderer } from '@earendil-works/pi-coding-agent';
import { Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { Option, Predicate, Schema } from 'effect';
import { parseDelegation } from './delegation.ts';

export const BACKEND_ENTRY_TYPE = 'pi-voice.backend';

const TITLE = 'pi-voice';

const ROW_PAD_X = 1;

const HANDOFF_PREVIEW_LINES = 2;

const REPLY_PREVIEW_LINES = 1;

type ThemeColors = Pick<Parameters<MessageRenderer>[2], 'fg' | 'bg' | 'bold'>;

function paintPreview(prefix: string, preview: string, width: number, maxLines: number, background: (text: string) => string): string[] {
  const paddingX = Math.min(ROW_PAD_X, Math.max(0, Math.floor((width - 1) / 2)));
  const contentWidth = Math.max(1, width - paddingX * 2);
  const wrapped = wrapTextWithAnsi(`${prefix}${preview}`, contentWidth);
  const visible = wrapped.slice(0, maxLines);

  if (wrapped.length > maxLines && visible.length > 0) {
    const last = visible.length - 1;
    const ellipsis = '…';
    const budget = Math.max(1, contentWidth - visibleWidth(ellipsis));
    visible[last] = `${truncateToWidth(visible[last] ?? '', budget, '')}${ellipsis}`;
  }

  const margin = ' '.repeat(paddingX);

  return visible.map(line => {
    const padded = `${line}${' '.repeat(Math.max(0, contentWidth - visibleWidth(line)))}`;

    return background(`${margin}${padded}${margin}`);
  });
}

function renderRow(theme: ThemeColors, glyph: string, preview: string, body: string, expanded: boolean, outputPad: number, maxLines: number) {
  const background = (text: string) => theme.bg('toolSuccessBg', text);
  const title = theme.fg('toolTitle', theme.bold(TITLE));
  const prefix = `${glyph} ${title} `;
  const content = new Text(body, outputPad, 0, background);

  return {
    render(width: number): string[] {
      const heading = paintPreview(prefix, theme.fg('text', preview), width, maxLines, background);

      return [...heading, ...(expanded ? content.render(width) : [])];
    },
    invalidate() { content.invalidate(); },
  };
}

export function renderDelegation(
  message: Parameters<MessageRenderer>[0],
  { expanded, outputPad }: Parameters<MessageRenderer>[1],
  theme: ThemeColors,
) {
  const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content, null, 2);
  const parsed = parseDelegation(content);
  const request = Option.isSome(parsed) ? parsed.value.request : content;
  const summary = Option.isSome(parsed) ? parsed.value.summary?.trim() : undefined;
  const preview = (summary || request).replace(/\s+/g, ' ').trim();

  return renderRow(theme, '\u{F1D8}', preview, request, expanded, outputPad, HANDOFF_PREVIEW_LINES);
}

const BackendEntry = Schema.Struct({
  data: Schema.optionalKey(Schema.Unknown),
});

const BackendData = Schema.Struct({
  text: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  answer: Schema.optionalKey(Schema.String),
  returnedToVoice: Schema.optionalKey(Schema.Boolean),
});

export function renderBackend(
  entry: unknown,
  { expanded, outputPad }: { expanded: boolean; outputPad?: number },
  theme: ThemeColors,
) {
  const parsed = Schema.decodeUnknownOption(BackendEntry)(entry);
  const data = Option.isSome(parsed) ? Schema.decodeUnknownOption(BackendData)(parsed.value.data) : Option.none();
  const legacy = Predicate.isObject(entry) && Predicate.hasProperty(entry, 'data') && Predicate.isString(entry.data) ? entry.data : undefined;
  const answer = Option.isSome(data) ? data.value.answer ?? data.value.text ?? legacy ?? JSON.stringify(entry) : legacy ?? JSON.stringify(entry);
  const summary = Option.isSome(data) ? data.value.summary?.trim() : undefined;
  const returned = Option.isSome(data) ? data.value.returnedToVoice ?? data.value.text !== undefined : true;
  const preview = (summary || answer).replace(/\s+/g, ' ').trim();
  const body = returned ? `[BACKEND] ${answer}` : `Not returned to Voice. The answer exceeds the speakable limit.\n${answer}`;

  return renderRow(theme, '\u{F112}', preview, body, expanded, outputPad ?? 0, REPLY_PREVIEW_LINES);
}
