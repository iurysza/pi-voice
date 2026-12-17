import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPTURE_FRAME_BYTES,
  classifyCloseMessage,
  decodeBase64,
  decodeServerMessage,
  encodeAudioAppend,
  encodeAudioAppendJson,
  encodeBase64,
  encodeContextText,
  encodeFunctionResult,
  encodeInteractionComplete,
  encodeInteractionConnect,
  encodeInteractionCreate,
  encodeInteractionUpdateTools,
  pcm16Peak,
} from '../src/core/live-interactions.ts';
import { ALL_VOICE_TOOLS, IDLE_VOICE_TOOLS } from '../src/core/task-ledger.ts';

test('encodeInteractionCreate builds valid duplex and live frames with silent carryover', () => {
  const duplex = encodeInteractionCreate({
    model: 'models/gemini-live-duplex-1',
    voice: 'Aoede',
    instructions: 'Be brief.',
    tools: ALL_VOICE_TOOLS,
    thinkingLevel: 'medium',
    googleSearch: true,
    fullDuplex: true,
    carryoverText: 'User: check tests\nAssistant: passing',
  }) as Record<string, unknown>;

  assert.equal(duplex.event_type, 'interaction.create');
  assert.equal(duplex.model, 'gemini-live-duplex-1');
  assert.equal(duplex.store, false);
  assert.equal(duplex.input_mode, 'silent');
  assert.deepEqual(duplex.input, [{ type: 'text', text: 'User: check tests\nAssistant: passing' }]);

  const gen = duplex.generation_config as Record<string, unknown>;
  assert.equal(gen.thinking_level, 'medium');
  assert.deepEqual(gen.speech_config, [{ voice: 'Aoede' }]);
  assert.deepEqual(gen.audio_config, { input_stream: 'audio/pcm;rate=16000' });

  const tools = duplex.tools as Array<Record<string, unknown>>;
  assert.equal(tools.length, 5);
  assert.deepEqual(tools.at(-1), { type: 'google_search' });

  const live = encodeInteractionCreate({
    model: 'gemini-live-1',
    voice: 'Charon',
    instructions: 'Be brief.',
    tools: ALL_VOICE_TOOLS,
    thinkingLevel: 'low',
    googleSearch: false,
    fullDuplex: false,
  }) as Record<string, unknown>;

  const liveAudio = (live.generation_config as Record<string, unknown>).audio_config as Record<string, unknown>;
  assert.equal(liveAudio.vad_mode, 'auto');
  assert.equal(liveAudio.activity_handling, 'start_of_activity_interrupts');
  assert.equal('input_mode' in live, false);
});

test('wire encoders produce exact Live Interactions frames and lossless base64 audio', () => {
  const pcm = new Uint8Array(CAPTURE_FRAME_BYTES);

  for (let i = 0; i < pcm.length; i += 1) pcm[i] = (i * 31) & 0xff;

  const encoded = encodeBase64(pcm);
  assert.deepEqual(decodeBase64(encoded), pcm);

  assert.deepEqual(encodeAudioAppend(pcm), { event_type: 'input.audio.append', data: encoded });
  assert.deepEqual(encodeInteractionConnect('ix_123'), { event_type: 'interaction.connect', id: 'ix_123' });
  assert.deepEqual(encodeInteractionComplete(), { event_type: 'interaction.complete' });
  assert.deepEqual(encodeContextText('Pi finished'), { event_type: 'input', content: [{ type: 'text', text: 'Pi finished' }] });

  assert.deepEqual(encodeFunctionResult('c1', 'pi_run', { status: 'done' }, false), {
    event_type: 'function_result',
    call_id: 'c1',
    name: 'pi_run',
    is_error: false,
    result: { status: 'done' },
  });

  const update = encodeInteractionUpdateTools(IDLE_VOICE_TOOLS) as Record<string, unknown>;
  assert.equal(update.event_type, 'interaction.update');
  assert.equal((update.tools as unknown[]).length, 1);
});

test('decodeServerMessage parses usage, reconnect, audio, transcripts, tool calls, and ignores step.*', () => {
  assert.deepEqual(decodeServerMessage(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'ix_1' })), [
    { tag: 'created', interactionId: 'ix_1' },
  ]);

  assert.deepEqual(decodeServerMessage(JSON.stringify({ event_type: 'interaction.connected', interaction_id: 'ix_1' })), [
    { tag: 'connected', interactionId: 'ix_1' },
  ]);

  assert.deepEqual(decodeServerMessage(JSON.stringify({
    event_type: 'interaction.status_update',
    status: 'in_progress',
    usage: { total_audio_seconds: 95, total_audio_video_seconds: 10, total_thought_tokens: 420 },
  })), [{
    tag: 'usage',
    status: 'in_progress',
    audioSeconds: 95,
    videoSeconds: 10,
    thinkingOutputTokens: 420,
  }]);

  assert.deepEqual(decodeServerMessage(JSON.stringify({
    event_type: 'usage_update',
    usage: { total_input_tokens: 1_200, total_thought_tokens: 0, total_output_tokens: 500 },
  })), [{
    tag: 'usage',
    thinkingInputTokens: 1_200,
    thinkingOutputTokens: 500,
  }]);

  assert.deepEqual(decodeServerMessage(JSON.stringify({
    event_type: 'usage_update',
    usage: { total_input_tokens: 2_400, total_thought_tokens: 300, total_output_tokens: 200 },
  })), [{
    tag: 'usage',
    thinkingInputTokens: 2_400,
    thinkingOutputTokens: 500,
  }]);

  assert.deepEqual(decodeServerMessage(JSON.stringify({ event_type: 'interaction.requires_reconnection', reason: 'maintenance' })), [
    { tag: 'requires_reconnection', reason: 'maintenance' },
  ]);

  assert.deepEqual(decodeServerMessage(JSON.stringify({
    event_type: 'function_call',
    call_id: 'call_42',
    name: 'pi_run',
    arguments: JSON.stringify({ summary: 'Run tests', request: 'Run npm test' }),
  })), [{
    tag: 'function_call',
    callId: 'call_42',
    name: 'pi_run',
    args: { summary: 'Run tests', request: 'Run npm test' },
  }]);

  assert.deepEqual(decodeServerMessage(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 't1', source: 'user' })), [
    { tag: 'transcript_start', transcriptId: 't1', source: 'user' },
  ]);

  assert.deepEqual(decodeServerMessage(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 't1', text: 'hello\u0000 world', transcription_type: 'interim' })), [
    { tag: 'transcript_delta', transcriptId: 't1', text: 'hello world', interim: true },
  ]);

  const sample = new Uint8Array([0x00, 0x10, 0x00, 0x20]);
  const audioEvents = decodeServerMessage(JSON.stringify({ event_type: 'output.audio.append', data: encodeBase64(sample) }));
  assert.equal(audioEvents.length, 1);
  assert.equal(audioEvents[0]?.tag, 'audio_chunk');

  if (audioEvents[0]?.tag === 'audio_chunk') {
    assert.equal(audioEvents[0].peak, 0x2000);
    assert.deepEqual(audioEvents[0].pcm24k, sample);
  }

  assert.deepEqual(decodeServerMessage(JSON.stringify({ event_type: 'step.start', name: 'internal' })), []);
  assert.deepEqual(decodeServerMessage('not json'), []);

  assert.match(classifyCloseMessage(1008, 'API key not valid') ?? '', /GEMINI_API_KEY/);
  assert.equal(classifyCloseMessage(1000, ''), undefined);
});

test('hot-path audio JSON framing, fast-path decode, and unaligned pcm16Peak match canonical behavior', () => {
  const pcm = new Uint8Array(CAPTURE_FRAME_BYTES);

  for (let i = 0; i < pcm.length; i += 1) pcm[i] = (i * 53) & 0xff;

  // Direct JSON framing matches JSON.stringify(encodeAudioAppend(pcm)) byte-for-byte.
  assert.equal(encodeAudioAppendJson(pcm), JSON.stringify(encodeAudioAppend(pcm)));

  // Fast-path canonical audio frame and non-canonical field order decode identically.
  const b64 = encodeBase64(pcm);
  const canonical = decodeServerMessage(`{"event_type":"output.audio.append","data":"${b64}"}`);
  const reordered = decodeServerMessage(`{"data":"${b64}","event_type":"output.audio.append","mime_type":"audio/pcm;rate=24000"}`);
  assert.deepEqual(canonical, reordered);
  assert.equal(canonical[0]?.tag, 'audio_chunk');

  // Unaligned Uint8Array subarray (odd byteOffset) matches aligned peak exactly.
  const padded = new Uint8Array(7);
  padded.set([0xff, 0x00, 0x80, 0xff, 0x7f, 0x00, 0x00]);
  const unaligned = padded.subarray(1, 5); // [-32768, 32767]
  const aligned = new Uint8Array(unaligned);
  assert.equal(pcm16Peak(unaligned), 32768);
  assert.equal(pcm16Peak(aligned), 32768);
});
