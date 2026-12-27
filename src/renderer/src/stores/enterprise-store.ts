import { create } from 'zustand'
import { enterpriseApi } from '@/lib/ipc-client'

interface EnterpriseTenant {
  id: string
  name: string
}

interface EnterpriseCompany {
  id: string
  name: string
  isPrimary: boolean
}

export interface EnterpriseSyncStats {
  agents: { created: number; updated: number }
  skills: { created: number; updated: number; pushed: number }
  mcpServers: { created: number; updated: number }
  taskSources: { created: number; updated: number }
  errors: string[]
}

interface EnterpriseState {
  // Auth state
  isAuthenticated: boolean
  isLoading: boolean
  isSyncing: boolean
  error: string | null

  // User info
  userEmail: string | null
  userId: string | null
  currentTenant: EnterpriseTenant | null
  availableTenants: EnterpriseCompany[] | null

  // Sync stats
  lastSyncStats: EnterpriseSyncStats | null
  lastSyncMs: number | null

  // Actions
  login: (email: string, password: string) => Promise<void>
  signupInBrowser: (mode?: 'register' | 'login') => Promise<void>
  selectTenant: (tenantId: string) => Promise<void>
  switchOrg: () => Promise<void>
  logout: () => Promise<void>
  loadSession: () => Promise<void>
  clearError: () => void
  setSyncing: (syncing: boolean) => void
  setSyncResult: (stats: EnterpriseSyncStats | null, syncMs: number | null) => void
}

export const useEnterpriseStore = create<EnterpriseState>((set) => ({
  isAuthenticated: false,
  isLoading: false,
  isSyncing: false,
  error: null,
  userEmail: null,
  userId: null,
  currentTenant: null,
  availableTenants: null,
  lastSyncStats: null,
  lastSyncMs: null,

  login: async (email: string, password: string) => {
    set({ isLoading: true, error: null })
    try {
      const result = await enterpriseApi.login(email, password)
      set({
        isLoading: false,
        userEmail: result.email,
        userId: result.userId,
        availableTenants: result.companies,
        // If user has exactly one company, auto-select it
        // Otherwise show the tenant selection UI
        isAuthenticated: false
      })

      // Auto-select if only one company
      if (result.companies.length === 1) {
        const tenant = result.companies[0]
        set({ isLoading: true })
        try {
          const tenantResult = await enterpriseApi.selectTenant(tenant.id)
          if (tenantResult.status !== 'ok') {
            set({ isLoading: false, error: tenantResult.message })
            return
          }
          // Show "Connected" immediately — sync runs in background
          set({
            isLoading: false,
            isAuthenticated: true,
            isSyncing: true,
            currentTenant: { id: tenant.id, name: tenant.name },
            availableTenants: result.companies
          })
          if (tenantResult.warnings?.length) {
            for (const w of tenantResult.warnings) {
              console.warn('[enterprise]', w)
            }
          }
        } catch (err) {
          set({
            isLoading: false,
            error: err instanceof Error ? err.message : 'Failed to select organization'
          })
        }
      }
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : 'Sign in failed'
      })
    }
  },

  signupInBrowser: async (mode: 'register' | 'login' = 'register') => {
    set({ isLoading: true, error: null })
    try {
      const result = await enterpriseApi.signupInBrowser(mode)
      set({
        isLoading: false,
        userEmail: result.email,
        userId: result.userId,
        availableTenants: result.companies,
        isAuthenticated: false
      })

      // Auto-select if only one company
      if (result.companies.length === 1) {
        const tenant = result.companies[0]
        set({ isLoading: true })
        try {
          const tenantResult = await enterpriseApi.selectTenant(tenant.id)
          if (tenantResult.status !== 'ok') {
            set({ isLoading: false, error: tenantResult.message })
            return
          }
          set({
            isLoading: false,
            isAuthenticated: true,
            isSyncing: true,
            currentTenant: { id: tenant.id, name: tenant.name },
            availableTenants: result.companies
          })
          if (tenantResult.warnings?.length) {
            for (const w of tenantResult.warnings) {
              console.warn('[enterprise]', w)
            }
          }
        } catch (err) {
          set({
            isLoading: false,
            error: err instanceof Error ? err.message : 'Failed to select organization'
          })
        }
      }
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : 'Browser sign up failed'
      })
    }
  },

  selectTenant: async (tenantId: string) => {
    set({ isLoading: true, error: null })
    try {
      const result = await enterpriseApi.selectTenant(tenantId)
      if (result.status !== 'ok') {
        set({ isLoading: false, error: result.message })
        return
      }
      // Show "Connected" immediately — sync runs in background.
      // Clear availableTenants and error so the modal reflects the connected
      // state (and doesn't re-render the org picker) on success.
      set({
        isLoading: false,
        isAuthenticated: true,
        isSyncing: true,
        currentTenant: result.tenant,
        availableTenants: null,
        error: null
      })
      // Surface non-fatal warnings (e.g. AI gateway key fetch failure)
      if (result.warnings?.length) {
        for (const w of result.warnings) {
          console.warn('[enterprise]', w)
        }
      }
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : 'Failed to select organization'
      })
    }
  },

  switchOrg: async () => {
    set({ isLoading: true, error: null })
    try {
      const companies = await enterpriseApi.listCompanies()
      // Populate availableTenants to trigger the tenant selection UI in the modal.
      // Keep isAuthenticated and currentTenant so the settings page still shows "Connected".
      set({
        isLoading: false,
        availableTenants: companies
      })
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : 'Failed to fetch organizations'
      })
    }
  },

  logout: async () => {
    set({ isLoading: true, error: null })
    try {
      await enterpriseApi.logout()
    } catch {
      // Ignore errors — we clear state regardless
    }
    set({
      isLoading: false,
      isAuthenticated: false,
      isSyncing: false,
      userEmail: null,
      userId: null,
      currentTenant: null,
      availableTenants: null,
      error: null,
      lastSyncStats: null,
      lastSyncMs: null
    })
  },

  loadSession: async () => {
    set({ isLoading: true })
    try {
      const session = await enterpriseApi.getSession()
      set({
        isLoading: false,
        isAuthenticated: session.isAuthenticated,
        userEmail: session.userEmail,
        userId: session.userId,
        currentTenant: session.currentTenant
      })
    } catch {
      set({
        isLoading: false,
        isAuthenticated: false,
        userEmail: null,
        userId: null,
        currentTenant: null
      })
    }
  },

  clearError: () => set({ error: null }),

  setSyncing: (syncing: boolean) => set({ isSyncing: syncing }),

  setSyncResult: (stats: EnterpriseSyncStats | null, syncMs: number | null) =>
    set({ lastSyncStats: stats, lastSyncMs: syncMs })
}))
