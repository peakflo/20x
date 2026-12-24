import { describe, expect, it } from 'vitest'
import { supportsUltrafast, ULTRAFAST_MODELS } from './ultrafast'

describe('supportsUltrafast', () => {
  it('accepts only supported models for each harness', () => {
    expect(supportsUltrafast('claude-code', 'claude-fable-5-2')).toBe(true)
    expect(supportsUltrafast('claude-code', 'claude-opus-5-5')).toBe(true)
    expect(supportsUltrafast('claude-code', 'claude-opus-5')).toBe(true)
    // Fast mode was removed from Opus 4.8 on 2026-11-30; the API rejects it.
    expect(supportsUltrafast('claude-code', 'claude-opus-4-8')).toBe(false)
    // Fast mode is not generally available for Opus 5.6 on the Anthropic API.
    expect(supportsUltrafast('claude-code', 'claude-opus-5-6')).toBe(false)
    expect(supportsUltrafast('claude-code', 'claude-sonnet-5-5')).toBe(false)
    expect(supportsUltrafast('codex', 'gpt-6-astra')).toBe(true)
    expect(supportsUltrafast('codex', 'gpt-6.1-sol')).toBe(true)
    expect(supportsUltrafast('codex', 'gpt-6-luna')).toBe(false)
    expect(supportsUltrafast('codex', 'gpt-5.3-codex-spark')).toBe(false)
    expect(supportsUltrafast('opencode', 'gpt-6-astra')).toBe(false)
  })

  it('returns false when the harness or model is missing', () => {
    expect(supportsUltrafast(undefined, 'claude-opus-5-5')).toBe(false)
    expect(supportsUltrafast('claude-code', undefined)).toBe(false)
    expect(supportsUltrafast('claude-code', '')).toBe(false)
  })

  it('exposes the same model list that the gate uses', () => {
    expect(ULTRAFAST_MODELS['claude-code']).toEqual([
      'claude-fable-5-2',
      'claude-opus-5-5',
      'claude-opus-5'
    ])
    expect(ULTRAFAST_MODELS.codex).toEqual(['gpt-6-astra', 'gpt-6.1-sol'])
  })
})
