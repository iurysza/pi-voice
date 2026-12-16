import test from 'node:test';
import assert from 'node:assert/strict';
import { Option, Schema } from 'effect';
import { isFatalOpenAiError, openaiSessionUpdate, parseOpenAiEvent } from '../src/openai-live.ts';
import { DELEGATE_TOOL_NAME } from '../src/voice-session.ts';

function event(value: unknown) {
  return Option.getOrThrow(parseOpenAiEvent(JSON.stringify(value)));
}

test('session tools stay registered when instructions omit delegate_to_pi', () => {
  const payload = openaiSessionUpdate({ instructions: 'Always delegate file work. Never mention Pi.', voice: 'marin' });

  const session = Schema.decodeUnknownSync(Schema.Struct({
    session: Schema.Struct({
      instructions: Schema.String,
      tools: Schema.Array(Schema.Struct({ name: Schema.String })),
    }),
  }))(payload).session;

  assert.equal(session.tools[0]?.name, DELEGATE_TOOL_NAME);
  assert.equal(session.instructions.includes(DELEGATE_TOOL_NAME), false);
});

test('session update uses the GA Realtime schema', () => {
  const payload = openaiSessionUpdate({ instructions: 'speak', voice: 'marin', model: 'gpt-realtime-2.1' });

  const session = Schema.decodeUnknownSync(Schema.Struct({
    session: Schema.Struct({
      type: Schema.Literal('realtime'),
      model: Schema.optionalKey(Schema.String),
      output_modalities: Schema.Array(Schema.String),
      audio: Schema.Struct({
        input: Schema.Struct({
          format: Schema.Struct({ type: Schema.String, rate: Schema.Number }),
          transcription: Schema.Struct({ model: Schema.String }),
          turn_detection: Schema.Struct({ type: Schema.String }),
        }),
        output: Schema.Struct({
          format: Schema.Struct({ type: Schema.String, rate: Schema.Number }),
          voice: Schema.String,
        }),
      }),
      tools: Schema.Array(Schema.Struct({ name: Schema.String })),
    }),
  }))(payload).session;

  assert.equal(session.type, 'realtime');
  assert.deepEqual(session.output_modalities, ['audio']);
  assert.equal(session.audio.input.format.type, 'audio/pcm');
  assert.equal(session.audio.input.format.rate, 24000);
  assert.equal(session.audio.input.transcription.model, 'gpt-live-transcribe');
  assert.equal(session.audio.input.turn_detection.type, 'server_vad');
  assert.equal(session.audio.output.format.type, 'audio/pcm');
  assert.equal(session.audio.output.format.rate, 24000);
  assert.equal(session.audio.output.voice, 'marin');
  assert.equal(session.model, 'gpt-realtime-2.1');
  assert.equal(session.tools[0]?.name, DELEGATE_TOOL_NAME);
});

test('OpenAI function calls and delegations decode to toolCall events', () => {
  assert.deepEqual(event({
    type: 'response.output_item.done',
    item: { type: 'function_call', name: DELEGATE_TOOL_NAME, call_id: 'c-brief', arguments: '{"summary":"List files","request":"List the files in src"}' },
  }), {
    type: 'toolCall',
    callId: 'c-brief',
    name: DELEGATE_TOOL_NAME,
    args: { summary: 'List files', request: 'List the files in src' },
  });

  assert.equal(event({
    type: 'delegation.created',
    item: { type: 'delegation', target: 'client', id: 'd1', content: [{ type: 'input_text', text: 'run tests' }] },
  }).type, 'toolCall');

  assert.deepEqual(event({ type: 'conversation.handoff.requested', handoff_id: 'h1', input_transcript: 'open the file' }), {
    type: 'toolCall',
    callId: 'h1',
    name: DELEGATE_TOOL_NAME,
    args: { request: 'open the file' },
  });
  assert.equal(Option.isNone(parseOpenAiEvent(JSON.stringify({ type: 'response.function_call_arguments.done', name: DELEGATE_TOOL_NAME, call_id: 'c1', arguments: '{"input":"list files"}' }))), true);
});

test('speech, audio, transcript, and errors map cleanly; auth errors scrub key fragments', () => {
  assert.deepEqual(Option.getOrThrow(parseOpenAiEvent({ type: 'input_audio_buffer.speech_stopped', item_id: 'u1' })), { type: 'speechStopped', itemId: 'u1' });
  assert.equal(event({ type: 'session.created', session: { id: 's1' } }).type, 'ready');
  assert.equal(event({ type: 'response.output_audio.delta', delta: 'qq==' }).type, 'audio');
  assert.deepEqual(event({ type: 'response.output_audio.done' }), { type: 'audioDone' });

  const nonFatal = event({ type: 'error', error: { code: 'conversation_already_has_an_active_response', message: 'invalid request' } });
  assert.equal(nonFatal.type === 'error' && nonFatal.fatal, false);
  assert.equal(isFatalOpenAiError('conversation_already_has_an_active_response'), false);

  const auth = Option.getOrThrow(parseOpenAiEvent({ type: 'error', error: { code: 'invalid_api_key', message: 'Incorrect API key provided: sk-abc***xyz.' } }));
  assert.equal(auth.type === 'error' && auth.fatal, true);
  assert.doesNotMatch(auth.type === 'error' ? auth.message : '', /sk-|\*\*\*/);
  assert.match(auth.type === 'error' ? auth.message : '', /OPENAI_API_KEY/);

  assert.equal(Option.isNone(parseOpenAiEvent('{"type":"response.done"}')), true);
  assert.equal(Option.isNone(parseOpenAiEvent('not-json')), true);
});

test('GA session carries configured VAD threshold, silence and interruption policy', () => {
  const payload = openaiSessionUpdate({ instructions: 'speak', voice: 'marin', turnDetection: { vadThreshold: 0.85, vadSilenceDurationMs: 1100, interruptResponse: false } });
  const decoded = Schema.decodeUnknownSync(Schema.Struct({ session: Schema.Struct({ audio: Schema.Struct({ input: Schema.Struct({ turn_detection: Schema.Unknown }) }) }) }))(payload);
  assert.deepEqual(decoded.session.audio.input.turn_detection, {
    type: 'server_vad', threshold: 0.85, prefix_padding_ms: 300, silence_duration_ms: 1100, interrupt_response: false,
  });
});
