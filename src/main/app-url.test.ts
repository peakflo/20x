import { describe, expect, it } from 'vitest'
import { isAppUrl, isPermissionAllowed } from './app-url'

describe('isAppUrl', () => {
  const dev = { devServerUrl: 'http://localhost:5173' }
  it('allows only the exact dev origin', () => {
    expect(isAppUrl('http://localhost:5173/index.html', dev)).toBe(true)
    expect(isAppUrl('http://localhost:20620/', dev)).toBe(false)
    expect(isAppUrl('http://localhost:5173.evil.com/', dev)).toBe(false)
    expect(isAppUrl('http://localhost:5173@evil.com/', dev)).toBe(false)
    expect(isAppUrl('file:///etc/passwd', dev)).toBe(false)
  })
  const prod = { rendererDirFileUrl: 'file:///Applications/20x.app/renderer' }
  it('allows only files inside the renderer directory when packaged', () => {
    expect(isAppUrl('file:///Applications/20x.app/renderer/index.html', prod)).toBe(true)
    expect(isAppUrl('file:///Applications/20x.app/renderer-evil/index.html', prod)).toBe(false)
    expect(isAppUrl('file:///tmp/x.html', prod)).toBe(false)
    expect(isAppUrl('http://localhost:3000/', prod)).toBe(false)
    expect(isAppUrl('not a url', prod)).toBe(false)
  })
})

describe('isPermissionAllowed', () => {
  it('denies powerful permissions to embedded content', () => {
    expect(isPermissionAllowed('geolocation', false)).toBe(false)
    expect(isPermissionAllowed('clipboard-read', false)).toBe(false)
    expect(isPermissionAllowed('midi', false)).toBe(false)
    expect(isPermissionAllowed('clipboard-sanitized-write', false)).toBe(true)
  })
  it('lets the app window use clipboard and notifications only', () => {
    expect(isPermissionAllowed('notifications', true)).toBe(true)
    expect(isPermissionAllowed('geolocation', true)).toBe(false)
  })
})
