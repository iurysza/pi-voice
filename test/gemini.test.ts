import assert from 'node:assert/strict';
import test from 'node:test';
import { Redacted } from 'effect';
import { Downsampler, GeminiDecoder, geminiCloseMessage, geminiModelName, geminiSetup, geminiToolResponse } from '../src/gemini.ts';
import { createGeminiTransport } from '../src/gemini-transport.ts';
import { DELEGATE_TOOL_NAME, type Inbound } from '../src/protocol.ts';
import { defaultProvider, modelFor, PROVIDER_PROFILES, voiceFor } from '../src/providers.ts';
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
  assert.equal(PROVIDER_PROFILES.gemini.defaultModel, 'gemini-4-live');
});

test('voices map across providers and unknown voices fall back to the default', () => {
  assert.deepEqual(voiceFor('gemini', 'Puck'), { voice: 'Puck', mapped: 'same' });
  assert.equal(voiceFor('gemini', 'cedar').voice, 'Charon');
  assert.equal(voiceFor('gemini', 'cedar').mapped, 'foreign');
  assert.equal(voiceFor('openai', 'Aoede').voice, 'marin');
  assert.equal(voiceFor('openai', 'nope').voice, 'marin');
  assert.equal(voiceFor('gemini', '').voice, 'Aoede');
});

test('models: OpenAI accepts mini and custom ids, foreign families fall back', () => {
  assert.equal(modelFor('openai', 'gpt-realtime-2.1-mini').model, 'gpt-realtime-2.1-mini');
  assert.equal(modelFor('openai', 'my-custom-realtime').model, 'my-custom-realtime');
  assert.deepEqual(modelFor('openai', 'gemini-4-live'), { model: 'gpt-realtime-2.1', foreign: true });
  assert.deepEqual(modelFor('gemini', 'gpt-realtime-2.1'), { model: 'gemini-4-live', foreign: true });
  assert.equal(modelFor('gemini', undefined).model, 'gemini-4-live');
});

test('resolveSession honours the override and reports the fallbacks', () => {
  const settings = { ...DEFAULT_SETTINGS, provider: 'openai' as const, voice: 'cedar', model: 'gpt-realtime-2.1-mini' };
  const openai = resolveSession(settings, undefined, {});
  assert.deepEqual([openai.provider, openai.model, openai.voice], ['openai', 'gpt-realtime-2.1-mini', 'cedar']);
  assert.equal(openai.wsUrl, 'wss://api.openai.com/v1/realtime');
  const gemini = resolveSession(settings, 'gemini', {});
  assert.deepEqual([gemini.provider, gemini.model, gemini.voice], ['gemini', 'gemini-4-live', 'Charon']);
  assert.match(gemini.wsUrl, /^wss:\/\/generativelanguage\.googleapis\.com\//);
  assert.doesNotMatch(gemini.wsUrl, /key=/);
  assert.ok(gemini.notes.length > 0);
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
    model: 'gemini-4-live',
    voice: 'Aoede',
    instructions: 'hi',
    wsUrl: PROVIDER_PROFILES.gemini.wsUrl,
    createSocket: (target, options) => { url = target; headers = options.headers;

 return fake.socket; },
  });

  const events: Inbound[] = [];
  transport.onEvent(event => events.push(event));

  assert.equal(url.includes('test-key'), false);
  assert.equal(headers['x-goog-api-key'], 'test-key');
  await transport.start({ instructions: 'hi', voice: 'Aoede', model: 'gemini-4-live' });
  transport.appendAudio(pcm(Array.from({ length: 480 }, () => 10)));
  assert.equal(fake.sent.length, 0);
  fake.fire('open');
  assert.equal(fake.sent.length, 1);
  assert.ok(JSON.parse(fake.sent[0] ?? '{}').setup);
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
    model: 'gemini-4-live',
    voice: 'Aoede',
    instructions: 'hi',
    wsUrl: PROVIDER_PROFILES.gemini.wsUrl,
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
