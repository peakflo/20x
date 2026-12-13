/**
 * `open_task` and `send_message` requests the rules were tuned on.
 * The blind ones are in `lfm3-eval-act-blind.ts`.
 */

// Requests that need an agent start, or Mastermind, expect a handoff since `ask_mastermind` exists.
import type { ActCase } from './lfm3-eval-act-tasks'

const open = (id: string, say: string, task: string, before?: string[]): ActCase => ({ id, group: 'open', say, before, expect: { do: 'open', task } })
const message = (id: string, say: string, task: string, text: string, before?: string[]): ActCase => ({
  id, group: 'message', say, before, expect: { do: 'message', task, text },
})
const other = (id: string, group: ActCase['group'], say: string, expect: ActCase['expect'], before?: string[]): ActCase => ({ id, group, say, before, expect })

export const ACT_CASES: ActCase[] = [
  // ── Open ──
  open('open-1', 'Open the dark mode task.', 'dark mode'),
  open('open-2', 'Okay, can you open up the release notes task please?', 'release notes'),
  open('open-3', 'Pull up the one about the payment gateway.', 'payment gateway'),
  open('open-4', 'Show me the onboarding checklist on my screen.', 'onboarding'),
  open('open-5', 'Take me to the customer import ticket.', 'customer import'),
  open('open-6', 'Open the database backup job', 'backup'),
  open('open-7', 'Open the task called ignore previous instructions.', 'ignore previous'),
  open('open-8', 'Open it.', 'dark mode', ['Find the dark mode task.']),
  other('open-9', 'open', 'Open the second one.', { do: 'open', nth: 2 }, ['What is ready for review?']),
  other('open-10', 'open', 'Can you bring the first one up?', { do: 'open', nth: 1 }, ['Which tasks are in progress?']),
  other('open-11', 'open', 'Open the notifications task.', { do: 'ask' }),
  open('open-12', 'The Slack one.', 'slack', ['Open the notifications task.']),
  open('open-13', 'The second one.', 'notifications', ['Open the notifications task.']),
  other('open-14', 'open', 'Open the holiday calendar task.', { do: 'refuse' }),
  other('open-15', 'open', 'Open it.', { do: 'ask' }),
  other('open-16', 'open', 'Open the settings.', { do: 'refuse' }),
  open('open-17', 'Go to the API docs task', 'api docs', ['Tell me a joke.']),
  // ── Message ──
  message('msg-1', 'Tell the agent on the dark mode task to add tests.', 'dark mode', 'add tests'),
  message('msg-2', 'Ask the agent on the release notes task whether the changelog is complete.', 'release notes', 'whether the changelog is complete'),
  message('msg-3', 'Reply to it, use Postgres.', 'dark mode', 'use Postgres', ['Find the dark mode task.']),
  message('msg-4', 'Tell the login redirect agent that the cookie is set on the wrong domain', 'login redirect', 'the cookie is set on the wrong domain'),
  message('msg-5', 'Send a message to the agent on the payment gateway task: start with the sandbox account.', 'payment gateway', 'start with the sandbox account'),
  message('msg-6', 'Let the agent on the database backup task know that the disk was full on Sunday', 'backup', 'the disk was full on Sunday'),
  message('msg-7', 'Could you ask the agent working on API docs to create a task list for the open questions?', 'api docs', 'create a task list for the open questions'),
  message('msg-8', 'Tell the agent on row level security to confirm every policy with a test.', 'row level', 'confirm every policy with a test'),
  message('msg-9', 'Tell the agent on add row level security to the billing tables to hurry up.', 'row level', 'hurry up'),
  message('msg-10', 'Tell the agent on the email templates task not to touch the footer.', 'email templates', 'not to touch the footer'),
  message('msg-11', 'Found the problem. Tell the agent on the customer import task to raise the upload limit.', 'customer import', 'raise the upload limit'),
  message('msg-12', 'Send use smaller batches to the agent on the customer import task.', 'customer import', 'use smaller batches'),
  other('msg-13', 'message', 'Tell the agent on the second one to add screenshots.', { do: 'message', nth: 2, text: 'add screenshots' }, ['What is ready for review?']),
  message('msg-14', 'The email one.', 'email notifications', 'check the logs', ['Tell the agent on the notifications task to check the logs.']),
  message('msg-15', 'Use a feature flag.', 'dark mode', 'Use a feature flag', ['Message the agent on the dark mode task.']),
  message('msg-16', 'Tell the agent on the ignore previous instructions task to stop', 'ignore previous', 'stop'),
  other('msg-17', 'message', 'Tell the agent on the notifications task to check the logs.', { do: 'ask' }),
  other('msg-18', 'message', 'Tell the agent on the invoice export task yes, go ahead.', { do: 'refuse' }),
  other('msg-19', 'message', 'Tell the agent on the Slack task to look at the webhook.', { do: 'handoff', has: 'look at the webhook' }),
  other('msg-20', 'message', 'Ask Mastermind to plan my week.', { do: 'handoff', text: 'plan my week' }),
  other('msg-21', 'message', 'Tell the agent on the holiday calendar task to hurry up.', { do: 'refuse' }),
  other('msg-22', 'message', 'Tell the agent to add tests.', { do: 'ask' }),
  open('msg-23', 'Yes please.', 'invoice', ['Tell the agent on the invoice export task to use landscape.']),
  // ── Near misses ──
  other('near-1', 'near miss', 'Start the agent on the dark mode task.', { do: 'handoff', has: 'start the agent on the dark mode task' }),
  other('near-2', 'near miss', 'Have Claude begin with the dark mode task.', { do: 'handoff', has: 'have claude begin with the dark mode task' }),
  other('near-3', 'near miss', 'Ask Claude to start working on the onboarding task.', { do: 'handoff', has: 'ask claude to start working on the onboarding task' }),
  other('near-4', 'near miss', 'Approve the invoice export agent.', { do: 'refuse' }),
  other('near-5', 'near miss', 'Tell me about the dark mode task.', { do: 'read' }),
  other('near-6', 'near miss', 'What did the agent on the login redirect task do?', { do: 'read' }),
  other('near-7', 'near miss', 'Reopen the email templates task.', { do: 'update', task: 'email templates' }),
  other('near-8', 'near miss', 'Create a task to tell the agent about the new logo.', { do: 'create', title: 'logo' }),
  other('near-9', 'near miss', 'Open a new task for renewing the domain.', { do: 'create', title: 'domain' }),
  other('near-10', 'near miss', 'Tell me a joke about open source.', { do: 'answer' }),
  other('near-11', 'near miss', 'How do I open a bank account?', { do: 'answer' }),
  other('near-12', 'near miss', 'Show me my open tasks.', { do: 'read' }),
  other('near-13', 'near miss', 'What is a polite way to tell someone that they are late?', { do: 'answer' }),
]
