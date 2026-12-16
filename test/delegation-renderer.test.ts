import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleWidth } from '@earendil-works/pi-tui';
import { renderBackend, renderDelegation } from '../src/delegation-renderer.ts';
import { DELEGATION_CUSTOM_TYPE, wrapDelegation } from '../src/delegation.ts';

// No theme styling, so the assertion compares the actual visible text.
const hints = { keyText: () => '', keyHint: () => '' };

const theme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function message(content: string, details?: Record<string, unknown>) {
  return { role: 'custom' as const, customType: DELEGATION_CUSTOM_TYPE, content, display: true, details, timestamp: 0 };
}

test('collapsed handoff shows the summary and expansion shows the exact request', () => {
  const request = 'Show short summaries on collapsed rows and the full request when expanded.';
  const content = wrapDelegation({ request, summary: 'Polish voice message previews', source: 'transcript_tail_flush' });
  const expanded = renderDelegation(message(content), { expanded: true, outputPad: 0, ...hints }, theme).render(200).map(line => line.trimEnd());
  assert.match(expanded[0] ?? '', /^▎  pi-voice  Polish voice message previews\s+tail flush$/);
  assert.equal(expanded[1], '▎');
  assert.equal(expanded.slice(2).join('\n'), `▎ ${request}`);
  assert.equal(expanded.join('\n').includes('<realtime_delegation>'), false);
  assert.equal(expanded.join('\n').includes('voice_reply_format'), false);
  const collapsed = renderDelegation(message(content), { expanded: false, outputPad: 0, ...hints }, theme).render(200).join('\n');
  assert.match(collapsed, /▎  pi-voice  Polish voice message previews/);
  assert.equal(collapsed.includes(request), false);
});

test('handoff previews wrap to at most two lines and reply previews stay on one', () => {
  const summary = 'Adjust the collapsed handoff preview so a narrow terminal can use a second line without clipping the icon';
  const content = wrapDelegation({ request: 'Keep the complete task brief for expansion.', summary });

  for (const width of [24, 40]) {
    const rows = renderDelegation(message(content), { expanded: false, outputPad: 1, ...hints }, theme).render(width);
    assert.ok(rows.length >= 1 && rows.length <= 2);
    assert.ok(rows.every(row => visibleWidth(row) <= width));
    assert.match(rows[0] ?? '', /▎  pi-voice/);
  }

  const reply = renderBackend({
    data: { summary: 'Local changes ready; release pending and this label is intentionally much longer than one terminal line', answer: 'The managed copy is updated.', returnedToVoice: true },
  }, { expanded: false }, theme).render(36);

  assert.equal(reply.length, 1);
  assert.ok(visibleWidth(reply[0] ?? '') <= 36);
  assert.match(reply[0]?.trimEnd() ?? '', /…$/);
});

test('a missing summary falls back to the request without dropping it', () => {
  const request = 'List the files in src';
  const content = wrapDelegation({ request });
  const collapsed = renderDelegation(message(content), { expanded: false, outputPad: 0, ...hints }, theme).render(200).join('\n');
  assert.match(collapsed, new RegExp(`▎  pi-voice  ${request}`));
  const expanded = renderDelegation(message(content), { expanded: true, outputPad: 0, ...hints }, theme).render(200).slice(2).map(line => line.trimEnd()).join('\n');
  assert.equal(expanded, `▎ ${request}`);
});

test('collapsed and expanded rows use the completed-tool background', () => {
  const row = message(wrapDelegation({ request: 'Check audio', summary: 'Check audio' }));

  for (const expanded of [false, true]) {
    const backgrounds: string[] = [];

    const styled = {
      ...theme,
      bg: (color: string, text: string) => {
        backgrounds.push(color);

        return text;
      },
    };

    renderDelegation(row, { expanded, outputPad: 1, ...hints }, styled).render(80);

    assert.ok(backgrounds.length > 0);
    assert.ok(backgrounds.every(color => color === 'toolSuccessBg'));
  }
});

test('backend cards preview the summary and expand to the exact returned payload', () => {
  const expanded = renderBackend({ data: { summary: 'Tests passed', answer: 'tests passed', returnedToVoice: true } }, { expanded: true, outputPad: 0, ...hints }, theme).render(200).map(line => line.trimEnd());
  assert.match(expanded[0] ?? '', /^▎  pi-voice  Tests passed\s+reply$/);
  assert.equal(expanded[1], '▎');
  assert.equal(expanded.slice(2).join('\n'), '▎ [BACKEND] tests passed');
  const collapsed = renderBackend({ data: { summary: 'Tests passed', answer: 'tests passed', returnedToVoice: true } }, { expanded: false }, theme).render(200).join('\n');
  assert.match(collapsed, /▎  pi-voice  Tests passed/);
  assert.equal(collapsed.includes('[BACKEND]'), false);
});

test('an answer withheld from Voice is labeled as withheld and keeps the full text', () => {
  const answer = 'The full result stays in Pi.';
  const expanded = renderBackend({ data: { summary: 'Too long to speak', answer, returnedToVoice: false } }, { expanded: true, outputPad: 0, ...hints }, theme).render(200).map(line => line.trimEnd());
  assert.match(expanded[0] ?? '', /^▎  pi-voice  Too long to speak\s+withheld$/);
  assert.match(expanded.slice(2).join('\n'), /Not returned to Voice/);
  assert.equal(expanded.join('\n').includes('[BACKEND]'), false);
  assert.equal(expanded.at(-1), `▎ ${answer}`);
});
