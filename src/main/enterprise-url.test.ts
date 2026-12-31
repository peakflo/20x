import { describe, expect, it } from 'vitest'
import { isEnterpriseApiUrl } from './enterprise-url'

const api = 'https://api.example.com'
describe('isEnterpriseApiUrl', () => {
  it('accepts the API and paths beneath it', () => {
    expect(isEnterpriseApiUrl('https://api.example.com/mcp/dev', api)).toBe(true)
    expect(isEnterpriseApiUrl('https://api.example.com', api)).toBe(true)
  })
  it('rejects look-alike hosts, userinfo tricks and other schemes/ports', () => {
    expect(isEnterpriseApiUrl('https://api.example.com.evil.net/x', api)).toBe(false)
    expect(isEnterpriseApiUrl('https://api.example.com@evil.net/x', api)).toBe(false)
    expect(isEnterpriseApiUrl('http://api.example.com/x', api)).toBe(false)
    expect(isEnterpriseApiUrl('https://api.example.com:8443/x', api)).toBe(false)
    expect(isEnterpriseApiUrl('not a url', api)).toBe(false)
    expect(isEnterpriseApiUrl('https://api.example.com/x', '')).toBe(false)
  })
  it('respects a path prefix boundary', () => {
    expect(isEnterpriseApiUrl('https://h.com/v1/x', 'https://h.com/v1')).toBe(true)
    expect(isEnterpriseApiUrl('https://h.com/v10/x', 'https://h.com/v1')).toBe(false)
  })
})
