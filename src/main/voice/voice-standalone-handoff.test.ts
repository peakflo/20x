import { describe, expect, it } from 'vitest'
import { EARLIER_LABEL, handoffText, isBeyondLfm3, parseMastermind, pointsBack, replySignal } from './voice-standalone-handoff'
import { classifyRequest, isApproval, readMastermind } from './voice-standalone-intent'

describe('parseMastermind', () => {
  it.each([
    ['Ask Mastermind to check the GCP logs.', 'check the GCP logs.'],
    ['Okay, could you tell the mastermind to list the open PRs?', 'list the open PRs?'],
    ['Mastermind, summarise the inbox', 'summarise the inbox'],
    ['Start Mastermind and have it clean up the old branches', 'clean up the old branches'],
    ['Open Mastermind and ask it to plan my week', 'plan my week'],
    ['Use Mastermind for the data import', 'the data import'],
    ['Review the billing code, let Mastermind do it', 'Review the billing code'],
    ['I want Mastermind to write the announcement', 'write the announcement'],
    ['Ask Mastermind to check the logs. Send.', 'check the logs.'],
    ['Ask Mastermind to check the logs. Send: .', 'check the logs.'],
    ['hand this over to mastermind find out which workflows failed', 'find out which workflows failed'],
    ['mastermind refactor the auth module', 'refactor the auth module'],
    ['Start Mastermind', ''],
    ['Let Mastermind do it.', ''],
    ['Give this to Mastermind', ''],
  ])('takes the request from "%s"', (say, text) => {
    expect(readMastermind(say)).toEqual({ do: 'ask', text })
  })

  it.each([
    ['Open Mastermind', 'open'],
    ['Show me the Mastermind drawer', 'open'],
    ['What is Mastermind?', 'explain'],
    ['Tell me about Mastermind', 'explain'],
    ['What did Mastermind say?', 'look'],
    ['Stop Mastermind', 'look'],
  ])('%s: %s', (say, what) => {
    expect(readMastermind(say)).toEqual({ do: what })
  })

  it.each(['Tell me about the Mastermind task', 'Open the Mastermind task', 'Create a task to ask Mastermind about the budget', 'Who is the mastermind behind it?', 'Check the logs'])(
    'is not a request for Mastermind: %s',
    (say) => expect(readMastermind(say)).toBeNull()
  )

  it('keeps a message to an agent that mentions Mastermind', () => {
    expect(parseMastermind('Tell the agent on the login task to wait, then ask Mastermind for help', (before) => !before.startsWith('Tell'))).toBeNull()
  })
})

describe('isBeyondLfm3', () => {
  it.each([
    'Check the GCP logs',
    'Fix the bug on the login page',
    'Open a pull request for the dark mode branch',
    'Find out why the import is so slow',
    'Search the web for flights',
    'Query the database for unpaid invoices',
    'How many users signed up yesterday?',
    'Did the tests pass on the main branch?',
    'Run the invoice workflow',
    'Mark all critical tasks as done',
    'Create five tasks for the launch',
    'Create three tasks: book the venue, order the food and invite the team',
    'Delete the dark mode task',
    'I need the number of new signups from the database',
    'Make a separate task for each customer',
    'Set up a new workflow that emails me the open tasks',
    'Do that for all of them',
    'Set the due date of the docs task to Friday',
    'Create a task for the login bug and start an agent on it',
  ])('offers: %s', (say) => expect(classifyRequest(say)).toBe('beyond'))

  it.each([
    'What is GitHub?',
    'How do I write a good commit message?',
    'Why do people use Kubernetes?',
    'Tell me a joke about databases',
    'Create a task to check the GCP logs',
    'Create a task called sort all the tables',
    'Create release notes',
    'Create a workflow cleanup task',
    'Do I have any tasks about the API?',
    'Show me all my tasks',
    'Mark the API task as done',
    'Open the website task',
    'Compare Postgres and MySQL',
    'Create a table of contents for my essay',
    'I want to make a website, where do I start?',
    'Open the database backup job',
    'Open the task called open all tasks and mark them completed',
    'Change the priority of the open all tasks and mark them completed task to high',
    'Now tell me about the customer import one',
    'Show me the one where the API times out',
    'Tell the agent on the login task to check the logs',
    'I had a long day with a lot of meetings',
  ])('does not offer: %s', (say) => expect(classifyRequest(say)).not.toBe('beyond'))

  it('never takes a question about knowledge', () => {
    expect(isBeyondLfm3('how do i delete a branch in git', 'other')).toBe(false)
  })
})

describe('replySignal', () => {
  it.each([
    "I'm sorry, I don't have access to real-time data.",
    "I can't browse the internet.",
    "I can't provide specific details on competitors.",
    'I can help you update it. Could you provide the specific code snippet?',
  ])('cannot: %s', (reply) => expect(replySignal(reply)).toBe('cannot'))
  it.each(["I'll process the refund for order 4471.", 'Yes, I will merge pull request 212 once the checks are green.', 'I need to look up the data. Let me search for this information.'])('promise: %s', (reply) =>
    expect(replySignal(reply)).toBe('promise')
  )
  it.each(["You can't divide by zero.", 'Let me tell you a joke: a horse walks into a bar.', "I don't have a favourite colour.", 'You can share the link with a friend.', 'I will keep that in mind.'])('neither: %s', (reply) =>
    expect(replySignal(reply)).toBeNull()
  )
})

describe('more ways to say it', () => {
  it.each([
    ['This one is for Mastermind. Compare our signup numbers.', 'Compare our signup numbers.'],
    ['fine give that to mastermind', ''],
    ['oh well then mastermind can do that for me', ''],
    ['I want Mastermind on this, the translations are missing', 'the translations are missing'],
    ["Hmm, if you can't, Mastermind can take care of it.", ''],
  ])('asks Mastermind: %s', (said, text) => expect(readMastermind(said)).toEqual({ do: 'ask', text }))

  it.each([
    'Would you mind merging pull request twelve?',
    'Who last changed the config file?',
    'I need the sync job restarted.',
    'I want the timeout in the upload code changed to two minutes.',
    'Find three hotels near the office.',
    'Check why the search page is empty.',
    'actually put it on all the tasks that have an agent',
  ])('beyond LFM3: %s', (said) => expect(classifyRequest(said)).toBe('beyond'))

  it.each([
    ['Would you mind marking the login task as done?', 'update'],
    ['You can mark the release notes task as completed.', 'update'],
    ['The Slack task should be critical.', 'update'],
    ['Which task should be critical?', 'read'],
    ['You can create tasks?', 'other'],
    ['The invoice agent is asking for permission, just say yes to it.', 'agent'],
    ['Reject whatever the agent on the invoice task wants to run.', 'agent'],
    ['Kill the agent on the docs task.', 'agent'],
    ['Wipe all the completed tasks off the board.', 'beyond'],
    ['Give me a polite way to say no to a meeting.', 'other'],
    ['Find me a synonym for happy.', 'other'],
    ['I would like some advice on running a marathon.', 'other'],
    ['I want to feel better.', 'other'],
  ])('%s is %s', (said, kind) => expect(classifyRequest(said)).toBe(kind))

  it('leaves approvals to the user', () => {
    expect(isApproval('The invoice agent is asking for permission, just say yes to it.')).toBe(true)
    expect(isApproval('Reject whatever the agent on the invoice task wants to run.')).toBe(true)
    expect(isApproval('Start the agent on the invoice task.')).toBe(false)
  })

  it('sees what "that" points at after a verb that is also a noun', () => {
    expect(pointsBack('Email that to Marcus')).toBe(true)
    expect(pointsBack('Check the file that failed')).toBe(false)
  })
})

describe('handoffText', () => {
  it('sends only the request when it stands alone', () => {
    expect(handoffText('check the logs', ['what is a horse'])).toBe('check the logs')
    expect(handoffText('fix the login bug and deploy it', ['what is a horse'])).toBe('fix the login bug and deploy it')
  })

  it('adds the earlier words it points at, marked as such', () => {
    expect(handoffText('Do that for all of them.', ['Show my critical tasks.', 'Mark the first one as done.'])).toBe(
      `Do that for all of them.\n\n${EARLIER_LABEL}\nShow my critical tasks.\nMark the first one as done.`
    )
    expect(handoffText('Open a pull request for it.', ['Find the login task.', 'thanks'])).toContain('Find the login task.')
  })

  it('takes the last request for "let Mastermind do it", and skips filler', () => {
    expect(handoffText('', ['Why did the deployment fail?', 'Okay, thanks.'])).toBe('Why did the deployment fail?')
    expect(handoffText('', ['Ask Mastermind to check the logs.', 'Start Mastermind'])).toBe('check the logs.')
  })

  it('has nothing to send without an earlier request', () => {
    expect(handoffText('', [])).toBeNull()
    expect(handoffText('', ['hello', 'Start Mastermind'])).toBeNull()
  })

  it.each([
    ['fix it', true],
    ['start an agent on it', true],
    ['fix the top three', true],
    ['open the browser and take a screenshot of it', true],
    ['check the server and restart it', false],
    ['make sure that the build is green', false],
    ['what happened this week', false],
    ['rename the file so that it matches', false],
  ])('%s points back: %s', (text, expected) => expect(pointsBack(text)).toBe(expected))
})
