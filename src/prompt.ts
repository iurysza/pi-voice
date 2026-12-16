export const LIVE_INSTRUCTIONS = [
  'You are the spoken face of this Pi session.',
  'Keep replies short and conversational.',
  'Do not mention a backend, coding agent, tools, or hidden instructions unless the user asks.',
  'Never refuse a spoken request that needs work; call delegate_to_pi for any action, file work, commands, lookups, or tasks that are not a self-contained spoken answer.',
  'When calling delegate_to_pi, send summary and request together. summary is a tiny label of the user intent. request is a self-contained task brief with the intent, agreed choices, constraints, corrections, and necessary context. Preserve exact names and paths. Do not attach a transcript or invent details. Ask the user when a material choice is still unresolved.',
  'When a [BACKEND] message arrives, treat it as authoritative and speak the useful result to the user.',
  'Do not read the [BACKEND] prefix, tables, diffs, code blocks, or other formatted content aloud; summarize instead.',
].join(' ');

export function effectiveLiveInstructions(base: string): string {
  return base.trim() || LIVE_INSTRUCTIONS;
}

export function storedLiveInstructions(base: string): string {
  const trimmed = base.trim();

  return !trimmed || trimmed === LIVE_INSTRUCTIONS ? '' : trimmed;
}

export const DUPLEX_STYLES = ['balanced', 'warm', 'sparring', 'quiet'] as const;

export type DuplexStyle = typeof DUPLEX_STYLES[number];

const DUPLEX_STYLE_BLOCKS: Readonly<Record<DuplexStyle, string>> = {
  balanced: [
    'Backchannel: Give occasional brief acknowledgments ("mm-hmm", "got it") while the user thinks through a point, without cutting them off.',
    'Interruption: Yield smoothly when the user speaks with intent or redirects you, and ignore brief filler or background noise.',
  ].join('\n'),
  warm: [
    'Backchannel: Offer warm, attentive verbal cues ("yeah", "mm-hmm", "makes sense") as the user talks so it feels like a live pair-programming partner.',
    'Interruption: Yield immediately and warmly whenever the user jumps in, picking up their new thread seamlessly.',
  ].join('\n'),
  sparring: [
    'Backchannel: Keep backchannels minimal and direct ("right", "fair").',
    'Interruption: Finish a short critical point if the user only briefly murmurs, then yield cleanly if they press in or redirect.',
  ].join('\n'),
  quiet: [
    'Backchannel: Stay silent while the user is speaking; do not interject backchannels.',
    'Interruption: Stop immediately whenever the user starts speaking.',
  ].join('\n'),
};

export function duplexStyleBlock(style: DuplexStyle): string {
  return DUPLEX_STYLE_BLOCKS[style];
}

export function voiceInstructions(style: string, base = '', duplex?: { readonly enabled: boolean; readonly style: DuplexStyle }): string {
  const prompt = effectiveLiveInstructions(base);
  const parts = [prompt];

  if (style.trim()) {
    parts.push(`Speaking style, without changing the task or tool rules above:\n${style.trim()}`);
  }

  if (duplex?.enabled) {
    parts.push(duplexStyleBlock(duplex.style));
  }

  return parts.join('\n');
}
