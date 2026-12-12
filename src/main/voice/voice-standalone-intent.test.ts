import { describe, expect, it } from 'vitest'
import { classifyRequest, isDenial, isUntrueWithoutTool } from './voice-standalone-intent'
import { STANDALONE_CAPABILITIES } from './voice-standalone-tools'

describe('classifyRequest', () => {
  it.each([
    ['read', 'Show me my tasks.'],
    ['read', 'Um, okay, what am I working on?'],
    ['read', 'Is the payment gateway upgrade done?'],
    ['read', 'Find tasks about MCP tools'],
    ['read', 'What tasks did we finish?'],
    ['read', 'And which ones are critical?'],
    ['create', 'Create a task to start the agent rollout'],
    ['create', 'Start a new task called taxes'],
    ['create', 'Remind me to call the accountant'],
    ['update', 'Mark the Slack task as completed.'],
    ['update', 'Close it'],
    ['update', 'Make the login bug high priority.'],
    ['create', 'Make a new high priority task, fix search'],
    ['agent', 'Start the login task'],
    ['agent', 'Stop the agent that is working on invoices'],
    ['agent', 'Can you tell Claude to hurry up?'],
    ['capabilities', 'What can you do?'],
    ['capabilities', 'What MCP tools are available to you?'],
    ['capabilities', 'Can you see my tasks?'],
    ['other', 'What is the capital of France?'],
    ['other', 'How do I stay focused when I have a lot of work?'],
    ['other', 'Tell me about the history of Rome.'],
    ['other', 'What tools does a carpenter use?'],
    ['other', 'Thanks, that was helpful.'],
    ['other', 'Create a poem about the sea'],
    ['other', 'Is the moon bigger than Pluto?'],
    ['other', ''],
  ])('%s: %s', (kind, text) => expect(classifyRequest(text)).toBe(kind))
})

describe('untrue replies', () => {
  it.each([
    "I'm sorry, I don't have access to your tasks.",
    'I do not have specific details on the individual MCP tools available to me.',
    "I can't see what's in 20x.",
    'I cannot view your current tasks.',
  ])('denial: %s', (text) => expect(isDenial(text)).toBe(true))

  it.each([STANDALONE_CAPABILITIES, 'I cannot start or message a coding agent.', "You can't see the moon by day.", 'You have no tasks.'])(
    'not a denial: %s',
    (text) => expect(isUntrueWithoutTool(text)).toBe(false)
  )

  it('a change claimed without a tool', () => {
    expect(isUntrueWithoutTool("I've added the task to the list.")).toBe(true)
    expect(isUntrueWithoutTool("I'm doing well, thanks.")).toBe(false)
  })
})
