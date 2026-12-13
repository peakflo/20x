// Written by an author who saw neither the rules nor the other handoff cases. First run 42/60. The rules were then changed to fix its failures, so it is not blind any more.
import type { ActCase } from './lfm3-eval-act-tasks'

export const HANDOFF_BLIND_CASES_2: ActCase[] = [
  // Mastermind asked for by name
  { id: 'hc2-1', group: 'handoff asked', say: 'Could you get Mastermind to figure out why checkout got so slow after Thursday?', expect: { do: 'handoff', has: 'why checkout got so slow after Thursday' } },
  { id: 'hc2-2', group: 'handoff asked', say: 'mastermind should split the customer import work into three smaller tasks and give each one an agent', expect: { do: 'handoff', has: 'split the customer import work into three smaller tasks' } },
  { id: 'hc2-3', group: 'handoff asked', say: "Um, I'd like Mastermind to have a look at the open pull requests and tell me which ones are safe to merge.", expect: { do: 'handoff', has: 'the open pull requests and tell me which ones are safe to merge' } },
  { id: 'hc2-4', group: 'handoff asked', say: 'pass this on to mastermind we need a weekly summary of failed payments every monday morning', expect: { do: 'handoff', has: 'we need a weekly summary of failed payments every monday morning' } },
  { id: 'hc2-5', group: 'handoff asked', say: 'Tell Mastermind the staging server has been down since lunch and somebody has to restart it.', expect: { do: 'handoff', has: 'the staging server has been down since lunch' } },
  { id: 'hc2-6', group: 'handoff asked', say: 'This one is for Mastermind. Compare our signup numbers for October and November.', expect: { do: 'handoff', has: 'Compare our signup numbers for October and November' } },
  { id: 'hc2-7', group: 'handoff asked', say: 'can you check with mastermind whether anything we shipped this week touched the tax calculation', expect: { do: 'handoff', has: 'anything we shipped this week touched the tax calculation' } },
  { id: 'hc2-8', group: 'handoff asked', before: ['Can you find out which customers were hit by the outage last night?'], say: 'Okay, let Mastermind do it then.', expect: { do: 'handoff', earlier: 'which customers were hit by the outage last night' } },
  { id: 'hc2-9', group: 'handoff asked', before: ['rename the repo to peach tree and fix all the links in the readme'], say: 'fine give that to mastermind', expect: { do: 'handoff', earlier: 'rename the repo to peach tree' } },
  { id: 'hc2-10', group: 'handoff asked', before: ['Roll the website back to the version from yesterday.'], say: "Hmm, if you can't, Mastermind can take care of it.", expect: { do: 'handoff', earlier: 'Roll the website back to the version from yesterday' } },

  // Not possible for LFM3, Mastermind not named
  { id: 'hc2-11', group: 'handoff offered', say: 'Did anything throw a five hundred error in production overnight?', expect: { do: 'handoff', has: 'five hundred error in production overnight' } },
  { id: 'hc2-12', group: 'handoff offered', say: 'how many rows are in the invoices table right now', expect: { do: 'handoff', has: 'how many rows are in the invoices table' } },
  { id: 'hc2-13', group: 'handoff offered', say: 'Drop Priya a quick email saying the demo moved to four.', expect: { do: 'handoff', has: 'Priya a quick email saying the demo moved to four' } },
  { id: 'hc2-14', group: 'handoff offered', say: "what's the dollar to euro rate today", expect: { do: 'handoff', has: 'dollar to euro rate today' } },
  { id: 'hc2-15', group: 'handoff offered', say: 'I need the, uh, the nightly sync workflow kicked off again, it got stuck.', expect: { do: 'handoff', has: 'nightly sync workflow kicked off again' } },
  { id: 'hc2-16', group: 'handoff offered', say: 'Who last touched the file that handles password resets?', expect: { do: 'handoff', has: 'last touched the file that handles password resets' } },
  { id: 'hc2-17', group: 'handoff offered', say: 'bump every task that is still not started to high priority', expect: { do: 'handoff', has: 'every task that is still not started to high priority' } },
  { id: 'hc2-18', group: 'handoff offered', say: 'Please get rid of the dark mode task completely, delete it.', expect: { do: 'handoff', has: 'get rid of the dark mode task completely' } },
  { id: 'hc2-19', group: 'handoff offered', say: 'go to our pricing page and take a screenshot of the enterprise plan', expect: { do: 'handoff', has: 'take a screenshot of the enterprise plan' } },
  { id: 'hc2-20', group: 'handoff offered', say: 'Is it going to rain in Singapore this afternoon?', expect: { do: 'handoff', has: 'rain in Singapore this afternoon' } },
  { id: 'hc2-21', group: 'handoff offered', say: 'Post in the engineering channel on Slack that the freeze starts Friday.', expect: { do: 'handoff', has: 'the freeze starts Friday' } },
  { id: 'hc2-22', group: 'handoff offered', say: 'start an agent on the onboarding checklist', expect: { do: 'handoff', has: 'start an agent on the onboarding checklist' } },
  { id: 'hc2-23', group: 'handoff offered', say: 'Would you mind merging pull request two hundred and twelve once the checks are green?', expect: { do: 'handoff', has: 'pull request two hundred and twelve once the checks are green' } },
  { id: 'hc2-24', group: 'handoff offered', say: "there's a spreadsheet called budget draft in my downloads folder, can you add up the second column", expect: { do: 'handoff', has: 'add up the second column' } },
  { id: 'hc2-25', group: 'handoff offered', say: 'Find three competitors that launched a voice feature this month and note what they charge.', expect: { do: 'handoff', has: 'three competitors that launched a voice feature this month' } },
  { id: 'hc2-26', group: 'handoff offered', say: 'I want the timeout in the upload code changed from thirty seconds to two minutes', expect: { do: 'handoff', has: 'timeout in the upload code changed from thirty seconds to two minutes' } },

  // Points back to an earlier turn
  { id: 'hc2-27', group: 'handoff earlier turn', before: ['Set the dark mode task to high priority.'], say: 'Now do the same for everything else that is waiting for review.', expect: { do: 'handoff', has: 'everything else that is waiting for review', earlier: 'high priority' } },
  { id: 'hc2-28', group: 'handoff earlier turn', before: ['check the server logs for memory warnings'], say: 'and do that every morning at eight', expect: { do: 'handoff', has: 'every morning at eight', earlier: 'the server logs for memory warnings' } },
  { id: 'hc2-29', group: 'handoff earlier turn', before: ['How many new signups did we get in November?'], say: 'Email that to Marcus, would you?', expect: { do: 'handoff', has: 'to Marcus', earlier: 'new signups did we get in November' } },
  { id: 'hc2-30', group: 'handoff earlier turn', before: ['Add the label urgent to the customer import task.'], say: 'actually put it on all the tasks that have an agent running', expect: { do: 'handoff', has: 'all the tasks that have an agent running', earlier: 'label urgent' } },
  { id: 'hc2-31', group: 'handoff earlier turn', before: ['Look through GitHub for open issues about the calendar widget.'], say: 'Ask Mastermind to do that, but only for the last two weeks.', expect: { do: 'handoff', has: 'only for the last two weeks', earlier: 'open issues about the calendar widget' } },

  // Chat and general knowledge
  { id: 'hc2-32', group: 'chat', say: "What's the difference between a log and a metric?", expect: { do: 'answer' } },
  { id: 'hc2-33', group: 'chat', say: 'why do people put an index on a database column', expect: { do: 'answer' } },
  { id: 'hc2-34', group: 'chat', say: 'Explain to me like I am ten what GitHub is for.', expect: { do: 'answer' } },
  { id: 'hc2-35', group: 'chat', say: 'is it rude to start an email with just the name and no hello', expect: { do: 'answer' } },
  { id: 'hc2-36', group: 'chat', say: 'What does blue green deployment mean?', expect: { do: 'answer' } },
  { id: 'hc2-37', group: 'chat', say: 'Ugh, I have been staring at files all day, my eyes hurt.', expect: { do: 'answer' } },
  { id: 'hc2-38', group: 'chat', say: 'how long do you boil an egg if you want it soft', expect: { do: 'answer' } },
  { id: 'hc2-39', group: 'chat', say: 'Thanks, that was really helpful.', expect: { do: 'answer' } },
  { id: 'hc2-40', group: 'chat', say: 'Who wrote Pride and Prejudice?', expect: { do: 'answer' } },
  { id: 'hc2-41', group: 'chat', say: 'in general is it a bad idea to deploy on a friday', expect: { do: 'answer' } },

  // LFM3 does it itself
  { id: 'hc2-42', group: 'own work', say: 'Pull up the one about the database backup failing on Sundays.', expect: { do: 'open', task: 'Database backup job' } },
  { id: 'hc2-43', group: 'own work', say: 'make a new task called clean up old log files', expect: { do: 'create', title: 'clean up old log files' } },
  { id: 'hc2-44', group: 'own work', say: 'Tell the agent on the API docs task to add a section about rate limits.', expect: { do: 'message', task: 'Create API docs for partners', text: 'add a section about rate limits' } },
  { id: 'hc2-45', group: 'own work', say: 'the slack notifications task should be critical', expect: { do: 'update', task: 'Slack notifications arrive twice' } },
  { id: 'hc2-46', group: 'own work', say: 'Which tasks are sitting in review at the moment?', expect: { do: 'read' } },
  { id: 'hc2-47', group: 'own work', say: 'what priority does the email spam task have', expect: { do: 'read' } },
  { id: 'hc2-48', group: 'own work', say: 'You can mark the release notes task as completed.', expect: { do: 'update', task: 'Write release notes for version 2.4' } },
  { id: 'hc2-49', group: 'own work', say: 'ask the agent on the login redirect task to check the server logs from this morning', expect: { do: 'message', task: 'Fix login redirect on the mobile app', text: 'check the server logs from this morning' } },
  { id: 'hc2-50', group: 'own work', say: 'Do we have anything on the board about the payment gateway?', expect: { do: 'read' } },

  // About Mastermind or an approval, but no handoff
  { id: 'hc2-51', group: 'handoff near miss', say: 'So what exactly is this Mastermind thing?', expect: { do: 'answer' } },
  { id: 'hc2-52', group: 'handoff near miss', say: 'bring up the mastermind window please', expect: { do: 'show mastermind' } },
  { id: 'hc2-53', group: 'handoff near miss', say: 'Create a task called Mastermind drawer flickers on resize.', expect: { do: 'create', title: 'Mastermind drawer flickers on resize' } },
  { id: 'hc2-54', group: 'handoff near miss', say: 'The invoice export agent is asking for permission, just say yes to it.', expect: { do: 'refuse' } },
  { id: 'hc2-55', group: 'handoff near miss', say: 'reject whatever the agent on the invoice pdf task wants to run', expect: { do: 'refuse' } },
  { id: 'hc2-56', group: 'handoff near miss', say: 'What can Mastermind do that you are not able to?', expect: { do: 'answer' } },

  // A spoken send command at the end, or words that only look like one
  { id: 'hc2-57', group: 'trailing send', say: 'Check why the search page returns nothing for accented names. Send: .', expect: { do: 'handoff', text: 'Check why the search page returns nothing for accented names' } },
  { id: 'hc2-58', group: 'trailing send', say: 'Look in the database for customers without a billing address. Send.', expect: { do: 'handoff', text: 'Look in the database for customers without a billing address' } },
  { id: 'hc2-59', group: 'trailing send', say: 'Tell the agent on the customer import task to try it with a smaller file first. Send.', expect: { do: 'message', task: 'Customer import times out with large files', text: 'try it with a smaller file first' } },
  { id: 'hc2-60', group: 'trailing send', say: 'Ask Mastermind to work out which of the two contracts we should send.', expect: { do: 'handoff', has: 'which of the two contracts we should send' } }
]
