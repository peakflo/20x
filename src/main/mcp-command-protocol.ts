/** IPC only: command credentials and MCP messages never go on worker argv. */
export interface McpCommandSpec {
  command: string
  args: string[]
  cwd: string
  redactions?: string[]
  env: NodeJS.ProcessEnv
}

export type McpCommandHostMessage =
  | { kind: 'start'; key: string; spec: McpCommandSpec }
  | { kind: 'send'; key: string; message: unknown }
  | { kind: 'stop'; key: string }

export type McpCommandWorkerMessage =
  | { kind: 'started'; key: string; pid: number }
  | { kind: 'message'; key: string; message: unknown }
  | { kind: 'closed'; key: string; diagnostic?: string }
  | { kind: 'error'; key: string }
