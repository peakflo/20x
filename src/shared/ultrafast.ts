export type SpeedMode = 'ultrafast'

/**
 * Models that advertise a faster inference tier, per harness. Single source of
 * truth for both the gate below and the agent form's hint text, so the copy
 * cannot drift from the control it describes.
 */
export const ULTRAFAST_MODELS: Record<string, readonly string[]> = {
  // Claude fast mode: Fable 5.2, Opus 5.5 and Opus 5 (research preview). Fast
  // mode was removed from Opus 4.8 on 2026-11-30 and is not generally available
  // for Opus 5.6.
  'claude-code': ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-5'],
  // Codex ultrafast service tier.
  codex: ['gpt-6-astra', 'gpt-6.1-sol']
}

/** Only models advertised for the faster inference tiers can opt in. */
export function supportsUltrafast(harness: string | undefined, model: string | undefined): boolean {
  if (!harness || !model) return false
  return (ULTRAFAST_MODELS[harness] ?? []).includes(model)
}
