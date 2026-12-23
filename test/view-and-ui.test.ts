import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { initialCaptionState, reduceCaptions } from '../src/core/captions.ts';
import { initialSessionState, reduceSession } from '../src/core/session.ts';
import { initialLedgerState, reduceLedger } from '../src/core/task-ledger.ts';
import {
  BRAILLE_QUIET_GLYPH,
  DEVICE_WARNING_TTL_MS,
  DUPLEX_BRIDGE_ACTIVE,
  DUPLEX_BRIDGE_IDLE,
  brailleWaveformGlyph,
  buildBrailleWaveform,
  emptyAudioLevels,
  formatDeviceWarning,
  formatTaskPill,
  isDuplexOverlap,
  projectVoiceStrip,
  quantizeWaveformLevel,
  sampleAudioLevels,
} from '../src/core/view-model.ts';
import { renderDelegation } from '../src/shell/ui/delegation-renderer.ts';
import { showVoiceMenu } from '../src/shell/ui/voice-menu.ts';
import { showVoiceSettings } from '../src/shell/ui/voice-settings-panel.ts';
import { inlineText, renderVoiceStrip } from '../src/shell/ui/voice-strip.ts';
import { runScriptedCustom } from './overlay-driver.ts';

const ESC = '\x1b';

const BG_OPEN = `${ESC}[48;2;35;45;38m`;

const BG_CLOSE = `${ESC}[49m`;

const COLOR_SGR: Record<string, string> = {
  dim: '90',
  accent: '36',
  success: '32',
  warning: '33',
  error: '31',
};

const ansiTheme = {
  fg: (color: string, text: string) => `${ESC}[${COLOR_SGR[color] ?? '37'}m${text}${ESC}[39m`,
  bg: (_color: string, text: string) => `${BG_OPEN}${text}${BG_CLOSE}`,
  bold: (text: string) => `${ESC}[1m${text}${ESC}[22m`,
};

function fgOf(color: string, text: string): string {
  return ansiTheme.fg(color, text);
}

const WIDTHS = [10, 20, 40, 60, 72, 80, 120] as const;

function assertLinesFit(lines: readonly string[], width: number, label: string, cardBackground = false): void {
  for (const [index, line] of lines.entries()) {
    assert.equal(/[\r\n]/.test(line), false, `${label} width=${width} line=${index} has newline`);
    const measured = visibleWidth(line);
    assert.ok(measured <= width, `${label} width=${width} line=${index} overflowed (${measured} > ${width})`);

    if (cardBackground && width > 0) {
      assert.ok(line.startsWith(BG_OPEN) && line.endsWith(BG_CLOSE));
      const inner = line.slice(BG_OPEN.length, line.length - BG_CLOSE.length);
      assert.equal(inner.includes(`${ESC}[0m`), false);
    }
  }
}

test('voice strip renders 2-line captions, task request pill, and live cost safely across widths 10..120', () => {
  let session = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  session = reduceSession(session, { tag: 'host_ready' }, 1_050).state;
  session = reduceSession(session, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;
  session = reduceSession(session, { tag: 'usage_updated', audioSeconds: 102 }, 103_100).state;

  let ledger = reduceLedger(initialLedgerState(), {
    tag: 'tool_call',
    callId: 'c1',
    name: 'pi_run',
    args: { summary: 'Fix tests', request: 'Run vitest' },
  }, 89_100, { midSessionText: false }).state;

  ledger = reduceLedger(ledger, { tag: 'pi_step_started', tool: 'bash', label: 'running vitest' }, 90_000, { midSessionText: false }).state;

  let captions = reduceCaptions(initialCaptionState(), { tag: 'transcript_start', transcriptId: 'u1', source: 'user' }, 100_000);
  captions = reduceCaptions(captions, { tag: 'transcript_delta', transcriptId: 'u1', text: 'Can you run vitest now?', interim: false }, 100_100);
  captions = reduceCaptions(captions, { tag: 'transcript_start', transcriptId: 'm1', source: 'model' }, 100_200);
  captions = reduceCaptions(captions, { tag: 'transcript_delta', transcriptId: 'm1', text: 'Running vitest now, hang on.', interim: false }, 100_300);

  const levels = sampleAudioLevels(emptyAudioLevels(), 0.4, 0.3);
  const view = projectVoiceStrip(session, ledger, captions, levels, { nowMs: 103_100, muteHint: 'alt+m', animations: true });
  assert.ok(view);
  assert.equal(view.taskPill, 'Fix tests · 14s');
  assert.equal(view.costReadout, '1m 42s · $0.15');
  assert.equal(view.captions.length, 2);

  for (const width of WIDTHS) {
    const lines = renderVoiceStrip(view, width, 103_100, ansiTheme);
    assertLinesFit(lines, width, 'voice-strip');
  }

  const wide = renderVoiceStrip(view, 96, 103_100, ansiTheme).map(stripTerminalSequences);
  assert.equal(wide.length, 4);
  assert.match(wide[0] ?? '', /Fix tests · 14s/);
  assert.match(wide[0] ?? '', /alt\+m mute$/);
  assert.equal((wide[0] ?? '').includes('/voice stop'), false);
  assert.equal((wide[0] ?? '').includes('running vitest'), false);
  assert.match(wide[1] ?? '', /you .*⇄.* pi/);
  assert.match(wide[1] ?? '', /duplex · 1m 42s · \$0\.15/);
  assert.equal((wide[1] ?? '').includes('tok'), false);
  assert.equal(/[▁▂▃▄▅▆▇█]/.test(wide[1] ?? ''), false);
  assert.match(wide[2] ?? '', /You: Can you run vitest now\?/);
  assert.match(wide[3] ?? '', /Voice: Running vitest now, hang on\./);
});

test('voice strip omits /voice stop, shows mute hint only when mutable, and keeps USD cost visible across narrow panes', () => {
  // Duplex with duration + thinking token costs (102s = $0.153 + 2k in = $0.003 + 1k out = $0.0075 -> $0.1635 -> $0.16).
  let duplex = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  duplex = reduceSession(duplex, { tag: 'host_ready' }, 1_050).state;
  duplex = reduceSession(duplex, { tag: 'interaction_created', interactionId: 'ix_cost' }, 1_100).state;
  duplex = reduceSession(duplex, {
    tag: 'usage_updated',
    audioSeconds: 60,
    thinkingInputTokens: 2_000,
    thinkingOutputTokens: 1_000,
  }, 103_100).state;

  const mutedDuplex = reduceSession(duplex, { tag: 'toggle_mute' }, 103_100).state;
  const levels = sampleAudioLevels(emptyAudioLevels(), 0.4, 0.3);

  const duplexView = projectVoiceStrip(duplex, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 103_100,
    muteHint: 'alt+m',
    animations: true,
  });

  const mutedView = projectVoiceStrip(mutedDuplex, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 103_100,
    muteHint: 'alt+m',
    animations: true,
  });

  const fallbackMuteView = projectVoiceStrip(duplex, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 103_100,
    muteHint: null,
    animations: true,
  });

  const connectingNoMic = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;

  const connectingView = projectVoiceStrip(connectingNoMic, initialLedgerState(), initialCaptionState(), emptyAudioLevels(), {
    nowMs: 1_200,
    muteHint: 'alt+m',
    animations: true,
  });

  const errored = reduceSession(initialSessionState(), { tag: 'fatal_error', message: 'Network closed' }, 1_000).state;

  const errorView = projectVoiceStrip(errored, initialLedgerState(), initialCaptionState(), emptyAudioLevels(), {
    nowMs: 1_200,
    muteHint: 'alt+m',
    animations: true,
  });

  assert.ok(duplexView && mutedView && fallbackMuteView && connectingView && errorView);
  assert.equal(duplexView.costReadout, '1m 42s · $0.16');
  assert.equal(duplexView.usdReadout, '$0.16');

  // Row 1 never displays /voice stop; shows mute hint only when canMute is true.
  const row1Live = stripTerminalSequences(renderVoiceStrip(duplexView, 80, 103_100, ansiTheme)[0] ?? '');
  assert.match(row1Live, /alt\+m mute$/);
  assert.equal(row1Live.includes('/voice stop'), false);

  const row1Muted = stripTerminalSequences(renderVoiceStrip(mutedView, 80, 103_100, ansiTheme)[0] ?? '');
  assert.match(row1Muted, /alt\+m unmute$/);
  assert.equal(row1Muted.includes('/voice stop'), false);

  const row1FallbackMute = stripTerminalSequences(renderVoiceStrip(fallbackMuteView, 80, 103_100, ansiTheme)[0] ?? '');
  assert.match(row1FallbackMute, /\/voice mute$/);
  assert.equal(row1FallbackMute.includes('/voice stop'), false);

  const row1Connecting = stripTerminalSequences(renderVoiceStrip(connectingView, 80, 1_200, ansiTheme)[0] ?? '');
  assert.equal(row1Connecting.includes('/voice stop'), false);
  assert.equal(row1Connecting.includes('alt+m'), false);
  assert.match(row1Connecting, /connecting$/);

  const row1Error = stripTerminalSequences(renderVoiceStrip(errorView, 80, 1_200, ansiTheme)[0] ?? '');
  assert.equal(row1Error.includes('/voice stop'), false);
  assert.equal(row1Error.includes('alt+m'), false);
  assert.match(row1Error, /error: Network closed$/);

  // Row 2 degrades right-side metadata in steps without token counts and shrinks waveform before dropping $0.16.
  const row2At120 = stripTerminalSequences(renderVoiceStrip(duplexView, 120, 103_100, ansiTheme)[1] ?? '');
  const row2At80 = stripTerminalSequences(renderVoiceStrip(duplexView, 80, 103_100, ansiTheme)[1] ?? '');
  const row2At60 = stripTerminalSequences(renderVoiceStrip(duplexView, 60, 103_100, ansiTheme)[1] ?? '');
  const row2At45 = stripTerminalSequences(renderVoiceStrip(duplexView, 45, 103_100, ansiTheme)[1] ?? '');
  const row2At30 = stripTerminalSequences(renderVoiceStrip(duplexView, 30, 103_100, ansiTheme)[1] ?? '');
  const row2At24 = stripTerminalSequences(renderVoiceStrip(duplexView, 24, 103_100, ansiTheme)[1] ?? '');
  const row2At20 = stripTerminalSequences(renderVoiceStrip(duplexView, 20, 103_100, ansiTheme)[1] ?? '');
  const row2At14 = stripTerminalSequences(renderVoiceStrip(duplexView, 14, 103_100, ansiTheme)[1] ?? '');

  assert.match(row2At120, /duplex · 1m 42s · \$0\.16$/);
  assert.match(row2At80, /duplex · 1m 42s · \$0\.16$/);
  assert.match(row2At60, /duplex · 1m 42s · \$0\.16$/);
  assert.match(row2At45, /1m 42s · \$0\.16$/);
  assert.equal(row2At45.includes('duplex'), false);
  assert.match(row2At30, /\$0\.16$/);
  assert.match(row2At24, /\$0\.16$/);
  assert.match(row2At20, /\$0\.16$/);
  assert.match(row2At14, /\$0\.16$/);

  for (const row of [row2At120, row2At80, row2At60, row2At45, row2At30, row2At24, row2At20, row2At14]) {
    assert.equal(row.includes('tok'), false);
  }

  // Muted narrow panes also preserve $0.16 and the ⊘ mute indicator.
  for (const width of [60, 45, 30, 24, 20]) {
    const mutedRow2 = stripTerminalSequences(renderVoiceStrip(mutedView, width, 103_100, ansiTheme)[1] ?? '');
    assert.match(mutedRow2, /\$0\.16$/);
    assert.equal(mutedRow2.includes('⊘'), true);
    assert.equal(mutedRow2.includes('tok'), false);
  }

  // Live mode uses ~ prefix on USD readout across wide and narrow panes.
  let live = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'live' }, 1_000).state;
  live = reduceSession(live, { tag: 'host_ready' }, 1_050).state;
  live = reduceSession(live, { tag: 'interaction_created', interactionId: 'ix_live_cost' }, 1_100).state;
  live = reduceSession(live, { tag: 'usage_updated', thinkingInputTokens: 20_000, thinkingOutputTokens: 10_000 }, 103_100).state;

  const liveCostView = projectVoiceStrip(live, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 103_100,
    muteHint: 'alt+m',
    animations: true,
  });

  assert.ok(liveCostView);
  assert.equal(liveCostView.usdReadout, '~$0.04');
  assert.match(stripTerminalSequences(renderVoiceStrip(liveCostView, 80, 103_100, ansiTheme)[1] ?? ''), /live · 1m 42s · ~\$0\.04$/);
  assert.match(stripTerminalSequences(renderVoiceStrip(liveCostView, 24, 103_100, ansiTheme)[1] ?? ''), /~\$0\.04$/);

  // Zero overflow across widths 10..120 for every state.
  for (let width = 10; width <= 120; width += 1) {
    assertLinesFit(renderVoiceStrip(duplexView, width, 103_100, ansiTheme), width, 'duplex-cost');
    assertLinesFit(renderVoiceStrip(mutedView, width, 103_100, ansiTheme), width, 'muted-cost');
    assertLinesFit(renderVoiceStrip(liveCostView, width, 103_100, ansiTheme), width, 'live-cost');
    assertLinesFit(renderVoiceStrip(connectingView, width, 1_200, ansiTheme), width, 'connecting-no-stop');
    assertLinesFit(renderVoiceStrip(errorView, width, 1_200, ansiTheme), width, 'error-no-stop');
  }
});

test('formatTaskPill shows only the active request summary across tool steps and blocking prompts', () => {
  const caps = { midSessionText: false } as const;
  assert.equal(formatTaskPill(initialLedgerState(), 1_000), undefined);

  let ledger = reduceLedger(initialLedgerState(), {
    tag: 'tool_call',
    callId: 'c1',
    name: 'pi_run',
    args: { summary: 'Refactor auth middleware', request: 'Refactor auth middleware and re-run tests' },
  }, 10_000, caps).state;

  assert.equal(formatTaskPill(ledger, 10_000), 'Refactor auth middleware · 0s');

  // Multiple individual tool starts/finishes never replace ledger.summary in the voice UI pill.
  ledger = reduceLedger(ledger, { tag: 'pi_step_started', tool: 'read', label: 'reading foo.ts' }, 12_000, caps).state;
  ledger = reduceLedger(ledger, { tag: 'pi_step_finished', tool: 'read', failed: false }, 13_000, caps).state;
  ledger = reduceLedger(ledger, { tag: 'pi_step_started', tool: 'edit', label: 'editing bar.ts' }, 15_000, caps).state;
  ledger = reduceLedger(ledger, { tag: 'pi_step_finished', tool: 'edit', failed: false }, 18_000, caps).state;
  ledger = reduceLedger(ledger, { tag: 'pi_step_started', tool: 'bash', label: 'running vitest' }, 20_000, caps).state;

  const pillWhileRunning = formatTaskPill(ledger, 25_000);
  assert.equal(pillWhileRunning, 'Refactor auth middleware · 15s');
  assert.equal(pillWhileRunning?.includes('reading foo.ts'), false);
  assert.equal(pillWhileRunning?.includes('editing bar.ts'), false);
  assert.equal(pillWhileRunning?.includes('running vitest'), false);

  // Blocking prompt overrides the pill while waiting for terminal input, then restores summary.
  ledger = reduceLedger(ledger, { tag: 'pi_prompt_started', prompt: 'Allow bash command?' }, 26_000, caps).state;
  assert.equal(formatTaskPill(ledger, 27_000), 'needs terminal input');

  ledger = reduceLedger(ledger, { tag: 'pi_prompt_ended' }, 28_000, caps).state;
  assert.equal(formatTaskPill(ledger, 30_000), 'Refactor auth middleware · 20s');

  // Settling after initial_ack deadline produces finished_unreported with summary only.
  ledger = reduceLedger(ledger, { tag: 'tick' }, 31_000, caps).state;
  ledger = reduceLedger(ledger, { tag: 'pi_settled', outcome: 'done', answer: 'Middleware refactored.' }, 32_000, caps).state;
  assert.equal(formatTaskPill(ledger, 33_000), 'result ready · Refactor auth middleware');
});

test('captions omit repeated speaker labels on consecutive and wrapped lines, keep label after scroll, and never overflow 10..120', () => {
  let session = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  session = reduceSession(session, { tag: 'host_ready' }, 1_050).state;
  session = reduceSession(session, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;

  const opts = { nowMs: 2_000, muteHint: 'alt+m', animations: true };

  // 1) Consecutive same-speaker user rows (long utterance split >13 words): label only on row 1, indent matches "You: ".
  let userSplit = reduceCaptions(initialCaptionState(), { tag: 'transcript_start', transcriptId: 'u1', source: 'user' }, 1_200);
  userSplit = reduceCaptions(userSplit, {
    tag: 'transcript_delta',
    transcriptId: 'u1',
    text: 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen',
    interim: false,
  }, 1_300);
  userSplit = reduceCaptions(userSplit, {
    tag: 'transcript_delta',
    transcriptId: 'u1',
    text: ' fifteen sixteen seventeen',
    interim: false,
  }, 1_400);

  const userSplitView = projectVoiceStrip(session, initialLedgerState(), userSplit, emptyAudioLevels(), opts);
  assert.ok(userSplitView);
  assert.equal(userSplitView.captions.length, 2);

  const userSplitWide = renderVoiceStrip(userSplitView, 100, 2_000, ansiTheme).map(stripTerminalSequences);
  assert.equal(userSplitWide.length, 4);
  assert.equal(userSplitWide[2], '   You: one two three four five six seven eight nine ten eleven twelve thirteen fourteen');
  assert.equal(userSplitWide[3], '        fifteen sixteen seventeen');
  assert.equal((userSplitWide[3] ?? '').includes('You:'), false);

  // 2) Three consecutive model rows: row 1 scrolls off top of 2-line window; top visible row (row 2) STILL shows "Voice: ",
  //    and continuation row (row 3) indents under text without repeating "Voice: ".
  let modelScrolled = reduceCaptions(initialCaptionState(), { tag: 'transcript_start', transcriptId: 'm1', source: 'model' }, 1_200);
  modelScrolled = reduceCaptions(modelScrolled, { tag: 'transcript_delta', transcriptId: 'm1', text: 'First scrolled line.', interim: false }, 1_300);
  modelScrolled = reduceCaptions(modelScrolled, { tag: 'transcript_delta', transcriptId: 'm1', text: 'Second visible line.', interim: false }, 2_500);
  modelScrolled = reduceCaptions(modelScrolled, { tag: 'transcript_delta', transcriptId: 'm1', text: 'Third continuation line.', interim: false }, 3_800);

  const scrolledView = projectVoiceStrip(session, initialLedgerState(), modelScrolled, emptyAudioLevels(), opts);
  assert.ok(scrolledView);
  const scrolledWide = renderVoiceStrip(scrolledView, 80, 2_000, ansiTheme).map(stripTerminalSequences);
  assert.equal(scrolledWide.length, 4);
  assert.equal(scrolledWide[2], '   Voice: Second visible line.');
  assert.equal(scrolledWide[3], '          Third continuation line.');
  assert.equal((scrolledWide[3] ?? '').includes('Voice:'), false);

  // 3) Speaker switch (model -> user) displays the new speaker label.
  let switched = reduceCaptions(initialCaptionState(), { tag: 'transcript_start', transcriptId: 'm2', source: 'model' }, 1_200);
  switched = reduceCaptions(switched, { tag: 'transcript_delta', transcriptId: 'm2', text: 'All tests passed.', interim: false }, 1_300);
  switched = reduceCaptions(switched, { tag: 'transcript_start', transcriptId: 'u2', source: 'user' }, 1_400);
  switched = reduceCaptions(switched, { tag: 'transcript_delta', transcriptId: 'u2', text: 'Great, ship it.', interim: false }, 1_500);

  const switchedView = projectVoiceStrip(session, initialLedgerState(), switched, emptyAudioLevels(), opts);
  assert.ok(switchedView);
  const switchedWide = renderVoiceStrip(switchedView, 80, 2_000, ansiTheme).map(stripTerminalSequences);
  assert.equal(switchedWide[2], '   Voice: All tests passed.');
  assert.equal(switchedWide[3], '   You: Great, ship it.');

  // 4) Single long caption line wraps cleanly across 2 lines with label ONLY on line 1 and aligned continuation indent.
  let singleLong = reduceCaptions(initialCaptionState(), { tag: 'transcript_start', transcriptId: 'm3', source: 'model' }, 1_200);
  singleLong = reduceCaptions(singleLong, {
    tag: 'transcript_delta',
    transcriptId: 'm3',
    text: 'I checked the auth test suite and found three failing assertions in refresh.test.ts today.',
    interim: false,
  }, 1_300);

  const singleLongView = projectVoiceStrip(session, initialLedgerState(), singleLong, emptyAudioLevels(), opts);
  assert.ok(singleLongView);
  const wrappedAt44 = renderVoiceStrip(singleLongView, 44, 2_000, ansiTheme).map(stripTerminalSequences);
  assert.equal(wrappedAt44.length, 4);
  assert.ok((wrappedAt44[2] ?? '').startsWith('   Voice: '));
  assert.ok((wrappedAt44[3] ?? '').startsWith('          '));
  assert.equal((wrappedAt44[3] ?? '').includes('Voice:'), false);

  // 5) Zero overflow across every width 10..120 for consecutive, scrolled, switched, and wrapped captions.
  for (let width = 10; width <= 120; width += 1) {
    assertLinesFit(renderVoiceStrip(userSplitView, width, 2_000, ansiTheme), width, 'captions-user-split');
    assertLinesFit(renderVoiceStrip(scrolledView, width, 2_000, ansiTheme), width, 'captions-model-scrolled');
    assertLinesFit(renderVoiceStrip(switchedView, width, 2_000, ansiTheme), width, 'captions-switched');
    assertLinesFit(renderVoiceStrip(singleLongView, width, 2_000, ansiTheme), width, 'captions-single-wrapped');
  }
});

test('formatDeviceWarning names only the devices that were not found', () => {
  assert.equal(
    formatDeviceWarning({ reason: 'device_not_found', input: 'Shure MV7', output: '' }),
    'Using the system default; not found: input device "Shure MV7".',
  );
  assert.equal(
    formatDeviceWarning({ reason: 'device_not_found', input: 'Shure MV7', output: 'AirPods' }),
    'Using the system default; not found: input device "Shure MV7", output device "AirPods".',
  );
});

test('transient device warning renders in voice strip before TTL, expires cleanly at TTL, and never overflows 10..120', () => {
  let session = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  session = reduceSession(session, { tag: 'host_ready' }, 1_050).state;
  session = reduceSession(session, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;

  const warning = {
    message: formatDeviceWarning({ reason: 'separate_clock_domains', input: 'MacBook Pro Microphone', output: 'AirPods Pro' }),
    expiresAtMs: 1_050 + DEVICE_WARNING_TTL_MS,
  };

  // Active before TTL expiry.
  const activeView = projectVoiceStrip(session, initialLedgerState(), initialCaptionState(), emptyAudioLevels(), {
    nowMs: 1_050 + DEVICE_WARNING_TTL_MS - 1,
    muteHint: 'alt+m',
    animations: true,
    deviceWarning: warning,
  });

  assert.ok(activeView);
  assert.equal(activeView.warning, warning.message);

  const styled = renderVoiceStrip(activeView, 100, 6_049, ansiTheme);
  assert.equal(styled.length, 3);
  assert.ok((styled[2] ?? '').includes(`${ESC}[33m`));
  assert.match(stripTerminalSequences(styled[2] ?? ''), /⚠ Separate audio clocks \(MacBook Pro Microphone → AirPods Pro\)/);

  for (let width = 10; width <= 120; width += 1) {
    assertLinesFit(renderVoiceStrip(activeView, width, 6_049, ansiTheme), width, 'strip-transient-warning');
  }

  // Expired at/after TTL -> completely removed from view and rendered strip.
  const expiredView = projectVoiceStrip(session, initialLedgerState(), initialCaptionState(), emptyAudioLevels(), {
    nowMs: 1_050 + DEVICE_WARNING_TTL_MS,
    muteHint: 'alt+m',
    animations: true,
    deviceWarning: warning,
  });

  assert.ok(expiredView);
  assert.equal(expiredView.warning, undefined);
  assert.equal(renderVoiceStrip(expiredView, 100, 6_050, ansiTheme).length, 2);
});

test('braille waveform encodes 2 samples per cell with symmetric levels and asymmetric columns', () => {
  assert.equal(quantizeWaveformLevel(0), 0);
  assert.equal(quantizeWaveformLevel(40), 1);
  assert.equal(quantizeWaveformLevel(120), 2);
  assert.equal(quantizeWaveformLevel(240), 3);

  assert.equal(brailleWaveformGlyph(0, 0), '⠤');
  assert.equal(brailleWaveformGlyph(1, 1), '⠶');
  assert.equal(brailleWaveformGlyph(2, 2), '⣶');
  assert.equal(brailleWaveformGlyph(3, 3), '⣿');

  // Asymmetric left/right column combinations in a single Braille cell.
  assert.equal(brailleWaveformGlyph(0, 3), '⢼');
  assert.equal(brailleWaveformGlyph(3, 0), '⡧');
  assert.equal(brailleWaveformGlyph(1, 3), '⢾');
  assert.equal(brailleWaveformGlyph(3, 1), '⡷');
  assert.equal(brailleWaveformGlyph(1, 2), '⢶');
  assert.equal(brailleWaveformGlyph(2, 1), '⡶');

  const samples = [0, 0, 40, 40, 240, 240, 120, 120, 0, 240];
  const ltr = buildBrailleWaveform(samples, 5, false, 'ltr');
  assert.equal(ltr.map(cell => cell.glyph).join(''), '⠤⠶⣿⣶⢼');
  assert.deepEqual(ltr.map(cell => cell.active), [false, true, true, true, true]);

  const rtl = buildBrailleWaveform(samples, 5, false, 'rtl');
  assert.equal(rtl.map(cell => cell.glyph).join(''), '⡧⣶⣿⠶⠤');
  assert.deepEqual(rtl.map(cell => cell.active), [true, true, true, true, false]);

  const flat = buildBrailleWaveform(samples, 4, true, 'ltr');
  assert.equal(flat.map(cell => cell.glyph).join(''), BRAILLE_QUIET_GLYPH.repeat(4));
  assert.deepEqual(flat.map(cell => cell.active), [false, false, false, false]);
});

test('central duplex bridge switches between idle · and highlighted ⇄ only on simultaneous overlap', () => {
  let session = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  session = reduceSession(session, { tag: 'host_ready' }, 1_050).state;
  session = reduceSession(session, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;

  const ledger = initialLedgerState();
  const captions = initialCaptionState();
  const opts = { nowMs: 2_000, muteHint: 'alt+m', animations: true };

  // Idle (both silent) -> dim ·
  const idleView = projectVoiceStrip(session, ledger, captions, emptyAudioLevels(), opts);
  assert.ok(idleView);
  const idleRow2 = renderVoiceStrip(idleView, 80, 2_000, ansiTheme)[1] ?? '';
  assert.equal(idleRow2.includes(fgOf('dim', DUPLEX_BRIDGE_IDLE)), true);
  assert.equal(idleRow2.includes(DUPLEX_BRIDGE_ACTIVE), false);

  // Mic only -> dim ·
  const micOnlyLevels = sampleAudioLevels(emptyAudioLevels(), 0.4, 0);
  assert.equal(isDuplexOverlap(micOnlyLevels.micHistory, micOnlyLevels.speakerHistory, true), false);
  const micOnlyView = projectVoiceStrip(session, ledger, captions, micOnlyLevels, opts);
  assert.ok(micOnlyView);
  const micOnlyRow2 = renderVoiceStrip(micOnlyView, 80, 2_000, ansiTheme)[1] ?? '';
  assert.equal(micOnlyRow2.includes(fgOf('dim', DUPLEX_BRIDGE_IDLE)), true);
  assert.equal(micOnlyRow2.includes(fgOf('accent', '⢼')), true);

  // Turn-taking (speaker only on next tick) -> still dim ·
  const turnTakingLevels = sampleAudioLevels(micOnlyLevels, 0, 0.4);
  assert.equal(isDuplexOverlap(turnTakingLevels.micHistory, turnTakingLevels.speakerHistory, true), false);
  const speakerOnlyView = projectVoiceStrip(session, ledger, captions, turnTakingLevels, opts);
  assert.ok(speakerOnlyView);
  const speakerOnlyRow2 = renderVoiceStrip(speakerOnlyView, 80, 2_000, ansiTheme)[1] ?? '';
  assert.equal(speakerOnlyRow2.includes(fgOf('dim', DUPLEX_BRIDGE_IDLE)), true);
  assert.equal(speakerOnlyRow2.includes(fgOf('success', '⡧')), true);

  // Simultaneous mic + speaker overlap -> bold accent ⇄
  const overlapLevels = sampleAudioLevels(turnTakingLevels, 0.45, 0.45);
  assert.equal(isDuplexOverlap(overlapLevels.micHistory, overlapLevels.speakerHistory, true), true);
  const overlapView = projectVoiceStrip(session, ledger, captions, overlapLevels, opts);
  assert.ok(overlapView);
  const overlapRow2 = renderVoiceStrip(overlapView, 80, 2_000, ansiTheme)[1] ?? '';
  assert.equal(overlapRow2.includes(ansiTheme.bold(fgOf('accent', DUPLEX_BRIDGE_ACTIVE))), true);
  assert.equal(overlapRow2.includes(`${ESC}[36m`), true);
  assert.equal(overlapRow2.includes(`${ESC}[32m`), true);
});

test('muted mic shows muted indicator with flat dots while speaker waveform stays live', () => {
  let session = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  session = reduceSession(session, { tag: 'host_ready' }, 1_050).state;
  session = reduceSession(session, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;
  session = reduceSession(session, { tag: 'toggle_mute' }, 1_200).state;

  const levels = sampleAudioLevels(sampleAudioLevels(emptyAudioLevels(), 0.45, 0.45), 0.45, 0.45);

  const view = projectVoiceStrip(session, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 2_000,
    muteHint: 'alt+m',
    animations: true,
  });

  assert.ok(view);
  assert.equal(view.micMuted, true);

  const styledRow2 = renderVoiceStrip(view, 80, 2_000, ansiTheme)[1] ?? '';
  const plainRow2 = stripTerminalSequences(styledRow2);

  assert.match(plainRow2, /⊘ muted ⠤{6}\s+·\s+⣿⠤{5} pi/);
  assert.equal(styledRow2.includes(`${ESC}[36m`), false);
  assert.equal(styledRow2.includes(fgOf('success', '⣿')), true);
  assert.equal(styledRow2.includes(fgOf('dim', DUPLEX_BRIDGE_IDLE)), true);
  assert.equal(styledRow2.includes(DUPLEX_BRIDGE_ACTIVE), false);
});

test('animations=false renders static quiet dots, idle bridge, and non-spinning marker', () => {
  const connecting = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  const levels = sampleAudioLevels(sampleAudioLevels(emptyAudioLevels(), 0.45, 0.45), 0.45, 0.45);

  const connectingView = projectVoiceStrip(connecting, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 1_500,
    muteHint: 'alt+m',
    animations: false,
  });

  assert.ok(connectingView);
  const connectingLines = renderVoiceStrip(connectingView, 80, 1_500, ansiTheme).map(stripTerminalSequences);
  assert.match(connectingLines[0] ?? '', /voice ◌ connecting/);
  assert.match(connectingLines[1] ?? '', /you ⠤{6}\s+·\s+⠤{6} pi/);
  assert.equal((connectingLines[1] ?? '').includes(DUPLEX_BRIDGE_ACTIVE), false);
});

test('voice strip never overflows across every width 10..120 and degrades gracefully', () => {
  let live = reduceSession(initialSessionState(), { tag: 'start_requested', mode: 'duplex' }, 1_000).state;
  live = reduceSession(live, { tag: 'host_ready' }, 1_050).state;
  live = reduceSession(live, { tag: 'interaction_created', interactionId: 'ix_1' }, 1_100).state;
  const muted = reduceSession(live, { tag: 'toggle_mute' }, 1_200).state;

  let levels = emptyAudioLevels();

  for (let tick = 0; tick < 12; tick += 1) {
    levels = sampleAudioLevels(levels, 0.1 + (tick % 4) * 0.12, 0.4 - (tick % 4) * 0.1);
  }

  const liveView = projectVoiceStrip(live, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 25_000,
    muteHint: 'alt+m',
    animations: true,
  });

  const mutedView = projectVoiceStrip(muted, initialLedgerState(), initialCaptionState(), levels, {
    nowMs: 25_000,
    muteHint: 'alt+m',
    animations: true,
  });

  assert.ok(liveView);
  assert.ok(mutedView);

  for (let width = 10; width <= 120; width += 1) {
    assertLinesFit(renderVoiceStrip(liveView, width, 25_000, ansiTheme), width, 'live-overlap');
    assertLinesFit(renderVoiceStrip(mutedView, width, 25_000, ansiTheme), width, 'muted-speaking');
  }

  // Waveform shrinks first while keeping labels and USD cost around width 24, then drops labels cleanly at width 10.
  const row2At24 = stripTerminalSequences(renderVoiceStrip(liveView, 24, 25_000, ansiTheme)[1] ?? '');
  assert.match(row2At24, /you .{2} ⇄ .{2} pi\s+\$0\.03/);
  assert.equal(row2At24.includes('…'), false);

  const row2At10 = stripTerminalSequences(renderVoiceStrip(liveView, 10, 25_000, ansiTheme)[1] ?? '');
  assert.equal(row2At10.includes('you'), false);
  assert.equal(row2At10.includes('pi'), false);
  assert.equal(row2At10.includes('…'), false);
  assert.equal(row2At10.includes(DUPLEX_BRIDGE_ACTIVE), true);

  const mutedRow2At10 = stripTerminalSequences(renderVoiceStrip(mutedView, 10, 25_000, ansiTheme)[1] ?? '');
  assert.equal(mutedRow2At10.includes('⊘'), true);
  assert.equal(mutedRow2At10.includes('…'), false);
});

test('delegation cards render normal and steered tasks cleanly across widths 10..120', () => {
  const hints = { keyText: () => '', keyHint: () => '' };

  const cards = [
    {
      role: 'custom' as const,
      customType: 'pi-voice.delegation',
      content: 'Update src/core/session.ts and verify tests pass.\nSecond line with emoji 🎙️.',
      display: true,
      details: { taskId: 't1', summary: 'Update session reducer', model: 'gemini-live-duplex-1' },
      timestamp: 0,
    },
    {
      role: 'custom' as const,
      customType: 'pi-voice.delegation',
      content: 'Use bun instead of npm',
      display: true,
      details: { taskId: 't1', summary: 'Steer t1 (v2)', steered: true, model: 'gemini-live-duplex-1' },
      timestamp: 1,
    },
  ];

  for (const card of cards) {
    for (const width of WIDTHS) {
      for (const expanded of [false, true]) {
        const lines = renderDelegation(card, { expanded, outputPad: 1, ...hints }, ansiTheme).render(width);
        assertLinesFit(lines, width, `delegation(expanded=${expanded})`, true);
      }
    }
  }
});

function makeScriptedSettingsUi(keys: string[], editorReply?: string) {
  return {
    overlayKeys: [...keys],
    overlayFrames: [] as string[][],
    notices: [] as Array<{ message: string; level: string }>,
    async custom<A>(factory: Parameters<typeof runScriptedCustom<A>>[0], options?: { overlay?: boolean }) {
      return runScriptedCustom(factory, options, this);
    },
    async editor() { return editorReply; },
    notify(message: string, level = 'info') { this.notices.push({ message, level }); },
  };
}

test('settings panel shows 5 minimal top-level rows, hides Conversation in Live mode, and saves sparsely', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-panel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ halfDuplex: true, vadThreshold: 0.5, voice: 'Aoede' }));

  // Open Advanced -> toggle Google Search -> Esc back -> Save changes.
  const ui = makeScriptedSettingsUi(['x', 'g', '\x1b', 's']);

  const result = await showVoiceSettings(ui, settingsPath, {
    sessionLive: false,
    listDevices: () => undefined,
  });

  assert.equal(result.saved, true);
  assert.equal(result.restart, false);

  const firstFrame = (ui.overlayFrames[0] ?? []).map(stripTerminalSequences).join('\n');
  assert.match(firstFrame, /\[d\] Mode/);
  assert.match(firstFrame, /\[v\] Voice/);
  assert.match(firstFrame, /\[c\] Conversation/);
  assert.match(firstFrame, /\[a\] Audio devices\s+System default/);
  assert.match(firstFrame, /\[p\] Persona/);
  assert.match(firstFrame, /\[x\] Advanced ›/);
  assert.match(firstFrame, /\[s\] Save changes/);

  // Advanced / dead controls are NOT in the top-level menu.
  assert.equal(/\[t\] Thinking level|\[g\] Google Search|\[i\] Duplex idle|Base prompt|Mute shortcut|Speech threshold|Echo guard|Provider/.test(firstFrame), false);

  // Advanced submenu exposes power controls and defaults.
  const allFrames = ui.overlayFrames.map(frame => frame.map(stripTerminalSequences).join('\n'));
  const advancedFrame = allFrames.find(frame => frame.includes('Voice › Advanced')) ?? '';
  assert.match(advancedFrame, /Thinking level\s+Low \[default\]/);
  assert.match(advancedFrame, /Duplex idle auto-stop\s+2 min \[default\]/);
  assert.match(advancedFrame, /Google Search\s+Off/);
  assert.match(advancedFrame, /Base prompt\s+Default peer prompt/);
  assert.match(advancedFrame, /UI & shortcut/);
  assert.match(advancedFrame, /Reset all to defaults/);

  // Modified indicator appears on Save changes after editing.
  assert.ok(allFrames.some(frame => frame.includes('Save changes *') && frame.includes('(modified)')));

  // Sparse persistence: ONLY googleSearch override is stored; legacy keys pruned.
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { googleSearch: true });

  // Switching to Live mode hides Conversation row.
  const liveUi = makeScriptedSettingsUi(['d', '2', '\x1b']);
  await showVoiceSettings(liveUi, settingsPath, { listDevices: () => undefined });
  const liveFrames = liveUi.overlayFrames.map(frame => frame.map(stripTerminalSequences).join('\n'));
  const afterLiveSwitch = liveFrames.find(frame => frame.includes('Live (gemini-live-1')) ?? '';
  assert.ok(afterLiveSwitch.length > 0);
  assert.equal(afterLiveSwitch.includes('[c] Conversation'), false);
});

test('settings panel Audio devices submenu, UI-only live save (no restart), and Reset to defaults', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-panel-sub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ voice: 'Charon', thinkingLevel: 'high', duplexIdleTimeoutMin: 10 }));

  // 1) Audio devices shows "<input> → <output>", opens 2-item submenu, saves device override.
  const audioUi = makeScriptedSettingsUi(['a', 'i', 'S', 'h', 'u', 'r', 'e', '\r', '\x1b', 's']);

  const audioResult = await showVoiceSettings(audioUi, settingsPath, {
    sessionLive: false,
    listDevices: () => ({ inputName: 'Mac Mic', outputName: 'AirPods' }),
  });

  assert.equal(audioResult.saved, true);
  const initialAudioFrame = (audioUi.overlayFrames[0] ?? []).map(stripTerminalSequences).join('\n');
  assert.match(initialAudioFrame, /Audio devices\s+Mac Mic → AirPods/);

  const audioSubmenu = audioUi.overlayFrames
    .map(frame => frame.map(stripTerminalSequences).join('\n'))
    .find(frame => frame.includes('Voice › Audio devices')) ?? '';

  assert.match(audioSubmenu, /\[i\] Input device/);
  assert.match(audioSubmenu, /\[o\] Output device/);
  assert.equal((JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>).inputDevice, 'Shure');

  // 2) Live session: changing only UI flag (Voice strip) saves WITHOUT prompting Restart Voice?.
  const uiOnlyLive = makeScriptedSettingsUi(['x', 'u', 'w', '\x1b', '\x1b', 's']);
  const uiOnlyResult = await showVoiceSettings(uiOnlyLive, settingsPath, { sessionLive: true, listDevices: () => undefined });
  assert.equal(uiOnlyResult.saved, true);
  assert.equal(uiOnlyResult.restart, false);
  const uiOnlyFrames = uiOnlyLive.overlayFrames.map(frame => frame.map(stripTerminalSequences).join('\n'));
  assert.equal(uiOnlyFrames.some(frame => frame.includes('Restart Voice?')), false);

  // 3) Reset all to defaults restores DEFAULT_SETTINGS in draft, prompts Restart Voice? when live, and writes {}.
  const resetUi = makeScriptedSettingsUi(['x', 'r', '\x1b', 's', 'r']);
  const resetResult = await showVoiceSettings(resetUi, settingsPath, { sessionLive: true, listDevices: () => undefined });
  assert.equal(resetResult.saved, true);
  assert.equal(resetResult.restart, true);
  assert.ok(resetUi.overlayFrames.some(frame => frame.map(stripTerminalSequences).join('\n').includes('Restart Voice?')));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {});
});

test('/voice action menu supports 1-key Start Duplex, Start Live, Settings, and active mode switching', async () => {
  // Idle with default duplex: [s] Start Duplex (default), [l] Start Live, [g] Settings.
  const idleDuplexUi = makeScriptedSettingsUi(['l']);
  const pickedLive = await showVoiceMenu(idleDuplexUi, { active: false, muted: false, mode: 'duplex' });
  assert.equal(pickedLive, 'start live');
  const idleFrame = (idleDuplexUi.overlayFrames[0] ?? []).map(stripTerminalSequences).join('\n');
  assert.match(idleFrame, /\[s\] Start Duplex \(default\)/);
  assert.match(idleFrame, /\[l\] Start Live/);
  assert.match(idleFrame, /\[g\] Settings/);

  const idleStartDuplexUi = makeScriptedSettingsUi(['s']);
  assert.equal(await showVoiceMenu(idleStartDuplexUi, { active: false, muted: false, mode: 'duplex' }), 'start duplex');

  const idleSettingsUi = makeScriptedSettingsUi(['g']);
  assert.equal(await showVoiceMenu(idleSettingsUi, { active: false, muted: false, mode: 'live' }), 'settings');

  // Active on duplex: [m] Mute, [w] Switch to Live, [g] Settings, [x] Stop.
  const activeDuplexUi = makeScriptedSettingsUi(['w']);
  const switchToLive = await showVoiceMenu(activeDuplexUi, { active: true, muted: false, mode: 'duplex', status: 'duplex · live' });
  assert.equal(switchToLive, 'start live');
  const activeDuplexFrame = (activeDuplexUi.overlayFrames[0] ?? []).map(stripTerminalSequences).join('\n');
  assert.match(activeDuplexFrame, /\[m\] Mute/);
  assert.match(activeDuplexFrame, /\[w\] Switch to Live/);
  assert.match(activeDuplexFrame, /\[g\] Settings/);
  assert.match(activeDuplexFrame, /\[x\] Stop/);

  // Active on live (muted): [m] Unmute, [w] Switch to Duplex, [g] Settings, [x] Stop.
  const activeLiveUi = makeScriptedSettingsUi(['w']);
  const switchToDuplex = await showVoiceMenu(activeLiveUi, { active: true, muted: true, mode: 'live', status: 'live · muted' });
  assert.equal(switchToDuplex, 'start duplex');
  const activeLiveFrame = (activeLiveUi.overlayFrames[0] ?? []).map(stripTerminalSequences).join('\n');
  assert.match(activeLiveFrame, /\[m\] Unmute/);
  assert.match(activeLiveFrame, /\[w\] Switch to Duplex/);
});

test('inlineText and renderVoiceStrip reject and strip C1 controls (0x9b CSI, 0x80..0x9f) and Unicode whitespace', () => {
  // 8-bit C1 CSI sequences and standalone C1 controls are stripped cleanly.
  assert.equal(inlineText('hello\u009b31m world\u009b0m'), 'hello world');
  assert.equal(inlineText('\u009b2Jclear\u009b1;32mscreen'), 'clearscreen');
  assert.equal(inlineText('lone\u009b'), 'lone');
  assert.equal(inlineText('a\u0080\u0081\u0084\u0090\u009d\u009fb'), 'ab');
  assert.equal(inlineText('line1\u0085line2'), 'line1 line2');

  // Non-ASCII Unicode whitespace (NBSP, LS, PS, en/em/ideographic spaces, BOM) is normalized & trimmed.
  assert.equal(inlineText('\u00a0hello\u00a0world\u00a0'), 'hello world');
  assert.equal(inlineText('first\u2028second\u2029third'), 'first second third');
  assert.equal(inlineText('\ufeffalpha\u2003\u200a\u202f\u205f\u3000beta\u1680'), 'alpha beta');

  // Clean strings containing normal non-ASCII punctuation still pass through untouched.
  assert.equal(inlineText('1m 42s · $0.15'), '1m 42s · $0.15');

  // End-to-end through renderVoiceStrip across activity, pill, warning, and captions.
  const view = {
    phase: 'live' as const,
    modeLabel: 'duplex',
    activity: 'listening\u009b31m\u2028now',
    taskPill: '\u00a0Fix\u009b2J\u2029build\u0080',
    warning: '\ufeffClock\u009b33mdrift\u2028detected\u009f',
    costReadout: '1m\u00a000s · $0.09',
    usdReadout: '$0.09',
    micLive: true,
    micMuted: false,
    micHistory: emptyAudioLevels().micHistory,
    speakerHistory: emptyAudioLevels().speakerHistory,
    captions: [
      { source: 'user' as const, text: 'Hello\u009b31m\u2028world\u00a0from\u2029user\u0080\u009f', interim: false },
      { source: 'model' as const, text: '\u00a0Reply\u0085with\u3000clean\u009b0m spaces\ufeff', interim: false },
    ],
    muteHint: 'alt+m',
    animations: false,
    startedAtMs: 1_000,
  };

  const rendered = renderVoiceStrip(view, 100, 2_000, ansiTheme);
  const plain = rendered.map(stripTerminalSequences);

  assert.equal(plain.length, 5);
  assert.match(plain[0] ?? '', /listening now/);
  assert.match(plain[0] ?? '', /\[Fix build\]/);
  assert.match(plain[2] ?? '', /⚠ Clockdrift detected/);
  assert.match(plain[3] ?? '', /You: Hello world from user/);
  assert.match(plain[4] ?? '', /Voice: Reply with clean spaces/);

  for (const line of plain) {
    for (let i = 0; i < line.length; i += 1) {
      const code = line.charCodeAt(i);
      assert.equal(code >= 0x80 && code <= 0x9f, false, `unexpected C1 control 0x${code.toString(16)} in ${JSON.stringify(line)}`);
      assert.equal(code === 0x00a0 || code === 0x2028 || code === 0x2029 || code === 0x3000 || code === 0xfeff, false);
    }
  }

  for (const width of WIDTHS) {
    assertLinesFit(renderVoiceStrip(view, width, 2_000, ansiTheme), width, 'c1-and-unicode-ws');
  }
});
