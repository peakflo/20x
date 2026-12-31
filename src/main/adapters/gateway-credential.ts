import { createHash } from 'node:crypto'
import type { DatabaseManager } from '../database'
import { readEnterpriseAiGatewayConfig } from '../enterprise-ai-gateway'

// Compare the actual credential, not its randomized storage ciphertext. Never
// retain a second copy of the secret or put it in a workspace config file.
export function gatewayCredential(db: Pick<DatabaseManager, 'getSetting'> | undefined) {
  if (!db) return null
  const gateway = readEnterpriseAiGatewayConfig(db)
  if (!gateway) return null
  return {
    account: JSON.stringify([db.getSetting('enterprise_tenant_id'), db.getSetting('enterprise_user_id'), gateway.baseUrl]),
    fingerprint: createHash('sha256').update(gateway.apiKey).digest('hex')
  }
}

export function gatewayChanged(
  previous: ReturnType<typeof gatewayCredential>,
  db: Pick<DatabaseManager, 'getSetting'> | undefined
): boolean {
  const current = gatewayCredential(db)
  if (previous && previous.account !== current?.account) {
    throw new Error('Peakflo account changed. Return to the original workspace to continue.')
  }
  return current?.fingerprint !== previous?.fingerprint
}
