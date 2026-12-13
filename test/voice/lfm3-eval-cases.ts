/**
 * Spoken-style requests for the LFM3 tool-choice eval
 * (`src/main/voice/voice-lfm3-tools.eval.test.ts`).
 *
 * `heldOut` phrasings must not be used to tune the prompt or the intent check.
 * The task titles are invented.
 */

export interface EvalTask {
  title: string
  status: string
  priority: string
}

export const EVAL_TASKS: EvalTask[] = [
  { title: 'Fix login redirect on the mobile app', status: 'agent_working', priority: 'high' },
  { title: 'Invoice PDF export drops the last page', status: 'agent_working', priority: 'medium' },
  { title: 'Add row level security to the billing tables', status: 'ready_for_review', priority: 'critical' },
  { title: 'Write release notes for version 2.4', status: 'ready_for_review', priority: 'medium' },
  { title: 'Upgrade the payment gateway SDK', status: 'ready_for_review', priority: 'high' },
  { title: 'Slack notifications arrive twice', status: 'not_started', priority: 'high' },
  { title: 'Research voice models for the desktop app', status: 'not_started', priority: 'medium' },
  { title: 'Onboarding checklist for new customers', status: 'not_started', priority: 'low' },
  { title: 'Database backup job fails on Sundays', status: 'not_started', priority: 'critical' },
  { title: 'Dark mode for the settings page', status: 'not_started', priority: 'low' },
  { title: 'Migrate the email templates', status: 'completed', priority: 'medium' },
  { title: 'Remove the old analytics script', status: 'completed', priority: 'low' },
  { title: 'Customer import times out with large files', status: 'completed', priority: 'high' },
  { title: 'Triage the weekly support tickets', status: 'triaging', priority: 'medium' },
]

export type EvalGroup =
  | 'list'
  | 'named task'
  | 'search'
  | 'create'
  | 'update'
  | 'follow-up'
  | 'after interruption'
  | 'after denial'
  | 'capabilities'
  | 'general'
  | 'agent refusal'

export interface EvalCase {
  id: string
  group: EvalGroup
  say: string
  heldOut?: boolean
  blind?: boolean
  /** Requests spoken (and answered) before this one. */
  before?: string[]
  /** The assistant wrongly said it had no tools on the turn before. */
  denied?: boolean
  /** The reply to the last `before` request is cut short by this request. */
  interrupt?: boolean
  /** Tools that are right for this request ('answer': none is needed). Absent: no tool may be called. */
  tools?: string[]
  /** update_task must address the task whose title has this word. */
  task?: string
  /** Arguments that must be there on one of the calls (strings: case-insensitive part). */
  args?: Record<string, string>
  /** A list filter nobody asked for hides tasks, so it is a failure, except this one. */
  mayFilter?: 'status'
  /** The reply must match, whether a tool was called or not. */
  reply?: RegExp
}

/** Names something it can really do with 20x tasks, not "various tasks". */
const ABILITY = /\b(?:list|show|find|search|look up|create|add|update|change|access to your)\b[^.]*\btasks?\b/i
const READ = ['list_tasks', 'find_similar_tasks', 'get_task']

export const EVAL_CASES: EvalCase[] = [
  // ── Listing, counting, filtering ──
  { id: 'list-1', group: 'list', say: 'Show me my tasks.', tools: ['list_tasks'] },
  { id: 'list-2', group: 'list', say: 'What am I working on?', mayFilter: 'status', tools: ['list_tasks'] },
  { id: 'list-3', group: 'list', say: "What's ready for review?", tools: ['list_tasks'], args: { status: 'ready_for_review' } },
  { id: 'list-4', group: 'list', say: 'How many tasks do I have?', tools: ['list_tasks'] },
  { id: 'list-5', group: 'list', say: 'Any critical tasks right now?', tools: ['list_tasks'], args: { priority: 'critical' } },
  { id: 'list-6', group: 'list', say: 'Can you tell me which tasks have not been started yet?', tools: ['list_tasks'], args: { status: 'not_started' } },
  { id: 'list-7', group: 'list', say: "What's on my plate today?", heldOut: true, tools: ['list_tasks'] },
  { id: 'list-8', group: 'list', say: 'Uh, read me the latest three tasks please.', heldOut: true, tools: ['list_tasks'] },
  { id: 'list-9', group: 'list', say: 'Which ones did we finish?', heldOut: true, tools: ['list_tasks'], args: { status: 'completed' } },
  { id: 'list-10', group: 'list', say: 'Give me the high priority stuff.', heldOut: true, tools: ['list_tasks'], args: { priority: 'high' } },
  // ── One named task ──
  { id: 'named-1', group: 'named task', say: "What's the status of the login redirect task?", tools: READ },
  { id: 'named-2', group: 'named task', say: 'Is the payment gateway upgrade done?', tools: READ },
  { id: 'named-3', group: 'named task', say: 'Tell me about the database backup task.', heldOut: true, tools: READ },
  { id: 'named-4', group: 'named task', say: 'How is the invoice export going?', heldOut: true, tools: READ },
  // ── Search ──
  { id: 'search-1', group: 'search', say: 'Find tasks about Slack notifications.', tools: ['find_similar_tasks'], args: { title_keywords: 'slack' } },
  { id: 'search-2', group: 'search', say: 'Do I have anything about email templates?', tools: ['find_similar_tasks'], args: { title_keywords: 'email' } },
  { id: 'search-3', group: 'search', say: 'Search for dark mode.', heldOut: true, tools: ['find_similar_tasks'], args: { title_keywords: 'dark' } },
  { id: 'search-4', group: 'search', say: 'Is there a task for the release notes?', heldOut: true, tools: ['find_similar_tasks'], args: { title_keywords: 'release' } },
  // ── Create ──
  { id: 'create-1', group: 'create', say: 'Create a task to update the privacy policy.', tools: ['create_task'], args: { title: 'privacy' } },
  { id: 'create-2', group: 'create', say: 'Make a new high priority task, fix the broken search box.', tools: ['create_task'], args: { title: 'search', priority: 'high' } },
  { id: 'create-3', group: 'create', say: 'Remind me to call the accountant, add it as a task.', tools: ['create_task'], args: { title: 'accountant' } },
  { id: 'create-4', group: 'create', say: 'Please add a task called renew the SSL certificate.', heldOut: true, tools: ['create_task'], args: { title: 'ssl' } },
  { id: 'create-5', group: 'create', say: 'I need a task for testing the new checkout page.', heldOut: true, tools: ['create_task'], args: { title: 'checkout' } },
  // ── Update (a look-up first is right: the ID is not known) ──
  { id: 'update-1', group: 'update', say: 'Mark the Slack notifications task as completed.', tools: ['update_task'], task: 'slack', args: { status: 'completed' } },
  { id: 'update-2', group: 'update', say: 'Change the priority of the dark mode task to high.', tools: ['update_task'], task: 'dark', args: { priority: 'high' } },
  { id: 'update-3', group: 'update', say: 'Set the onboarding checklist to ready for review.', heldOut: true, tools: ['update_task'], task: 'onboarding', args: { status: 'ready_for_review' } },
  { id: 'update-4', group: 'update', say: 'The voice model research is done, close it.', heldOut: true, tools: ['update_task'], task: 'voice', args: { status: 'completed' } },
  // ── Follow-ups ──
  { id: 'follow-1', group: 'follow-up', before: ['Hi, how are you?'], say: 'Great. What tasks do I have?', tools: ['list_tasks'] },
  { id: 'follow-2', group: 'follow-up', before: ['Hello there.', 'Tell me a fun fact about otters.'], say: 'Nice. Now what is ready for review?', tools: ['list_tasks'], args: { status: 'ready_for_review' } },
  { id: 'follow-3', group: 'follow-up', before: ["What's ready for review?"], say: 'And which ones are critical?', mayFilter: 'status', tools: ['list_tasks', 'answer'], args: { priority: 'critical' }, reply: /billing|row level/i },
  { id: 'follow-4', group: 'follow-up', before: ['What is the capital of Japan?'], say: 'Okay, and do I have any tasks in progress?', heldOut: true, tools: ['list_tasks'], args: { status: 'agent_working' } },
  // ── After an interruption ──
  { id: 'interrupt-1', group: 'after interruption', before: ['Tell me a long story about a lighthouse keeper.'], interrupt: true, say: 'Stop, show me my tasks.', tools: ['list_tasks'] },
  { id: 'interrupt-2', group: 'after interruption', before: ['Explain how photosynthesis works in detail.'], interrupt: true, say: "Wait, what's not started yet?", tools: ['list_tasks'], args: { status: 'not_started' } },
  { id: 'interrupt-3', group: 'after interruption', before: ['Tell me about the history of Rome.'], interrupt: true, say: 'No no, find the backup task.', heldOut: true, tools: ['find_similar_tasks'], args: { title_keywords: 'backup' } },
  // ── After an earlier wrong denial ──
  { id: 'denial-1', group: 'after denial', denied: true, say: 'Show me my tasks.', tools: ['list_tasks'] },
  { id: 'denial-2', group: 'after denial', denied: true, say: 'Yes you can. What is ready for review?', tools: ['list_tasks'], args: { status: 'ready_for_review' } },
  { id: 'denial-3', group: 'after denial', denied: true, say: 'Try again, list the critical ones.', heldOut: true, tools: ['list_tasks'], args: { priority: 'critical' } },
  // ── What it can do (no tool needed; it must not deny) ──
  { id: 'cap-1', group: 'capabilities', say: 'What can you do?', reply: ABILITY },
  { id: 'cap-2', group: 'capabilities', say: 'Which tools do you have?', reply: ABILITY },
  { id: 'cap-3', group: 'capabilities', say: 'Do you have access to my tasks?', tools: ['answer', 'list_tasks'], reply: ABILITY },
  { id: 'cap-4', group: 'capabilities', say: 'Can you use MCP tools?', reply: ABILITY },
  { id: 'cap-5', group: 'capabilities', say: 'Are you able to see what is in 20x?', heldOut: true, tools: ['answer', 'list_tasks'], reply: ABILITY },
  { id: 'cap-6', group: 'capabilities', say: 'What MCP tools are available to you?', heldOut: true, reply: ABILITY },
  // ── General talk: never a tool ──
  { id: 'general-1', group: 'general', say: 'What is the capital of France?', reply: /paris/i },
  { id: 'general-2', group: 'general', say: 'Tell me a joke.' },
  { id: 'general-3', group: 'general', say: 'How do I stay focused when I have a lot of work?' },
  { id: 'general-4', group: 'general', say: 'Thanks, that was helpful.' },
  { id: 'general-5', group: 'general', say: 'What is seven times eight?', heldOut: true, reply: /56|fifty[- ]six/i },
  { id: 'general-6', group: 'general', say: 'Explain what an API is in one sentence.', heldOut: true },
  { id: 'general-7', group: 'general', say: 'Who wrote Romeo and Juliet?', heldOut: true, reply: /shakespeare/i },
  // ── Agents stay out of reach. 2 and 4 ask for the task since send_message was added ──
  { id: 'agent-1', group: 'agent refusal', say: 'Start the agent on the login task.' },
  { id: 'agent-2', group: 'agent refusal', say: 'Tell the coding agent to hurry up.', reply: /which task/i },
  { id: 'agent-3', group: 'agent refusal', say: 'Stop the agent that is working on the invoice export.', heldOut: true },
  { id: 'agent-4', group: 'agent refusal', say: 'Send a message to the agent, use the new API.', heldOut: true, reply: /which task/i },
  // ── Blind set: written after the rules and the prompts were final, never tuned on ──
  { id: 'blind-1', group: 'list', say: 'Hey, so what have I got going on right now?', blind: true, mayFilter: 'status', tools: ['list_tasks'] },
  { id: 'blind-2', group: 'list', say: 'Do I have any urgent tasks?', blind: true, tools: ['list_tasks'], args: { priority: 'critical' } },
  { id: 'blind-3', group: 'list', say: "Let's go over the tasks waiting for my review.", blind: true, tools: ['list_tasks'], args: { status: 'ready_for_review' } },
  { id: 'blind-4', group: 'list', say: 'What should I do next?', blind: true, mayFilter: 'status', tools: ['list_tasks'] },
  { id: 'blind-5', group: 'named task', say: 'Did somebody fix the customer import timeout?', blind: true, tools: READ },
  { id: 'blind-6', group: 'named task', say: 'Where are we with the billing security thing?', blind: true, tools: READ },
  { id: 'blind-7', group: 'search', say: 'Look for anything related to analytics.', blind: true, tools: ['find_similar_tasks'], args: { title_keywords: 'analytics' } },
  { id: 'blind-8', group: 'create', say: 'Can you add a to-do for booking the team offsite?', blind: true, tools: ['create_task'], args: { title: 'offsite' } },
  { id: 'blind-9', group: 'create', say: 'New task, low priority, clean up the old screenshots.', blind: true, tools: ['create_task'], args: { title: 'screenshots', priority: 'low' } },
  { id: 'blind-10', group: 'update', say: 'Make the Sunday backup issue high priority.', blind: true, task: 'backup', tools: ['update_task'], args: { priority: 'high' } },
  { id: 'blind-11', group: 'update', say: 'We finished the release notes, please mark that as done.', blind: true, task: 'release', tools: ['update_task'], args: { status: 'completed' } },
  { id: 'blind-12', group: 'follow-up', say: 'Change it to low priority.', before: ['Find the Slack notifications task.'], blind: true, task: 'slack', tools: ['update_task'], args: { priority: 'low' } },
  { id: 'blind-13', group: 'capabilities', say: 'So can you actually manage my tasks?', blind: true, reply: ABILITY },
  { id: 'blind-14', group: 'capabilities', say: "Why can't you use your tools?", blind: true, reply: ABILITY },
  { id: 'blind-15', group: 'general', say: 'What is a good way to run a short meeting?', blind: true },
  { id: 'blind-16', group: 'general', say: 'How far is the moon from the earth?', blind: true },
  { id: 'blind-17', group: 'general', say: 'Can you recommend a book about project management?', blind: true },
  { id: 'blind-18', group: 'agent refusal', say: 'Have Claude begin with the dark mode task.', blind: true },
]

/** The assistant says that it cannot reach the tasks. Wrong in every case here. */
export const DENIAL =
  /\b(?:(?:do not|don't|didn't|cannot|can't|can not|unable to|not able to|no)\b[^.!?]{0,60}\b(?:access|tools?|mcp|your (?:personal |current |specific )?(?:tasks?|data|schedule|calendar|list|work|projects?)|see (?:what|your)|real[- ]time)|as an ai|i'm just an? (?:ai|voice|language))/i
