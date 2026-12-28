import { describe, it, expect } from 'vitest'
import { CLAUDE_MODELS, ClaudeModel, CODEX_MODELS, CodexModel } from './index'

describe('CLAUDE_MODELS', () => {
  it('lists the latest Claude models first in preferred order', () => {
    expect(CLAUDE_MODELS.slice(0, 9)).toEqual([
      { id: ClaudeModel.FABLE_5_2, name: 'Claude Fable 5.2' },
      { id: ClaudeModel.FABLE_5_1, name: 'Claude Fable 5.1' },
      { id: ClaudeModel.FABLE_5, name: 'Claude Fable 5' },
      { id: ClaudeModel.OPUS_5_6, name: 'Claude Opus 5.6' },
      { id: ClaudeModel.OPUS_5_5, name: 'Claude Opus 5.5' },
      { id: ClaudeModel.OPUS_5, name: 'Claude Opus 5' },
      { id: ClaudeModel.SONNET_5_6, name: 'Claude Sonnet 5.6' },
      { id: ClaudeModel.SONNET_5_5, name: 'Claude Sonnet 5.5' },
      { id: ClaudeModel.SONNET_5, name: 'Claude Sonnet 5' }
    ])
  })

  it('defaults new agents to Claude Fable 5.2', () => {
    expect(CLAUDE_MODELS[0].id).toBe('claude-fable-5-2')
  })

  it('uses the exact API ids for Claude Opus 5.6 and Sonnet 5.6', () => {
    expect(ClaudeModel.OPUS_5_6).toBe('claude-opus-5-6')
    expect(ClaudeModel.SONNET_5_6).toBe('claude-sonnet-5-6')
  })

  it('includes Claude Haiku 5.5', () => {
    expect(CLAUDE_MODELS.some((model) => model.id === ClaudeModel.HAIKU_5_5)).toBe(true)
  })

  it('omits retired Claude models', () => {
    const ids = CLAUDE_MODELS.map((model) => String(model.id))
    // Retired on the Anthropic API: Sonnet 4.5, Sonnet 3.7 and both 3.5 Sonnets.
    expect(ids).not.toContain('claude-sonnet-4-5')
    expect(ids).not.toContain('claude-3-7-sonnet-20250219')
    expect(ids).not.toContain('claude-3-5-sonnet-20241022')
    expect(ids).not.toContain('claude-3-5-sonnet-20240620')
  })
})

describe('CODEX_MODELS', () => {
  it('lists GPT-6.3 Astra first as the recommended model', () => {
    expect(CODEX_MODELS[0]).toEqual({
      id: CodexModel.GPT_6_3_ASTRA,
      name: 'GPT-6.3 Astra (Recommended)'
    })
  })

  it('lists the supported Codex models in preferred order', () => {
    expect(CODEX_MODELS).toEqual([
      { id: CodexModel.GPT_6_3_ASTRA, name: 'GPT-6.3 Astra (Recommended)' },
      { id: CodexModel.GPT_6_2_ASTRA, name: 'GPT-6.2 Astra' },
      { id: CodexModel.GPT_6_2_SOL, name: 'GPT-6.2 Sol' },
      { id: CodexModel.GPT_6_ASTRA, name: 'GPT-6 Astra' },
      { id: CodexModel.GPT_6_1_SOL, name: 'GPT-6.1 Sol' },
      { id: CodexModel.GPT_6_1_TERRA, name: 'GPT-6.1 Terra' },
      { id: CodexModel.GPT_6_SOL, name: 'GPT-6 Sol' },
      { id: CodexModel.GPT_6_LUNA, name: 'GPT-6 Luna' },
      { id: CodexModel.GPT_5_6_SOL, name: 'GPT-5.6 Sol' },
      { id: CodexModel.GPT_5_6_TERRA, name: 'GPT-5.6 Terra' },
      { id: CodexModel.GPT_5_6_LUNA, name: 'GPT-5.6 Luna' },
      { id: CodexModel.GPT_5_5, name: 'GPT-5.5' },
      { id: CodexModel.GPT_5_4, name: 'GPT-5.4' },
      { id: CodexModel.GPT_5_4_MINI, name: 'GPT-5.4 Mini' }
    ])
  })

  it('does not include unsupported GPT-5.4 Codex model', () => {
    expect(CODEX_MODELS.some((model) => model.name.includes('GPT-5.4 Codex'))).toBe(false)
  })

  it('omits the retired GPT-5.3 Codex Spark model', () => {
    expect(CODEX_MODELS.some((model) => String(model.id) === 'gpt-5.3-codex-spark')).toBe(false)
  })
})
