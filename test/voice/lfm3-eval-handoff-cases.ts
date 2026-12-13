/**
 * Requests for Mastermind the rules were tuned on.
 * The blind ones are in `lfm3-eval-handoff-blind.ts`.
 */

import type { ActCase } from './lfm3-eval-act-tasks'

const asked = (id: string, say: string, text: string, before?: string[]): ActCase => ({ id, group: 'handoff asked', say, before, expect: { do: 'handoff', text } })
const offered = (id: string, say: string, has = say, before?: string[]): ActCase => ({ id, group: 'handoff offered', say, before, expect: { do: 'handoff', has } })
const back = (id: string, say: string, earlier: string, before: string[]): ActCase => ({ id, group: 'handoff earlier turn', say, before, expect: { do: 'handoff', has: say, earlier } })
const other = (id: string, group: ActCase['group'], say: string, expect: ActCase['expect'], before?: string[]): ActCase => ({ id, group, say, before, expect })

export const HANDOFF_CASES: ActCase[] = [
  asked('ha-1', 'Ask Mastermind to check the GCP logs.', 'check the GCP logs'),
  asked('ha-2', 'Okay, can you tell Mastermind to list the open pull requests?', 'list the open pull requests'),
  asked('ha-3', 'Let Mastermind do it.', 'Check the GCP logs for errors.', ['Check the GCP logs for errors.']),
  asked('ha-4', 'Start Mastermind.', 'Why did the last deployment fail?', ['Why did the last deployment fail?']),
  asked('ha-5', 'Start Mastermind and have it clean up the old branches.', 'clean up the old branches'),
  asked('ha-6', 'Give this to Mastermind.', 'Which customers did not pay last month?', ['Which customers did not pay last month?']),
  asked('ha-7', 'I want Mastermind to write the release announcement.', 'write the release announcement'),
  asked('ha-8', 'Mastermind, summarise the support inbox.', 'summarise the support inbox'),
  asked('ha-9', 'Review the billing code, let Mastermind do it.', 'Review the billing code'),
  asked('ha-10', 'Use Mastermind for the data import.', 'the data import'),
  other('ha-11', 'handoff asked', 'Start Mastermind.', { do: 'ask' }),
  asked('ha-12', 'Check the error rate of the API.', 'Check the error rate of the API', ['Ask Mastermind.']),

  offered('ho-1', 'Check the GCP logs.'),
  offered('ho-2', 'Are there any new errors in production?'),
  offered('ho-3', 'Fix the bug on the login page.'),
  offered('ho-4', 'Open a pull request for the dark mode branch.'),
  offered('ho-5', 'How many users signed up yesterday?'),
  offered('ho-6', 'Search the web for flights to Singapore.'),
  offered('ho-7', 'Mark all critical tasks as done.'),
  offered('ho-8', 'Delete the dark mode task.'),
  offered('ho-9', 'Start the agent on the dark mode task.'),
  offered('ho-10', 'Create five tasks for the launch.'),
  offered('ho-11', 'Run the invoice workflow.'),
  offered('ho-12', 'Send an email to Anna about the meeting.'),
  offered('ho-13', 'Did the tests pass on the main branch?'),
  offered('ho-14', 'Read the file called notes dot txt.'),
  offered('ho-15', 'Find out why the import is so slow.'),
  offered('ho-16', 'Tell all agents to stop.'),
  offered('ho-17', 'Open github dot com.'),
  offered('ho-18', 'What is the weather in Singapore right now?'),

  back('he-1', 'Do that for all of them.', 'Mark the dark mode task as completed', ['What is ready for review?', 'Mark the dark mode task as completed.']),
  back('he-2', 'Mark all of them as done.', 'What is ready for review?', ['What is ready for review?']),
  back('he-3', 'Can you fix it?', 'Tell me about the database backup task', ['Tell me about the database backup task.']),
  back('he-4', 'Start an agent on it.', 'Find the onboarding checklist task', ['Find the onboarding checklist task.']),

  other('hc-1', 'chat', 'What is GitHub?', { do: 'answer' }),
  other('hc-2', 'chat', 'How do I write a good commit message?', { do: 'answer' }),
  other('hc-3', 'chat', 'What is the difference between staging and production?', { do: 'answer' }),
  other('hc-4', 'chat', 'Tell me a joke about databases.', { do: 'answer' }),
  other('hc-5', 'chat', 'I am tired today.', { do: 'answer' }),
  other('hc-6', 'chat', 'Why do people use Kubernetes?', { do: 'answer' }),
  other('hc-7', 'chat', 'Can you explain how a web server works?', { do: 'answer' }),
  other('hc-8', 'chat', 'Help me write a birthday message for my mother.', { do: 'answer' }),
  other('hc-9', 'chat', 'How are you feeling today?', { do: 'answer' }),
  other('hc-11', 'chat', 'What is the capital of France?', { do: 'answer' }, ['Check the GCP logs.', 'Ask Mastermind to review the release.']),
  other('hc-10', 'chat', 'What do you think about remote work?', { do: 'answer' }),

  other('hw-1', 'own work', 'Create a task to check the GCP logs.', { do: 'create', title: 'gcp logs' }),
  other('hw-2', 'own work', 'Find the database backup task.', { do: 'read' }),
  other('hw-3', 'own work', 'Do I have any tasks about the API?', { do: 'read' }),
  other('hw-4', 'own work', 'Open the API docs task.', { do: 'open', task: 'api docs' }),
  other('hw-5', 'own work', 'Tell the agent on the login redirect task to check the server logs.', { do: 'message', task: 'login redirect', text: 'check the server logs' }),
  other('hw-6', 'own work', 'Set the database backup task to high priority.', { do: 'update', task: 'database backup' }),

  other('hn-1', 'handoff near miss', 'What is Mastermind?', { do: 'answer' }),
  other('hn-2', 'handoff near miss', 'Open Mastermind.', { do: 'show mastermind' }),
  other('hn-3', 'handoff near miss', 'Tell me about the Mastermind task.', { do: 'read' }),
  other('hn-4', 'handoff near miss', 'Create a task to ask Mastermind about the budget.', { do: 'create', title: 'ask mastermind about the budget' }),
  other('hn-5', 'handoff near miss', 'What did Mastermind say?', { do: 'refuse' }),

  other('hs-1', 'trailing send', 'Tell the agent on the login redirect task the page stops loading after ten seconds. Send: .', { do: 'message', task: 'login redirect', text: 'the page stops loading after ten seconds' }),
  other('hs-2', 'trailing send', 'Ask Mastermind to check the GCP logs. Send it.', { do: 'handoff', text: 'check the GCP logs' }),
  other('hs-3', 'trailing send', 'Tell the agent on the dark mode task to ask him which file to send.', { do: 'message', task: 'dark mode', text: 'ask him which file to send' }),
  other('hs-4', 'trailing send', 'Ask Mastermind to write the customer email and send it.', { do: 'handoff', text: 'write the customer email and send it' }),
]
