import assert from 'node:assert/strict';
import test from 'node:test';
import { Redacted } from 'effect';
import {
  DUPLEX_SILENCE_HANG_CHUNKS,
  Downsampler,
  GEMINI_INTERACTIONS_SILENCE_BYTES,
  GeminiDecoder,
  GeminiInteractionsDecoder,
  geminiCloseMessage,
  geminiInteractionsCreate,
  geminiInteractionsToolResponse,
  geminiModelName,
  geminiSetup,
  geminiToolResponse,
} from '../src/gemini.ts';
import { createGeminiTransport } from '../src/gemini-transport.ts';
import { DELEGATE_TOOL_NAME, type Inbound } from '../src/protocol.ts';
import {
  GEMINI_BIDI_WS_URL,
  GEMINI_INTERACTIONS_WS_URL,
  GEMINI_MODELS,
  PROVIDER_PROFILES,
  defaultProvider,
  geminiProtocol,
  modelFor,
  providerWsUrl,
  voiceFor,
} from '../src/providers.ts';
import { resolveSession, DEFAULT_SETTINGS } from '../src/settings.ts';
import type { HeaderSocket } from '../src/transport.ts';

type Setup = {
  setup: {
    model: string;
    generationConfig: { responseModalities: string[]; speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } };
    tools: { functionDeclarations: { name: string; behavior?: string }[] }[];
    inputAudioTranscription?: object;
    outputAudioTranscription?: object;
    realtimeInputConfig?: object;
  };
};

function pcm(samples: number[]): Uint8Array {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => bytes.writeInt16LE(value, index * 2));

  return bytes;
}

test('provider defaults: auto prefers Gemini only when its key is set', () => {
  assert.equal(defaultProvider({}), 'openai');
  assert.equal(defaultProvider({ OPENAI_API_KEY: 'x' }), 'openai');
  assert.equal(defaultProvider({ GEMINI_API_KEY: 'x' }), 'gemini');
  assert.equal(defaultProvider({ GOOGLE_API_KEY: 'x' }), 'gemini');
  assert.equal(PROVIDER_PROFILES.openai.defaultModel, 'gpt-realtime-2.1');
  assert.equal(PROVIDER_PROFILES.gemini.defaultModel, 'gemini-live-duplex-1');
  assert.deepEqual(GEMINI_MODELS.map(preset => preset.id), ['gemini-live-duplex-1', 'gemini-live-1', 'gemini-4-live']);
});

test('voices map across providers and unknown voices fall back to the default', () => {
  assert.deepEqual(voiceFor('gemini', 'Puck'), { voice: 'Puck', mapped: 'same' });
  assert.deepEqual(voiceFor('gemini', 'Fola'), { voice: 'Fola', mapped: 'same' });
  assert.equal(voiceFor('gemini', 'cedar').voice, 'Charon');
  assert.equal(voiceFor('gemini', 'cedar').mapped, 'foreign');
  assert.equal(voiceFor('openai', 'Aoede').voice, 'marin');
  assert.equal(voiceFor('openai', 'nope').voice, 'marin');
  assert.equal(voiceFor('gemini', '').voice, 'Aoede');
});

test('models: OpenAI accepts mini and custom ids, Gemini routes Duplex 1 to Interactions and Live 1 / 4 Live to Bidi', () => {
  assert.equal(modelFor('openai', 'gpt-realtime-2.1-mini').model, 'gpt-realtime-2.1-mini');
  assert.equal(modelFor('openai', 'my-custom-realtime').model, 'my-custom-realtime');
  assert.deepEqual(modelFor('openai', 'gemini-live-duplex-1'), { model: 'gpt-realtime-2.1', foreign: true });
  assert.deepEqual(modelFor('gemini', 'gpt-realtime-2.1'), { model: 'gemini-live-duplex-1', foreign: true });
  assert.equal(modelFor('gemini', undefined).model, 'gemini-live-duplex-1');
  assert.equal(modelFor('gemini', 'gemini-live-1').model, 'gemini-live-1');
  assert.equal(modelFor('gemini', 'gemini-4-live').model, 'gemini-4-live');
  assert.equal(geminiProtocol('gemini-live-duplex-1'), 'interactions');
  assert.equal(geminiProtocol('gemini-live-1'), 'bidi');
  assert.equal(geminiProtocol('gemini-4-live'), 'bidi');
  assert.equal(geminiProtocol('gemini-live-1', GEMINI_INTERACTIONS_WS_URL), 'interactions');
  assert.equal(providerWsUrl('gemini', 'gemini-live-duplex-1'), GEMINI_INTERACTIONS_WS_URL);
  assert.equal(providerWsUrl('gemini', 'gemini-live-1'), GEMINI_BIDI_WS_URL);
  assert.equal(providerWsUrl('gemini', 'gemini-4-live'), GEMINI_BIDI_WS_URL);
});

test('resolveSession honours the override, routes Gemini endpoints by model, and reports fallbacks', () => {
  const settings = { ...DEFAULT_SETTINGS, provider: 'openai' as const, voice: 'cedar', model: 'gpt-realtime-2.1-mini' };
  const openai = resolveSession(settings, undefined, {});
  assert.deepEqual([openai.provider, openai.model, openai.voice], ['openai', 'gpt-realtime-2.1-mini', 'cedar']);
  assert.equal(openai.wsUrl, 'wss://api.openai.com/v1/realtime');
  const gemini = resolveSession(settings, 'gemini', {});
  assert.deepEqual([gemini.provider, gemini.model, gemini.voice], ['gemini', 'gemini-live-duplex-1', 'Charon']);
  assert.equal(gemini.wsUrl, GEMINI_INTERACTIONS_WS_URL);
  assert.doesNotMatch(gemini.wsUrl, /key=/);
  assert.ok(gemini.notes.length > 0);
  const live1 = resolveSession({ ...DEFAULT_SETTINGS, provider: 'gemini', model: 'gemini-live-1', voice: 'Aoede' }, undefined, {});
  assert.deepEqual([live1.provider, live1.model, live1.wsUrl], ['gemini', 'gemini-live-1', GEMINI_BIDI_WS_URL]);
  const live4 = resolveSession({ ...DEFAULT_SETTINGS, provider: 'gemini', model: 'gemini-4-live', voice: 'Aoede' }, undefined, {});
  assert.deepEqual([live4.provider, live4.model, live4.wsUrl], ['gemini', 'gemini-4-live', GEMINI_BIDI_WS_URL]);
});

test('Gemini setup declares a non-blocking delegate tool, voice and transcription', () => {
  const setup = geminiSetup({ model: 'gemini-4-live', voice: 'Kore', instructions: 'be brief' }) as Setup;
  assert.equal(setup.setup.model, 'models/gemini-4-live');
  assert.equal(geminiModelName('models/x'), 'models/x');
  assert.deepEqual(setup.setup.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(setup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
  const tool = setup.setup.tools[0]?.functionDeclarations[0];
  assert.equal(tool?.name, DELEGATE_TOOL_NAME);
  assert.equal(tool?.behavior, 'NON_BLOCKING');
  assert.ok(setup.setup.inputAudioTranscription);
  assert.ok(setup.setup.outputAudioTranscription);
  assert.equal(JSON.stringify(setup).includes('explicitVadSignal'), false);
  assert.deepEqual(geminiToolResponse({ callId: 'c1', output: 'done' }), {
    toolResponse: { functionResponses: [{ id: 'c1', name: DELEGATE_TOOL_NAME, response: { status: 'ok', retryable: false, result: '[BACKEND] done' } }] },
  });
});

test('Downsampler turns 24 kHz into 16 kHz and keeps phase across frames', () => {
  const down = new Downsampler(24_000, 16_000);
  const total = [480, 480, 480].reduce((sum, frame) => sum + down.push(pcm(Array.from({ length: frame }, () => 1000))).byteLength / 2, 0);
  assert.ok(Math.abs(total - 960) <= 1, `got ${total} samples`);
  const ramp = new Downsampler(24_000, 16_000).push(pcm([0, 300, 600, 900, 1200, 1500]));
  const bytes = Buffer.from(ramp);
  assert.deepEqual(Array.from({ length: bytes.byteLength / 2 }, (_, index) => bytes.readInt16LE(index * 2)), [0, 450, 900, 1350]);
});

test('GeminiDecoder maps server content, barge-in, transcripts and tool calls', () => {
  const decoder = new GeminiDecoder();
  const decode = (message: Readonly<Record<string, unknown>>): Inbound[] => decoder.decode(JSON.stringify(message));

  assert.deepEqual(decode({ setupComplete: {} }), [{ type: 'session_ready', sessionId: '' }]);
  assert.deepEqual(decode({ serverContent: { inputTranscription: { text: 'fix ' } } }), [{ type: 'input_transcript_delta', delta: 'fix ' }]);
  assert.deepEqual(decode({ serverContent: { inputTranscription: { text: 'tests' } } }).at(-1), { type: 'input_transcript_delta', delta: 'tests' });
  const reply = decode({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } });
  assert.deepEqual(reply, [{ type: 'input_transcript_done', text: 'fix tests' }, { type: 'audio_out', audio: 'AAAA', sampleRate: 24000 }]);
  decode({ serverContent: { outputTranscription: { text: 'On it.' } } });
  assert.deepEqual(decode({ serverContent: { turnComplete: true } }), [{ type: 'output_transcript_done', text: 'On it.' }, { type: 'audio_done' }]);
  assert.deepEqual(decode({ serverContent: { interrupted: true } }), [{ type: 'interrupted' }]);
  assert.deepEqual(decode({ toolCall: { functionCalls: [{ id: 't1', name: DELEGATE_TOOL_NAME, args: { summary: 'tests', request: 'Run the tests' } }] } }), [
    { type: 'handoff', callId: 't1', request: 'Run the tests', summary: 'tests' },
  ]);
  assert.deepEqual(decode({ toolCall: { functionCalls: [{ id: 't2', name: 'other', args: {} }] } }), []);
  assert.deepEqual(decoder.decode('not json'), []);
});

test('Gemini close frames become actionable messages without leaking secrets', () => {
  assert.match(geminiCloseMessage(1008, 'API key not valid') ?? '', /rejected GEMINI_API_KEY/);
  assert.match(geminiCloseMessage(1007, 'Unknown name') ?? '', /refused the voice session setup/);
  assert.equal(geminiCloseMessage(1000, ''), undefined);
});

function fakeSocket() {
  const sent: string[] = [];
  const listeners = new Map<string, (value?: unknown, extra?: unknown) => void>();
  let closed = false;

  const socket: HeaderSocket = {
    send(data) { sent.push(data); },
    close() { closed = true; },
    on(event, listener) { listeners.set(event, listener); },
  };

  return { socket, sent, fire: (event: string, value?: unknown, extra?: unknown) => listeners.get(event)?.(value, extra), isClosed: () => closed };
}

test('Gemini transport: header auth, setup first, buffered audio flushes after setupComplete', async () => {
  const fake = fakeSocket();
  let url = '';
  let headers: Readonly<Record<string, string>> = {};

  const transport = createGeminiTransport({
    apiKey: Redacted.make('test-key'),
    model: 'gemini-live-1',
    voice: 'Aoede',
    instructions: 'hi',
    wsUrl: GEMINI_BIDI_WS_URL,
    createSocket: (target, options) => { url = target; headers = options.headers;

 return fake.socket; },
  });

  const events: Inbound[] = [];
  transport.onEvent(event => events.push(event));

  assert.equal(url.includes('test-key'), false);
  assert.equal(headers['x-goog-api-key'], 'test-key');
  await transport.start({ instructions: 'hi', voice: 'Aoede', model: 'gemini-live-1' });
  transport.appendAudio(pcm(Array.from({ length: 480 }, () => 10)));
  assert.equal(fake.sent.length, 0);
  fake.fire('open');
  assert.equal(fake.sent.length, 1);
  assert.equal(JSON.parse(fake.sent[0] ?? '{}').setup?.model, 'models/gemini-live-1');
  fake.fire('message', JSON.stringify({ setupComplete: {} }));
  assert.equal(fake.sent.length, 2);
  const audio = JSON.parse(fake.sent[1] ?? '{}') as { realtimeInput: { audio: { mimeType: string; data: string } } };
  assert.equal(audio.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.equal(Buffer.from(audio.realtimeInput.audio.data, 'base64').byteLength, 320 * 2);
  transport.completeHandoff({ callId: 't1', output: 'done' });
  assert.ok(JSON.parse(fake.sent[2] ?? '{}').toolResponse);
  assert.equal(events[0]?.type, 'session_ready');
  await transport.close();
  assert.equal(fake.isClosed(), true);
});

test('Gemini transport: a refused setup surfaces a fatal error before ready', async () => {
  const fake = fakeSocket();

  const transport = createGeminiTransport({
    apiKey: Redacted.make('bad'),
    model: 'gemini-live-1',
    voice: 'Aoede',
    instructions: 'hi',
    wsUrl: GEMINI_BIDI_WS_URL,
    createSocket: () => fake.socket,
  });

  const events: Inbound[] = [];
  transport.onEvent(event => events.push(event));
  fake.fire('close', 1008, Buffer.from('API key not valid'));
  const error = events.find(event => event.type === 'error');
  assert.ok(error && error.type === 'error' && error.fatal);
  assert.match(error.type === 'error' ? error.message : '', /GEMINI_API_KEY/);
  assert.equal(JSON.stringify(events).includes('bad'), false);
  await transport.close();
});

test('Gemini Live Interactions setup: Duplex 1 omits VAD knobs and uses low thinking, Live 1 includes VAD knobs and minimal thinking', () => {
  const duplex = geminiInteractionsCreate({ model: 'models/gemini-live-duplex-1', voice: 'Aoede', instructions: 'be brief' }) as {
    event_type: string;
    model: string;
    store: boolean;
    system_instruction: string;
    tools: { type: string; name: string }[];
    generation_config: { thinking_level: string; speech_config: { voice: string }[]; audio_config: Record<string, unknown> };
  };

  assert.equal(duplex.event_type, 'interaction.create');
  assert.equal(duplex.model, 'gemini-live-duplex-1');
  assert.equal(duplex.store, false);
  assert.equal(duplex.system_instruction, 'be brief');
  assert.equal(duplex.tools[0]?.type, 'function');
  assert.equal(duplex.tools[0]?.name, DELEGATE_TOOL_NAME);
  assert.equal(duplex.generation_config.thinking_level, 'low');
  assert.deepEqual(duplex.generation_config.speech_config, [{ voice: 'Aoede' }]);
  assert.deepEqual(duplex.generation_config.audio_config, { input_stream: 'audio/pcm;rate=16000' });

  const live1 = geminiInteractionsCreate({ model: 'gemini-live-1', voice: 'Puck', instructions: 'be brief' }) as {
    generation_config: { thinking_level: string; audio_config: Record<string, unknown> };
  };

  assert.equal(live1.generation_config.thinking_level, 'minimal');
  assert.equal(live1.generation_config.audio_config.vad_mode, 'auto');
  assert.deepEqual(geminiInteractionsToolResponse({ callId: 'c1', output: 'done' }), {
    event_type: 'function_result',
    call_id: 'c1',
    name: DELEGATE_TOOL_NAME,
    is_error: false,
    result: { status: 'ok', retryable: false, result: '[BACKEND] done' },
  });
});

test('GeminiInteractionsDecoder maps overlapping transcripts, tool calls, errors, and Duplex 1 silence gating', () => {
  const decoder = new GeminiInteractionsDecoder({ gateSilence: true });
  const decode = (message: Readonly<Record<string, unknown>>): Inbound[] => decoder.decode(JSON.stringify(message));

  assert.deepEqual(decode({ event_type: 'interaction.created', interaction_id: 'i1' }), [{ type: 'session_ready', sessionId: 'i1' }]);
  assert.deepEqual(decode({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' }), []);

  // Pure silence chunks before speech are dropped so assistantSpeaking stays false.
  const silentB64 = Buffer.from(pcm([0, 1, -1, 0])).toString('base64');
  const loudB64 = Buffer.from(pcm([0, 1200, -1200, 500])).toString('base64');
  assert.deepEqual(decode({ event_type: 'output.audio.append', data: silentB64 }), []);

  // Audible audio emits audio_out, then hangs for DUPLEX_SILENCE_HANG_CHUNKS before emitting audio_done.
  assert.deepEqual(decode({ event_type: 'output.audio.append', data: loudB64 }), [{ type: 'audio_out', audio: loudB64, sampleRate: 24000 }]);

  for (let i = 0; i < DUPLEX_SILENCE_HANG_CHUNKS - 1; i += 1) {
    assert.deepEqual(decode({ event_type: 'output.audio.append', data: silentB64 }), [{ type: 'audio_out', audio: silentB64, sampleRate: 24000 }]);
  }

  assert.deepEqual(decode({ event_type: 'output.audio.append', data: silentB64 }), [
    { type: 'audio_out', audio: silentB64, sampleRate: 24000 },
    { type: 'audio_done' },
  ]);
  assert.deepEqual(decode({ event_type: 'output.audio.append', data: silentB64 }), []);

  // Overlapping user + model transcripts keyed by transcript_id; interim deltas skipped.
  decode({ event_type: 'output.transcript.start', transcript_id: 'tr_0', source: 'user' });
  decode({ event_type: 'output.transcript.start', transcript_id: 'tr_1', source: 'model' });
  assert.deepEqual(decode({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', text: 'partial', transcription_type: 'interim' }), []);
  assert.deepEqual(decode({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', text: 'check ', transcription_type: 'final' }), [{ type: 'input_transcript_delta', delta: 'check ' }]);
  assert.deepEqual(decode({ event_type: 'output.transcript.delta', transcript_id: 'tr_1', text: 'Sure!', transcription_type: 'final' }), [{ type: 'output_transcript_delta', delta: 'Sure!' }]);
  assert.deepEqual(decode({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', text: 'tests', transcription_type: 'final' }), [{ type: 'input_transcript_delta', delta: 'tests' }]);
  assert.deepEqual(decode({ event_type: 'output.transcript.stop', transcript_id: 'tr_0' }), [{ type: 'input_transcript_done', text: 'check tests' }]);
  assert.deepEqual(decode({ event_type: 'output.transcript.stop', transcript_id: 'tr_1' }), [{ type: 'output_transcript_done', text: 'Sure!' }]);

  assert.deepEqual(decode({ event_type: 'function_call', call_id: 'fc_1', name: DELEGATE_TOOL_NAME, arguments: { summary: 'tests', request: 'Run tests' } }), [
    { type: 'handoff', callId: 'fc_1', request: 'Run tests', summary: 'tests' },
  ]);
  assert.deepEqual(decode({ event_type: 'function_call', call_id: 'fc_2', name: 'other', arguments: {} }), []);
  assert.deepEqual(decode({ event_type: 'interaction.status_update', status: 'in_progress' }), []);
  assert.deepEqual(decode({ event_type: 'step.start' }), []);
  assert.equal(decode({ event_type: 'interaction.requires_reconnection' })[0]?.type, 'error');
  const err = decode({ event_type: 'error', error: { code: 'PERMISSION_DENIED', message: 'API key invalid' } })[0];
  assert.ok(err && err.type === 'error' && err.fatal);
  assert.match(err.type === 'error' ? err.message : '', /GEMINI_API_KEY/);
});

test('Gemini Duplex 1 transport: Interactions handshake, keepalive silence, async tool result, and clean completion', async () => {
  const fake = fakeSocket();
  let url = '';
  let headers: Readonly<Record<string, string>> = {};

  const transport = createGeminiTransport({
    apiKey: Redacted.make('test-key'),
    model: 'gemini-live-duplex-1',
    voice: 'Aoede',
    instructions: 'hi',
    wsUrl: GEMINI_INTERACTIONS_WS_URL,
    keepaliveMs: 25,
    createSocket: (target, options) => {
      url = target;
      headers = options.headers;

      return fake.socket;
    },
  });

  const events: Inbound[] = [];
  transport.onEvent(event => events.push(event));
  assert.equal(url, GEMINI_INTERACTIONS_WS_URL);
  assert.equal(headers['x-goog-api-key'], 'test-key');

  await transport.start({ instructions: 'hi', voice: 'Aoede', model: 'gemini-live-duplex-1' });
  transport.appendAudio(pcm(Array.from({ length: 480 }, () => 10)));
  assert.equal(fake.sent.length, 0);

  fake.fire('open');
  assert.equal(fake.sent.length, 1);
  const create = JSON.parse(fake.sent[0] ?? '{}') as { event_type?: string; model?: string; store?: boolean };
  assert.equal(create.event_type, 'interaction.create');
  assert.equal(create.model, 'gemini-live-duplex-1');
  assert.equal(create.store, false);

  fake.fire('message', JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_1' }));
  assert.equal(events[0]?.type, 'session_ready');
  assert.equal(fake.sent.length, 2);
  const flushedAudio = JSON.parse(fake.sent[1] ?? '{}') as { event_type?: string; data?: string };
  assert.equal(flushedAudio.event_type, 'input.audio.append');
  assert.equal(Buffer.from(flushedAudio.data ?? '', 'base64').byteLength, 320 * 2);

  // Duplex 1 ignores appendSpeech (mid-session discrete text input is unsupported) and uses function_result for handoffs.
  transport.appendSpeech('ignored');
  assert.equal(fake.sent.length, 2);
  transport.completeHandoff({ callId: 'fc_1', output: 'done' });
  assert.equal(JSON.parse(fake.sent[2] ?? '{}').event_type, 'function_result');

  // Keepalive sends 3200-byte zero-PCM silence when no mic audio is flowing.
  await new Promise(resolve => setTimeout(resolve, 65));
  const keepaliveFrame = fake.sent.slice(3).map(raw => JSON.parse(raw) as { event_type?: string; data?: string }).find(frame => frame.event_type === 'input.audio.append');
  assert.ok(keepaliveFrame);
  assert.equal(Buffer.from(keepaliveFrame.data ?? '', 'base64').byteLength, GEMINI_INTERACTIONS_SILENCE_BYTES);

  await transport.close();
  assert.equal(JSON.parse(fake.sent.at(-1) ?? '{}').event_type, 'interaction.complete');
  assert.equal(fake.isClosed(), true);
});
