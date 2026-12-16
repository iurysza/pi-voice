import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI, MessageRenderer } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { Option, Redacted } from 'effect';
import { ActionMenu } from '../src/action-menu.ts';
import { DELEGATION_CUSTOM_TYPE, displayedReply, displayedStreamingReply, wrapDelegation } from '../src/delegation.ts';
import { renderBackend, renderDelegation } from '../src/delegation-renderer.ts';
import { applyTranscriptDelta, beginStart, boundText, completeTranscript, initialState, markBackendStarted, markTransportReady } from '../src/domain.ts';
import { GeminiDecoder } from '../src/gemini.ts';
import { createFakeMedia } from '../src/media.ts';
import { PromptOverlay } from '../src/overlay.ts';
import { parseInbound } from '../src/protocol.ts';
import { stripModelFor } from '../src/strip-model.ts';
import { extractSpeakableAssistant } from '../src/text.ts';
import { createFakeTransport } from '../src/transport.ts';
import { renderVoiceStrip, stripWidget, type VoiceStripModel } from '../src/voice-strip.ts';
import voiceExtension from '../extensions/voice.ts';

const ESC = '\x1b';

const BG_OPEN = `${ESC}[48;2;35;45;38m`;

const BG_CLOSE = `${ESC}[49m`;

const FG_COLORS = new Map<string, string>([
  ['error', '230;90;90'],
  ['warning', '230;180;80'],
  ['accent', '100;200;240'],
]);

const ansiTheme = {
  fg: (color: string, text: string) => `${ESC}[38;2;${FG_COLORS.get(color) ?? '210;210;210'}m${text}${ESC}[39m`,
  bg: (_color: string, text: string) => `${BG_OPEN}${text}${BG_CLOSE}`,
  bold: (text: string) => `${ESC}[1m${text}${ESC}[22m`,
};

const hints = { keyText: () => '', keyHint: () => '' };

const WIDTHS = [10, 20, 40, 60, 72, 80, 120] as const;

function assertTuiLinesValid(lines: readonly string[], width: number, label: string, options?: { readonly cardBackground?: boolean }): void {
  for (const [index, line] of lines.entries()) {
    assert.equal(/[\r\n]/.test(line), false, `${label} width=${width} line=${index} contained embedded newline/CR: ${JSON.stringify(line)}`);
    const measured = visibleWidth(line);
    assert.ok(measured <= width, `${label} width=${width} line=${index} exceeded width (${measured} > ${width}): ${JSON.stringify(stripTerminalSequences(line))}`);

    if (options?.cardBackground && width > 0) {
      assert.ok(line.startsWith(BG_OPEN) && line.endsWith(BG_CLOSE), `${label} width=${width} line=${index} missing full background wrapper`);
      const inner = line.slice(BG_OPEN.length, line.length - BG_CLOSE.length);
      assert.equal(inner.includes(`${ESC}[0m`), false, `${label} width=${width} line=${index} leaked SGR 0 inside background`);
      assert.equal(inner.includes(BG_CLOSE), false, `${label} width=${width} line=${index} leaked SGR 49 inside background`);
    }
  }
}

test('delegation and backend cards maintain strict width, newline, and background invariants across all widths and tricky payloads', () => {
  const trickyPayloads = [
    {
      name: 'empty/minimal',
      summary: '',
      request: '',
      answer: '',
    },
    {
      name: 'multi-paragraph markdown + code + long URL',
      summary: 'Refactor rendering for https://example.com/a/very/long/path/with/many/segments/that/never/breaks',
      request: [
        'First paragraph with **bold**, `inline_code()`, and a long URL: https://example.com/a/very/long/path/with/many/segments/that/never/breaks.',
        '',
        '```ts',
        'const x = "hello\\nworld";\t// tabbed comment',
        '```',
        '',
        'Third paragraph with CRLF\r\nand bare CR\rand raw ANSI \x1b[31mred\x1b[0m text.',
      ].join('\n'),
      answer: 'Updated `src/delegation-renderer.ts` and `extensions/voice.ts`.\r\n\r\n- Fixed streaming tags\n- Fixed background SGR 0 resets\n- Verified https://example.com/extremely/long/url/without/spaces/1234567890',
    },
    {
      name: 'unicode, emoji, CJK, and combining marks',
      summary: '🎙️ 音声テスト: café naïve résumé 🚀🔥✨ 日本語テキストの折り返し確認',
      request: 'Handle wide graphemes: 日本語テスト 🎧🎙️🔊 and accents café naïve résumé\nSecond line with emoji 👨‍👩‍👧‍👦 and tabs\tindented.',
      answer: '✅ 完了しました！All 音声 checks passed for café 🚀.',
    },
  ];

  for (const payload of trickyPayloads) {
    const content = wrapDelegation(payload.summary ? { request: payload.request, summary: payload.summary } : { request: payload.request });

    const delMsg = {
      role: 'custom' as const,
      customType: DELEGATION_CUSTOM_TYPE,
      content,
      display: true,
      details: { provider: 'gemini', model: 'gemini-4-live', source: 'handoff' },
      timestamp: 0,
    };

    for (const width of WIDTHS) {
      for (const expanded of [false, true]) {
        const delLines = renderDelegation(delMsg, { expanded, outputPad: 1, ...hints }, ansiTheme).render(width);
        assertTuiLinesValid(delLines, width, `delegation(${payload.name}, expanded=${expanded})`, { cardBackground: true });

        if (!expanded) assert.ok(delLines.length >= 1 && delLines.length <= 2);

        for (const returnedToVoice of [true, false]) {
          const backLines = renderBackend({
            data: { summary: payload.summary, answer: payload.answer, returnedToVoice },
          }, { expanded }, ansiTheme).render(width);

          assertTuiLinesValid(backLines, width, `backend(${payload.name}, expanded=${expanded}, returned=${returnedToVoice})`, { cardBackground: true });

          if (!expanded) assert.equal(backLines.length, 1);
        }
      }
    }
  }
});

test('long single-token URL previews stay visible on collapsed cards instead of vanishing', () => {
  const url = 'https://example.com/a/very/long/single/token/url/path/without/spaces';
  const back40 = renderBackend({ data: { summary: url, answer: url, returnedToVoice: true } }, { expanded: false }, ansiTheme).render(40);
  const plain40 = stripTerminalSequences(back40[0] ?? '');
  assert.ok(plain40.includes('https://example.'), `expected URL prefix to remain visible, got: ${plain40}`);
  assert.ok(plain40.includes('…'));
  assertTuiLinesValid(back40, 40, 'backend-long-url-40', { cardBackground: true });

  const back32 = renderBackend({ data: { summary: url, answer: url, returnedToVoice: true } }, { expanded: false }, ansiTheme).render(32);
  const plain32 = stripTerminalSequences(back32[0] ?? '');
  assert.ok(plain32.includes('https://example.'), `expected URL prefix on narrow card, got: ${plain32}`);
  assert.ok(plain32.trimEnd().endsWith('…'));
  assertTuiLinesValid(back32, 32, 'backend-long-url-32', { cardBackground: true });
});

test('voice strip, overlays, and prompt overlays never overflow width or emit embedded newlines', () => {
  const models: VoiceStripModel[] = [
    {
      phase: 'connecting', activity: 'connecting', micLive: false, micMuted: false,
      micHistory: [], speakerHistory: [], muteHint: 'alt+m', animations: true, startedAt: 0, providerLabel: 'gemini-4-live',
    },
    {
      phase: 'active', activity: 'replying', streaming: true, micLive: true, micMuted: false,
      micHistory: [0, 80, 180, 255], speakerHistory: [10, 40, 200], muteHint: 'ctrl+shift+m', animations: true, startedAt: 0, providerLabel: 'gpt-realtime-2.1',
    },
    {
      phase: 'active', activity: 'error: Gemini rejected GEMINI_API_KEY\nCheck env\r\nline 3', micLive: false, micMuted: false,
      micHistory: [], speakerHistory: [], muteHint: 'alt+m', animations: true, startedAt: 0, providerLabel: 'gemini-4-live',
    },
    {
      phase: 'active', activity: 'hearing 🎙️ 日本語', micLive: true, micMuted: false,
      micHistory: [255, 255, 255, 255, 255, 255], speakerHistory: [0, 0], muteHint: null, animations: false, startedAt: 0,
    },
  ];

  const menu = new ActionMenu('Voice › Settings with a very long title\nand newline', [
    { key: 'g', label: 'Provider', description: 'Gemini Live\nwith details', value: 'provider' },
    { key: 'v', label: 'Voice', description: 'Aoede (current) — very long description that must truncate cleanly', value: 'voice' },
  ], ansiTheme, () => {}, {
    subtitle: 'Changes apply on next session\nsecond line',
    status: 'active · listening',
  });

  const prompt = new PromptOverlay('Voice › Mute shortcut (long title)', 'ctrl+shift+alt+m', ansiTheme, () => {}, 'Enter a Pi key id\nnever ctrl+m');

  for (const width of WIDTHS) {
    for (const [index, model] of models.entries()) {
      const stripLines = renderVoiceStrip(model, width, 350, ansiTheme);
      assertTuiLinesValid(stripLines, width, `voice-strip(${index})`);
    }

    assertTuiLinesValid(menu.render(width), width, 'action-menu');
    assertTuiLinesValid(prompt.render(width), width, 'prompt-overlay');
  }

  // On narrow error strip, the error text remains visible instead of being hidden behind mute controls.
  const narrowError = stripTerminalSequences(renderVoiceStrip(models[2]!, 48, 0, ansiTheme)[0]);
  assert.match(narrowError, /error: Gemini/);
  assert.doesNotMatch(narrowError, /mute/);
});

test('stripWidget does not spin a redundant interval timer while active and not streaming', async () => {
  let renders = 0;

  const model: VoiceStripModel = {
    phase: 'active', activity: 'listening', micLive: true, micMuted: false,
    micHistory: [200, 220], speakerHistory: [180], muteHint: 'alt+m', animations: true, startedAt: 0,
  };

  const component = stripWidget(() => model)({ requestRender: () => { renders += 1; } }, ansiTheme);
  component.render(60);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(renders, 0);
  component.dispose();

  // Streaming replies DO animate the calm spinner.
  let streamRenders = 0;
  const streamingModel: VoiceStripModel = { ...model, activity: 'replying', streaming: true };
  const streamingComp = stripWidget(() => streamingModel)({ requestRender: () => { streamRenders += 1; } }, ansiTheme);
  streamingComp.render(60);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.ok(streamRenders >= 1);
  streamingComp.dispose();
});

test('displayedStreamingReply hides raw voice_result tags at every streaming prefix without flickering', () => {
  const full = 'Quick note.\n\n<voice_result>\n<summary>Fixed tests</summary>\n<answer>All **42** tests pass now.\n\n- Cleaned card renderer\n- Fixed streaming</answer>\n</voice_result>';

  for (let end = 1; end <= full.length; end += 1) {
    const partial = full.slice(0, end);
    const rendered = displayedStreamingReply(partial, true);
    assert.equal(rendered.includes('<voice_result'), false, `leaked <voice_result at offset ${end}: ${JSON.stringify(rendered)}`);
    assert.equal(rendered.includes('</voice_result'), false, `leaked </voice_result at offset ${end}: ${JSON.stringify(rendered)}`);
    assert.equal(rendered.includes('<summary'), false, `leaked <summary at offset ${end}: ${JSON.stringify(rendered)}`);
    assert.equal(rendered.includes('</summary'), false, `leaked </summary at offset ${end}: ${JSON.stringify(rendered)}`);
    assert.equal(rendered.includes('<answer'), false, `leaked <answer at offset ${end}: ${JSON.stringify(rendered)}`);
    assert.equal(rendered.includes('</answer'), false, `leaked </answer at offset ${end}: ${JSON.stringify(rendered)}`);
  }

  assert.equal(
    displayedReply(full),
    'Quick note.\n\nAll **42** tests pass now.\n\n- Cleaned card renderer\n- Fixed streaming',
  );

  // Unclosed / aborted voice_result block still shows clean answer without raw XML.
  assert.equal(
    displayedReply('<voice_result><summary>Partial</summary><answer>Stopped midway here'),
    'Stopped midway here',
  );

  // Fenced code blocks documenting <voice_result> stay intact.
  const codeDoc = 'Example format:\n```xml\n<voice_result><summary>s</summary><answer>a</answer></voice_result>\n```';
  assert.equal(displayedReply(codeDoc), codeDoc);
  assert.equal(displayedStreamingReply(codeDoc, true), codeDoc);
});

test('Gemini and OpenAI transcript delta streams assemble cleanly without duplication or broken UTF-16 surrogates', () => {
  // Gemini: incremental deltas + duplicate finished snapshot + cumulative frame + CRLF/control chars.
  const decoder = new GeminiDecoder();
  const decode = (msg: Readonly<Record<string, unknown>>) => decoder.decode(JSON.stringify(msg));

  assert.deepEqual(decode({ serverContent: { inputTranscription: { text: 'check ' } } }), [{ type: 'input_transcript_delta', delta: 'check ' }]);
  assert.deepEqual(decode({ serverContent: { inputTranscription: { text: 'the logs\r\n\u0000' } } }), [{ type: 'input_transcript_delta', delta: 'the logs\n' }]);
  // Duplicate final snapshot with finished: true must NOT double the transcript.
  assert.deepEqual(decode({ serverContent: { inputTranscription: { text: 'check the logs', finished: true } } }), [{ type: 'input_transcript_done', text: 'check the logs' }]);

  // Cumulative outputTranscription stream where a later chunk repeats the prefix.
  assert.deepEqual(decode({ serverContent: { outputTranscription: { text: 'I checked the logs ' } } }), [{ type: 'output_transcript_delta', delta: 'I checked the logs ' }]);
  assert.deepEqual(decode({ serverContent: { outputTranscription: { text: 'I checked the logs and found two bugs.' } } }), [{ type: 'output_transcript_delta', delta: 'and found two bugs.' }]);
  assert.deepEqual(decode({ serverContent: { outputTranscription: { text: 'I checked the logs and found two bugs.', finished: true } } }), [{ type: 'output_transcript_done', text: 'I checked the logs and found two bugs.' }]);

  // OpenAI Realtime transcript deltas + state accumulation.
  let state = markTransportReady(markBackendStarted(beginStart(initialState())));

  for (const frame of [
    { type: 'response.output_audio_transcript.delta', delta: 'All ' },
    { type: 'response.output_audio_transcript.delta', delta: 'tests ' },
    { type: 'response.output_audio_transcript.delta', delta: 'passed.' },
    { type: 'response.output_audio_transcript.done', transcript: 'All tests passed.' },
  ]) {
    const parsed = Option.getOrThrow(parseInbound(frame));

    if (parsed.type === 'output_transcript_delta') state = applyTranscriptDelta(state, 'assistant', parsed.delta);
    else if (parsed.type === 'output_transcript_done') state = completeTranscript(state, 'assistant', parsed.text);
  }

  assert.equal(state.transcriptRole, 'assistant');
  assert.equal(state.transcript, 'All tests passed.');

  // Inactive state rejects completeTranscript; boundText never leaves a lone UTF-16 high surrogate.
  assert.equal(completeTranscript(initialState(), 'user', 'ignored').transcript, '');
  const emoji = '🚀';
  const bounded = boundText(`${'a'.repeat(1022)}${emoji}`, 1024);
  const lastCode = bounded.charCodeAt(bounded.length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false);

  // extractSpeakableAssistant ignores thinking/toolCall parts and preserves paragraph breaks.
  assert.equal(extractSpeakableAssistant({
    messages: [{
      role: 'assistant',
      content: [
        { type: 'thinking', text: 'must ignore' },
        { type: 'text', text: 'First paragraph.' },
        { type: 'text', text: 'Second paragraph.' },
      ],
    }],
  }), 'First paragraph.\n\nSecond paragraph.');
});

test('message_end hides voice_result in place while agent_end and agent_settled preserve summary and exact answer', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-reply-roundtrip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settingsPath = path.join(root, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ showBackendMessages: true, showStrip: true }));

  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> }>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const transformers: Array<(md: string, ctx: { isStreaming: boolean }) => string> = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  const messages: Array<{ customType: string; content: string; details?: unknown }> = [];
  const statusCalls: Array<string | undefined> = [];
  const bus = { emit() {}, on() { return () => {}; } };

  const ui = {
    widget: undefined as unknown,
    theme: ansiTheme,
    setWidget(_id: string, value: unknown) { this.widget = value; },
    setStatus(_key: string, value: string | undefined) { statusCalls.push(value); },
    notify() {},
    async custom() { return undefined; },
    async editor() { return undefined; },
  };

  const api = {
    events: bus,
    registerMessageRenderer(_name: string, _renderer: MessageRenderer) {},
    registerEntryRenderer() {},
    registerMarkdownTransformer(fn: (md: string, ctx: { isStreaming: boolean }) => string) { transformers.push(fn); },
    appendEntry(customType: string, data: unknown) { entries.push({ customType, data }); },
    registerCommand(name: string, spec: { handler: (args: string, ctx: unknown) => Promise<unknown> }) { commands.set(name, spec); },
    registerShortcut() {},
    on(name: string, handler: (...args: unknown[]) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    sendMessage(message: { customType: string; content: string; details?: unknown }) { messages.push(message); },
  };

  const ctx = {
    mode: 'tui',
    ui,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => [] },
  };

  const invoke = (name: string, event: unknown) => Promise.all((handlers.get(name) ?? []).map(fn => fn(event, ctx)));

  const media = createFakeMedia();
  const transport = createFakeTransport();
  voiceExtension(api as unknown as ExtensionAPI, { media, transport, fake: true, apiKey: Redacted.make('k'), settingsPath });

  // Markdown transformer is registered and cleans live streaming replies.
  assert.equal(transformers.length, 1);
  assert.equal(transformers[0]!('<voice_result><summary>Checking</summary><answer>Found 2 issues</answ', { isStreaming: true }), 'Found 2 issues');

  await commands.get('voice')?.handler('start', ctx);
  transport.emit({ type: 'handoff', callId: 'c-rt', request: 'Check the UI', summary: 'Check UI' });
  const delegation = { role: 'custom', ...messages[0]! };
  await invoke('message_start', { message: delegation });

  // Start streaming assistant reply -> strip reflects replying state.
  const assistantMessage = {
    role: 'assistant',
    content: [{
      type: 'text',
      text: 'Detailed notes for transcript.\n\n<voice_result><summary>UI fixed</summary><answer>Everything is clean now.</answer></voice_result>',
    }],
  };

  await invoke('message_start', { message: assistantMessage });
  const factory = ui.widget as (tui: { requestRender(): void }, theme: typeof ansiTheme) => { render: (w: number) => string[]; dispose(): void };
  const widget = factory({ requestRender() {} }, ansiTheme);
  assert.match(stripTerminalSequences(widget.render(72)[0] ?? ''), /replying/);

  // Simulate Pi 1.10.0 mutating event.message IN PLACE on message_end!
  const [replacement] = await invoke('message_end', { type: 'message_end', message: assistantMessage });
  assert.ok(replacement && typeof replacement === 'object' && 'message' in replacement);
  Object.assign(assistantMessage, (replacement as { message: typeof assistantMessage }).message);
  assert.equal(assistantMessage.content[0]?.text, 'Detailed notes for transcript.\n\nEverything is clean now.');

  // Now agent_end sees the mutated message, yet still sends ONLY <answer> to voice and preserves <summary>!
  await invoke('agent_end', { messages: [delegation, assistantMessage] });
  await invoke('agent_settled', {});

  assert.deepEqual(entries, [{
    customType: 'pi-voice.backend',
    data: { answer: 'Everything is clean now.', summary: 'UI fixed', returnedToVoice: true },
  }]);

  const sentJson = transport.sent.map(item => JSON.stringify(item));
  assert.ok(sentJson.some(item => item.includes('[BACKEND] Everything is clean now.')));
  assert.equal(sentJson.some(item => item.includes('Detailed notes for transcript')), false);

  widget.dispose();
  await commands.get('voice')?.handler('stop', ctx);
});

test('stripModelFor sanitizes multiline error failures', () => {
  const model = stripModelFor({ ...initialState(), failure: 'line1\nline2\r\n\x1b[31mred\x1b[0m' }, {
    now: 1000,
    muteHint: 'alt+m',
    animations: true,
  });

  assert.equal(model?.activity, 'error: line1 line2 red');
});
