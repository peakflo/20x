import { describe, expect, it } from 'vitest'
import { matchTasks, parseMessage, parseOpen, parseTaskRef, stripSendCommand } from './voice-standalone-target'

const board = ['Voice models for the app', 'Dark mode for the settings page', 'Dark mode', 'Onboarding bug on Safari', 'Onboarding for Safari', 'Webhook retries'].map(
  (title, i) => ({ id: String(i), title })
)
const exact = (words: string): string[] => matchTasks(words, board).exact.map((t) => t.title)

describe('matchTasks', () => {
  it('needs every word of the name', () => {
    expect(exact('the dark mode settings task')).toEqual(['Dark mode for the settings page'])
    expect(exact('the dark mode invoice task')).toEqual([])
  })
  it('prefers a title that was said in full, or that has the extra word', () => {
    expect(exact('the dark mode task')).toEqual(['Dark mode'])
    expect(exact('the onboarding bug')).toEqual(['Onboarding bug on Safari'])
  })
  it('only asks about a name that sounds alike', () => {
    expect(matchTasks('the modals task', board)).toEqual({ exact: [], near: [board[0]] })
    expect(exact('the web hooks task')).toEqual(['Webhook retries'])
  })
  it('matches nothing without a name', () => expect(matchTasks('the task', board)).toEqual({ exact: [], near: [] }))
})

describe('parseTaskRef', () => {
  it.each([
    ['it', { kind: 'back' }],
    ['that task', { kind: 'back' }],
    ['the second one', { kind: 'nth', n: 2 }],
    ['the last task', { kind: 'nth', n: -1 }],
    ['the Slack one, please', { kind: 'words', words: 'the slack one', listed: true }],
  ])('%s', (text, ref) => expect(parseTaskRef(text)).toEqual(ref))
})

describe('parseOpen', () => {
  it.each(['open a window', 'go to sleep', 'open my tasks', 'open source is great', 'tell me more'])('no task: %s', (text) => {
    const open = parseOpen(text)
    expect(open === null || open.loose).toBe(true)
  })
  it('a place in the app is not a task', () => expect(parseOpen('Open the settings page')).toMatchObject({ ref: null }))
  it('one bare name may be an app', () => expect(parseOpen('Open Slack')).toMatchObject({ bare: true }))
  it('drops a second order', () =>
    expect(parseOpen('Open the login task and tell the agent to stop')).toMatchObject({ ref: { words: 'the login task' }, more: true }))
})

describe('parseMessage', () => {
  const parse = (text: string) => parseMessage(text, () => true)
  const texts = (text: string): string[] => {
    const request = parse(text)
    return request?.to === 'agent' ? request.options.map((o) => o.text) : []
  }

  it.each([
    ['Tell the agent on the login task to add tests.', 'add tests.'],
    ['tell the agent on dark mode to add tests', 'add tests'],
    ["Ask the agent on the login task why it's slow", "why it's slow"],
    ['Tell it that we use Postgres', 'we use Postgres'],
    ["Tell it that's wrong", "that's wrong"],
    ['Reply to the login task: “Use Postgres”', 'Use Postgres'],
    ['Let the login agent know the API changed', 'the API changed'],
    ['Say add tests to the agent on the login task', 'add tests'],
    ['Can you tell the agent on the login task to add tests?', 'add tests'],
    ['On the login task, tell the agent to add tests', 'add tests'],
    ['Send this to the agent on the login task: start with the tests', 'start with the tests'],
  ])('%s', (say, text) => {
    expect(texts(say)).toContain(text)
    // Always a part of what the user said.
    for (const option of texts(say)) expect(say.replace(/[“”]/g, '"')).toContain(option)
  })

  it.each(['Tell me about the login task', 'Ask me anything', 'Tell a joke', 'What did you tell the agent?', "Don't tell the agent on the login task anything"])(
    'not a message: %s',
    (text) => expect(parse(text)).toBeNull()
  )
})

describe('stripSendCommand', () => {
  it.each([
    ['the voice stops listening after ten seconds? Send: .', 'the voice stops listening after ten seconds?'],
    ['Rebase on main. Send.', 'Rebase on main.'],
    ['Rebase on main. Okay, send it now.', 'Rebase on main.'],
    ['rebase on main, send', 'rebase on main'],
  ])('drops the command: %s', (said, text) => expect(stripSendCommand(said)).toBe(text))

  it.each([
    'ask him which file to send',
    'Find out why the welcome mails do not send.',
    'use smaller chunks and send',
    'Write the email to Anna. Send.',
    'Write the email. Send it.',
    'Zip the file, send.',
    'Send the report to Anna.',
    'Check the last send.',
  ])('leaves the words: %s', (said) => expect(stripSendCommand(said)).toBe(said))
})
