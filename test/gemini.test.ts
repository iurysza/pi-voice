import assert from 'node:assert/strict';
import test from 'node:test';
import { Redacted } from 'effect';
import {
  DUPLEX_KEEPALIVE_BYTES,
  DUPLEX_KEEPALIVE_IDLE_MS,
  DUPLEX_KEEPALIVE_INTERVAL_MS,
  DUPLEX_SILENCE_HANG_CHUNKS,
  DuplexAudioPacer,
  GeminiLiveDecoder,
  createGeminiLiveSession,
  geminiCloseMessage,
  geminiInteractionsCreate,
  geminiInteractionsToolResult,
} from '../src/gemini-live.ts';
import {
  GEMINI_INTERACTIONS_WS_URL,
  GEMINI_MODELS,
  PROVIDER_PROFILES,
  defaultProvider,
  modelFor,
  providerWsUrl,
  voiceFor,
} from '../src/providers.ts';
import { duplexStyleBlock, voiceInstructions } from '../src/prompt.ts';
import { DEFAULT_SETTINGS, resolveSession } from '../src/settings.ts';
import {
  DELEGATE_TOOL_NAME,
  capabilitiesFor,
  type HeaderSocket,
  type PacerClock,
  type VoiceSessionEvent,
} from '../src/voice-session.ts';

function pcm(samples: number[]): Uint8Array {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => bytes.writeInt16LE(value, index * 2));

  return bytes;
}

function fakeClock() {
  let now = 1_000;
  let callback: (() => void) | undefined;
  let intervalMs = 0;

  const clock: PacerClock = {
    now: () => now,
    setInterval: (cb, ms) => {
      callback = cb;
      intervalMs = ms;

      return 1;
    },
    clearInterval: () => {
      callback = undefined;
    },
  };

  return {
    clock,
    advance(ms: number) {
      const target = now + ms;

      if (!callback || intervalMs <= 0) {
        now = target;

        return;
      }

      while (now + intervalMs <= target) {
        now += intervalMs;
        callback();
      }

      now = target;
    },
    setNow(value: number) { now = value; },
    stepTick() {
      now += intervalMs;
      callback?.();
    },
  };
}

function fakeSocket() {
  const sent: string[] = [];
  const listeners = new Map<string, (value?: unknown, extra?: unknown) => void>();
  let closed = false;

  const socket: HeaderSocket = {
    send(data) { sent.push(data); },
    close() { closed = true; },
    on(event, listener) { listeners.set(event, listener); },
  };

  return {
    socket,
    sent,
    fire: (event: string, value?: unknown, extra?: unknown) => listeners.get(event)?.(value, extra),
    isClosed: () => closed,
  };
}

test('provider defaults: auto prefers Gemini when its key is set and both Gemini models use Live Interactions', () => {
  assert.equal(defaultProvider({}), 'openai');
  assert.equal(defaultProvider({ OPENAI_API_KEY: 'x' }), 'openai');
  assert.equal(defaultProvider({ GEMINI_API_KEY: 'x' }), 'gemini');
  assert.equal(defaultProvider({ GOOGLE_API_KEY: 'x' }), 'gemini');
  assert.equal(PROVIDER_PROFILES.openai.defaultModel, 'gpt-realtime-2.1');
  assert.equal(PROVIDER_PROFILES.gemini.defaultModel, 'gemini-live-duplex-1');
  assert.deepEqual(GEMINI_MODELS.map(preset => preset.id), ['gemini-live-duplex-1', 'gemini-live-1']);
  assert.equal(providerWsUrl('gemini', 'gemini-live-duplex-1'), GEMINI_INTERACTIONS_WS_URL);
  assert.equal(providerWsUrl('gemini', 'gemini-live-1'), GEMINI_INTERACTIONS_WS_URL);
});

test('capabilitiesFor declares real capabilities per provider and model', () => {
  assert.deepEqual(capabilitiesFor('gemini', 'gemini-live-duplex-1'), {
    fullDuplex: true,
    midSessionText: false,
    serverInterrupts: false,
    customVad: false,
    reconnectable: true,
    usageTracking: true,
    captureSampleRate: 16_000,
    maxPlayoutMs: 250,
  });

  assert.deepEqual(capabilitiesFor('gemini', 'gemini-live-1'), {
    fullDuplex: false,
    midSessionText: true,
    serverInterrupts: true,
    customVad: true,
    reconnectable: true,
    usageTracking: true,
    captureSampleRate: 16_000,
    maxPlayoutMs: 500,
  });

  assert.deepEqual(capabilitiesFor('openai', 'gpt-realtime-2.1'), {
    fullDuplex: false,
    midSessionText: true,
    serverInterrupts: true,
    customVad: true,
    reconnectable: false,
    usageTracking: false,
    captureSampleRate: 24_000,
    maxPlayoutMs: 500,
  });
});

test('voices map across providers and legacy gemini-4-live migrates cleanly to gemini-live-1', () => {
  assert.deepEqual(voiceFor('gemini', 'Puck'), { voice: 'Puck', mapped: 'same' });
  assert.deepEqual(voiceFor('gemini', 'Fola'), { voice: 'Fola', mapped: 'same' });
  assert.equal(voiceFor('gemini', 'cedar').voice, 'Charon');
  assert.equal(voiceFor('openai', 'Aoede').voice, 'marin');
  assert.equal(voiceFor('gemini', '').voice, 'Aoede');

  assert.deepEqual(modelFor('gemini', 'gemini-4-live'), { model: 'gemini-live-1', foreign: false, migratedFrom: 'gemini-4-live' });
  const migrated = resolveSession({ ...DEFAULT_SETTINGS, provider: 'gemini', model: 'gemini-4-live', voice: 'Aoede' }, undefined, {});
  assert.equal(migrated.model, 'gemini-live-1');
  assert.equal(migrated.wsUrl, GEMINI_INTERACTIONS_WS_URL);
  assert.ok(migrated.notes.some(note => /retired/i.test(note)));
});

test('geminiInteractionsCreate configures Duplex 1 and Live 1 with thinking_level, google_search, and silent carryover', () => {
  const duplex = geminiInteractionsCreate({
    model: 'models/gemini-live-duplex-1',
    voice: 'Aoede',
    instructions: 'be brief',
    thinkingLevel: 'medium',
    googleSearch: true,
    carryover: [
      { role: 'user', text: 'Working on parser.ts' },
      { role: 'assistant', text: 'Noted parser.ts' },
    ],
  }) as {
    event_type: string;
    model: string;
    store: boolean;
    system_instruction: string;
    input?: { type: string; text: string }[];
    input_mode?: string;
    tools: { type: string; name?: string }[];
    generation_config: { thinking_level: string; speech_config: { voice: string }[]; audio_config: Record<string, unknown> };
  };

  assert.equal(duplex.event_type, 'interaction.create');
  assert.equal(duplex.model, 'gemini-live-duplex-1');
  assert.equal(duplex.store, false);
  assert.equal(duplex.system_instruction, 'be brief');
  assert.equal(duplex.input_mode, 'silent');
  assert.equal(duplex.input?.[0]?.type, 'text');
  assert.match(duplex.input?.[0]?.text ?? '', /Working on parser\.ts/);
  assert.equal(duplex.tools[0]?.type, 'function');
  assert.equal(duplex.tools[0]?.name, DELEGATE_TOOL_NAME);
  assert.equal(duplex.tools[1]?.type, 'google_search');
  assert.equal(duplex.generation_config.thinking_level, 'medium');
  assert.deepEqual(duplex.generation_config.speech_config, [{ voice: 'Aoede' }]);
  assert.deepEqual(duplex.generation_config.audio_config, { input_stream: 'audio/pcm;rate=16000' });

  const live1 = geminiInteractionsCreate({ model: 'gemini-live-1', voice: 'Puck', instructions: 'be brief', thinkingLevel: 'low' }) as {
    tools: { type: string }[];
    input?: unknown;
    generation_config: { thinking_level: string; audio_config: Record<string, unknown> };
  };

  assert.equal(live1.input, undefined);
  assert.equal(live1.tools.length, 1);
  assert.equal(live1.generation_config.thinking_level, 'low');
  assert.equal(live1.generation_config.audio_config.vad_mode, 'auto');

  assert.deepEqual(geminiInteractionsToolResult('c1', DELEGATE_TOOL_NAME, { status: 'ok', result: 'done' }), {
    event_type: 'function_result',
    call_id: 'c1',
    name: DELEGATE_TOOL_NAME,
    is_error: false,
    result: { status: 'ok', result: 'done' },
  });
});

test('Duplex style presets append Backchannel and Interruption blocks only when full-duplex is enabled', () => {
  const full = voiceInstructions('', '', { enabled: true, style: 'sparring' });
  assert.match(full, /Backchannel:/);
  assert.match(full, /Interruption:/);
  assert.ok(full.includes(duplexStyleBlock('sparring')));

  const turnBased = voiceInstructions('', '', { enabled: false, style: 'sparring' });
  assert.equal(turnBased.includes('Backchannel:'), false);
});

test('DuplexAudioPacer injects ZERO silence during continuous 40 ms speech and emits keepalive only when muted or idle >= 120 ms', () => {
  const timer = fakeClock();
  const emitted: Array<{ bytes: number; isKeepalive: boolean }> = [];

  const pacer = new DuplexAudioPacer({
    onFrame: (frame, isKeepalive) => emitted.push({ bytes: frame.byteLength, isKeepalive }),
    intervalMs: DUPLEX_KEEPALIVE_INTERVAL_MS,
    idleThresholdMs: DUPLEX_KEEPALIVE_IDLE_MS,
    clock: timer.clock,
  });

  pacer.start();
  const speechFrame = Buffer.alloc(DUPLEX_KEEPALIVE_BYTES, 42);

  // Stream 10 consecutive 40 ms speech frames (400 ms total). Zero keepalives may fire.
  for (let i = 0; i < 10; i += 1) {
    pacer.sendLive(speechFrame);
    timer.stepTick();
  }

  assert.equal(emitted.length, 10);
  assert.equal(emitted.filter(item => item.isKeepalive).length, 0);

  // Stop speaking: ticks at +40 ms and +80 ms are still < 120 ms (no keepalive).
  timer.stepTick(); // +80 ms since last live frame (was +40 already) -> 80 ms < 120 ms
  assert.equal(emitted.filter(item => item.isKeepalive).length, 0);

  // At +120 ms idle, keepalive fires with 40 ms (1280 B) of zero-PCM!
  timer.stepTick();
  assert.equal(emitted.filter(item => item.isKeepalive).length, 1);
  assert.equal(emitted.at(-1)?.bytes, DUPLEX_KEEPALIVE_BYTES);

  // Resume live speech -> keepalive stops again.
  pacer.sendLive(speechFrame);
  timer.stepTick();
  assert.equal(emitted.filter(item => item.isKeepalive).length, 1);

  // Mute -> keepalive fires immediately on the next 40 ms tick even if live speech just arrived!
  pacer.setMuted(true);
  timer.stepTick();
  assert.equal(emitted.filter(item => item.isKeepalive).length, 2);
  pacer.stop();
});

test('GeminiLiveDecoder maps overlapping transcripts, tool calls, status/usage updates, reconnection, and Duplex silence gating', () => {
  const decoder = new GeminiLiveDecoder({ gateSilence: true });
  const decode = (message: Readonly<Record<string, unknown>>) => decoder.decode(JSON.stringify(message));

  assert.deepEqual(decode({ event_type: 'interaction.created', interaction_id: 'i1' }), [{ type: 'ready', sessionId: 'i1' }]);
  assert.deepEqual(decode({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' }), []);

  // Pure silence chunks before speech are dropped.
  const silentB64 = Buffer.from(pcm([0, 1, -1, 0])).toString('base64');
  const loudB64 = Buffer.from(pcm([0, 1200, -1200, 500])).toString('base64');
  assert.deepEqual(decode({ event_type: 'output.audio.append', data: silentB64 }), []);

  // Audible audio emits audio, hangs DUPLEX_SILENCE_HANG_CHUNKS, then emits audioDone.
  const firstAudio = decode({ event_type: 'output.audio.append', data: loudB64 });
  assert.equal(firstAudio.length, 1);
  assert.equal(firstAudio[0]?.type, 'audio');

  for (let i = 0; i < DUPLEX_SILENCE_HANG_CHUNKS - 1; i += 1) {
    assert.equal(decode({ event_type: 'output.audio.append', data: silentB64 })[0]?.type, 'audio');
  }

  const endAudio = decode({ event_type: 'output.audio.append', data: silentB64 });
  assert.deepEqual(endAudio.map(e => e.type), ['audio', 'audioDone']);
  assert.deepEqual(decode({ event_type: 'output.audio.append', data: silentB64 }), []);

  // Overlapping user + model transcripts keyed by transcript_id; interim deltas skipped.
  decode({ event_type: 'output.transcript.start', transcript_id: 'tr_0', source: 'user' });
  decode({ event_type: 'output.transcript.start', transcript_id: 'tr_1', source: 'model' });
  assert.deepEqual(decode({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', text: 'partial', transcription_type: 'interim' }), []);
  assert.deepEqual(decode({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', text: 'check ', transcription_type: 'final' }), [
    { type: 'transcript', id: 'tr_0', source: 'user', delta: 'check ', text: 'check ', final: false },
  ]);
  assert.deepEqual(decode({ event_type: 'output.transcript.delta', transcript_id: 'tr_1', text: 'Sure!', transcription_type: 'final' }), [
    { type: 'transcript', id: 'tr_1', source: 'assistant', delta: 'Sure!', text: 'Sure!', final: false },
  ]);
  assert.deepEqual(decode({ event_type: 'output.transcript.delta', transcript_id: 'tr_0', text: 'tests', transcription_type: 'final' }), [
    { type: 'transcript', id: 'tr_0', source: 'user', delta: 'tests', text: 'check tests', final: false },
  ]);
  assert.deepEqual(decode({ event_type: 'output.transcript.stop', transcript_id: 'tr_0' }), [
    { type: 'transcript', id: 'tr_0', source: 'user', delta: '', text: 'check tests', final: true },
  ]);
  assert.deepEqual(decode({ event_type: 'output.transcript.stop', transcript_id: 'tr_1' }), [
    { type: 'transcript', id: 'tr_1', source: 'assistant', delta: '', text: 'Sure!', final: true },
  ]);

  // Any tool call decodes cleanly (ready for Slice 2's 4-tool surface).
  assert.deepEqual(decode({ event_type: 'function_call', call_id: 'fc_1', name: 'pi_run', arguments: { summary: 'tests', request: 'Run tests' } }), [
    { type: 'toolCall', callId: 'fc_1', name: 'pi_run', args: { summary: 'tests', request: 'Run tests' } },
  ]);

  // Usage & status parsing from both interaction.status_update and usage_update.
  assert.deepEqual(decode({
    event_type: 'interaction.status_update',
    status: 'in_progress',
    usage: { total_audio_seconds: 45, total_audio_video_seconds: 12, total_thought_tokens: 180 },
  }), [{
    type: 'status',
    state: 'in_progress',
    audioSeconds: 45,
    videoSeconds: 12,
    thinkingTokens: 180,
  }]);
  assert.deepEqual(decode({ event_type: 'usage_update', total_thought_tokens: 79 }), [{ type: 'status', thinkingTokens: 79 }]);

  assert.deepEqual(decode({ event_type: 'interaction.requires_reconnection' }), [{ type: 'requiresReconnection' }]);
  const err = decode({ event_type: 'error', error: { code: 'PERMISSION_DENIED', message: 'API key invalid' } })[0];
  assert.ok(err && err.type === 'error' && err.fatal);
  assert.match(err.type === 'error' ? err.message : '', /GEMINI_API_KEY/);
});

test('Gemini Live session auto-reconnects via interaction.connect on interaction.requires_reconnection without closing session', async () => {
  const sockets: Array<ReturnType<typeof fakeSocket>> = [];
  const timer = fakeClock();

  const session = createGeminiLiveSession({
    apiKey: Redacted.make('test-key'),
    model: 'gemini-live-duplex-1',
    voice: 'Aoede',
    instructions: 'hi',
    wsUrl: GEMINI_INTERACTIONS_WS_URL,
    clock: timer.clock,
    createSocket: () => {
      const next = fakeSocket();
      sockets.push(next);

      return next.socket;
    },
  });

  const events: VoiceSessionEvent[] = [];
  session.onEvent(event => events.push(event));

  await session.start({ instructions: 'hi', voice: 'Aoede', model: 'gemini-live-duplex-1' });
  sockets[0]!.fire('open');
  assert.equal(JSON.parse(sockets[0]!.sent[0] ?? '{}').event_type, 'interaction.create');

  sockets[0]!.fire('message', JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_reconnect_1' }));
  assert.deepEqual(events, [{ type: 'ready', sessionId: 'int_reconnect_1' }]);

  // Server requests reconnection!
  sockets[0]!.fire('message', JSON.stringify({ event_type: 'interaction.requires_reconnection' }));
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0]!.isClosed(), true);
  assert.equal(JSON.parse(sockets[0]!.sent.at(-1) ?? '{}').event_type, 'interaction.disconnect');
  assert.equal(events.at(-1)?.type, 'reconnecting');

  // Old socket firing close after detach must NOT emit closed.
  sockets[0]!.fire('close', 1000, Buffer.from(''));
  assert.equal(events.some(e => e.type === 'closed'), false);

  // Audio sent during reconnect buffers until interaction.connected.
  session.sendAudio(Buffer.alloc(DUPLEX_KEEPALIVE_BYTES, 9));
  sockets[1]!.fire('open');
  assert.deepEqual(JSON.parse(sockets[1]!.sent[0] ?? '{}'), {
    event_type: 'interaction.connect',
    id: 'int_reconnect_1',
  });

  sockets[1]!.fire('message', JSON.stringify({ event_type: 'interaction.connected' }));
  assert.equal(events.at(-1)?.type, 'ready');
  assert.equal(sockets[1]!.sent.length, 2);
  assert.equal(JSON.parse(sockets[1]!.sent[1] ?? '{}').event_type, 'input.audio.append');

  await session.complete();
  assert.equal(JSON.parse(sockets[1]!.sent.at(-1) ?? '{}').event_type, 'interaction.complete');
  assert.equal(sockets[1]!.isClosed(), true);
});

test('Gemini close frames become actionable messages without leaking secrets', () => {
  assert.match(geminiCloseMessage(1008, 'API key not valid') ?? '', /rejected GEMINI_API_KEY/);
  assert.match(geminiCloseMessage(1007, 'Unknown name') ?? '', /refused the voice session setup/);
  assert.equal(geminiCloseMessage(1000, ''), undefined);
});

test('Gemini Live session surfaces a fatal error when setup is refused before ready', async () => {
  const fake = fakeSocket();

  const session = createGeminiLiveSession({
    apiKey: Redacted.make('bad-secret-value'),
    model: 'gemini-live-1',
    voice: 'Aoede',
    instructions: 'hi',
    wsUrl: GEMINI_INTERACTIONS_WS_URL,
    createSocket: () => fake.socket,
  });

  const events: VoiceSessionEvent[] = [];
  session.onEvent(event => events.push(event));
  fake.fire('close', 1008, Buffer.from('API key not valid'));
  const error = events.find(event => event.type === 'error');
  assert.ok(error && error.type === 'error' && error.fatal);
  assert.match(error.type === 'error' ? error.message : '', /GEMINI_API_KEY/);
  assert.equal(JSON.stringify(events).includes('bad-secret-value'), false);
  await session.disconnect();
});
