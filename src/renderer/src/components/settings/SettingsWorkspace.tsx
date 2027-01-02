import { useEffect } from 'react'
import { Settings, Users, Server, Workflow, Wrench, KeyRound, Building2, Monitor, Puzzle, Cable, Mic, Gauge, Terminal, X, Palette, FlaskConical } from 'lucide-react'
import * as Tabs from '@radix-ui/react-tabs'
import { useUIStore } from '@/stores/ui-store'
import { SettingsTab } from '@/types'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/Button'
import { GeneralSettings } from './tabs/GeneralSettings'
import { AppearanceSettings } from './tabs/AppearanceSettings'
import { AgentsSettings } from './tabs/AgentsSettings'
import { HarnessesTab } from './tabs/HarnessesTab'
import { ToolsMcpSettings } from './tabs/ToolsMcpSettings'
import { SecretsSettings } from './tabs/SecretsSettings'
import { VoiceSettings } from './tabs/VoiceSettings'
import { IntegrationsSettings } from './tabs/IntegrationsSettings'
import { EnterpriseSettings } from './tabs/EnterpriseSettings'
import { MachinesSettings } from './tabs/MachinesSettings'
import { useEnterpriseStore } from '@/stores/enterprise-store'
import { AdvancedSettings } from './tabs/AdvancedSettings'
import { ConnectorsSettings } from './tabs/ConnectorsSettings'
import { PluginsSettings } from './tabs/PluginsSettings'
import { UsageSettings } from './tabs/UsageSettings'
import { LabsSettings } from './tabs/LabsSettings'

const ICON_MAP = {
  Settings,
  Palette,
  Users,
  Server,
  KeyRound,
  Mic,
  Workflow,
  Cable,
  Building2,
  Monitor,
  Puzzle,
  Gauge,
  FlaskConical,
  Wrench,
  Terminal
} as const

export function SettingsWorkspace() {
  const { settingsTab, setSettingsTab, closeModal } = useUIStore()
  const isEnterpriseAuthenticated = useEnterpriseStore((s) => s.isAuthenticated)
  // Signing out while on Machines would leave an empty page.
  useEffect(() => {
    if (!isEnterpriseAuthenticated && settingsTab === SettingsTab.MACHINES) setSettingsTab(SettingsTab.ENTERPRISE)
  }, [isEnterpriseAuthenticated, settingsTab, setSettingsTab])

  const tabs = [
    { value: SettingsTab.GENERAL, label: 'General', iconName: 'Settings' },
    { value: SettingsTab.APPEARANCE, label: 'Appearance', iconName: 'Palette' },
    { value: SettingsTab.AGENTS, label: 'Agents', iconName: 'Users' },
    { value: SettingsTab.HARNESSES, label: 'Harnesses', iconName: 'Terminal' },
    { value: SettingsTab.TOOLS_MCP, label: 'Tools & MCP', iconName: 'Server' },
    { value: SettingsTab.SECRETS, label: 'Secrets', iconName: 'KeyRound' },
    { value: SettingsTab.VOICE, label: 'Voice', iconName: 'Mic' },
    { value: SettingsTab.INTEGRATIONS, label: 'Task sources', iconName: 'Workflow' },
    { value: SettingsTab.CONNECTORS, label: 'Connectors', iconName: 'Cable' },
    { value: SettingsTab.ENTERPRISE, label: 'Enterprise', iconName: 'Building2' },
    { value: SettingsTab.MACHINES, label: 'Machines', iconName: 'Monitor' },
    { value: SettingsTab.PLUGINS, label: 'Plugins', iconName: 'Puzzle' },
    { value: SettingsTab.USAGE, label: 'Usage', iconName: 'Gauge' },
    { value: SettingsTab.LABS, label: 'Labs', iconName: 'FlaskConical' },
    { value: SettingsTab.ADVANCED, label: 'Advanced', iconName: 'Wrench' }
  ] as const
  // Machines are managed in Spaces: the tab exists only when signed in to enterprise.
  const visibleTabs = tabs.filter((tab) => tab.value !== SettingsTab.MACHINES || isEnterpriseAuthenticated)

  return (
    <div className="h-full flex flex-col min-h-0">
      {/* Header */}
      <div className="shrink-0 px-6 py-4 glass-bar border-b flex items-start justify-between">
        <div>
          <h1 className="text-lg font-semibold text-foreground">Settings</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Manage your application preferences and integrations
          </p>
        </div>
        <Button variant="ghost" size="icon" onClick={closeModal} title="Close settings">
          <X className="h-4 w-4" />
        </Button>
      </div>

      {/* Settings Content */}
      <Tabs.Root
        value={settingsTab}
        onValueChange={(value) => setSettingsTab(value as typeof settingsTab)}
        className="flex-1 flex min-h-0"
        orientation="vertical"
      >
        {/* Left Navigation Sidebar */}
        <Tabs.List
          aria-label="Settings sections"
          className="glass-panel m-3 mr-0 w-60 shrink-0 self-stretch overflow-y-auto rounded-2xl border border-border/60 p-2 shadow-sm"
        >
          {visibleTabs.map(({ value, label, iconName }) => {
            const Icon = ICON_MAP[iconName as keyof typeof ICON_MAP]
            return (
              <Tabs.Trigger
                key={value}
                value={value}
                className={cn(
                  'w-full flex items-center gap-3 px-3 py-2 text-sm font-medium rounded-lg transition-colors',
                  'hover:bg-accent/70 hover:text-foreground',
                  'data-[state=active]:bg-accent data-[state=active]:text-foreground',
                  'data-[state=inactive]:text-foreground/70',
                  'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring'
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{label}</span>
              </Tabs.Trigger>
            )
          })}
        </Tabs.List>

        {/* Right Content Area */}
        <div className="flex-1 overflow-y-auto min-h-0">
          <div className="max-w-4xl mx-auto px-6 py-6">
            <Tabs.Content value={SettingsTab.GENERAL} className="focus-visible:outline-none space-y-6">
              <GeneralSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.APPEARANCE} className="focus-visible:outline-none space-y-6">
              <AppearanceSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.AGENTS} className="focus-visible:outline-none space-y-6">
              <AgentsSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.HARNESSES} className="focus-visible:outline-none space-y-6">
              <HarnessesTab />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.TOOLS_MCP} className="focus-visible:outline-none space-y-6">
              <ToolsMcpSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.SECRETS} className="focus-visible:outline-none space-y-6">
              <SecretsSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.VOICE} className="focus-visible:outline-none space-y-6">
              <VoiceSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.INTEGRATIONS} className="focus-visible:outline-none space-y-6">
              <IntegrationsSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.CONNECTORS} className="focus-visible:outline-none space-y-6">
              <ConnectorsSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.ENTERPRISE} className="focus-visible:outline-none space-y-6">
              <EnterpriseSettings />
            </Tabs.Content>

            {isEnterpriseAuthenticated && (
              <Tabs.Content value={SettingsTab.MACHINES} className="focus-visible:outline-none space-y-6">
                <MachinesSettings />
              </Tabs.Content>
            )}

            <Tabs.Content value={SettingsTab.PLUGINS} className="focus-visible:outline-none space-y-6">
              <PluginsSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.USAGE} className="focus-visible:outline-none space-y-6">
              <UsageSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.LABS} className="focus-visible:outline-none space-y-6">
              <LabsSettings />
            </Tabs.Content>

            <Tabs.Content value={SettingsTab.ADVANCED} className="focus-visible:outline-none space-y-6">
              <AdvancedSettings />
            </Tabs.Content>
          </div>
        </div>
      </Tabs.Root>
    </div>
  )
}
