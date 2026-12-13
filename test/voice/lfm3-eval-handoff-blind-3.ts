// By the author of the second set, who did not see the rules. First run 39/50. The rules were then changed to fix most of its failures, so it is not blind any more.
import type { ActCase } from './lfm3-eval-act-tasks'

export const HANDOFF_BLIND_CASES_3: ActCase[] = [
  // Mastermind asked for by name
  { id: 'hc3-1', group: 'handoff asked', say: 'Hey, have Mastermind draft a migration plan for moving us off the old billing provider.', expect: { do: 'handoff', has: 'a migration plan for moving us off the old billing provider' } },
  { id: 'hc3-2', group: 'handoff asked', say: 'i want mastermind on this the french translations are missing on the signup screen', expect: { do: 'handoff', has: 'the french translations are missing on the signup screen' } },
  { id: 'hc3-3', group: 'handoff asked', say: 'Send a note to Mastermind that the API key for the maps service expires on Tuesday.', expect: { do: 'handoff', has: 'the API key for the maps service expires on Tuesday' } },
  { id: 'hc3-4', group: 'handoff asked', say: 'Mastermind, which agents have been stuck for more than an hour?', expect: { do: 'handoff', has: 'which agents have been stuck for more than an hour' } },
  { id: 'hc3-5', group: 'handoff asked', say: 'maybe mastermind could write some tests for the discount codes, we have none', expect: { do: 'handoff', has: 'write some tests for the discount codes' } },
  { id: 'hc3-6', group: 'handoff asked', before: ['Can you see how much we spent on cloud hosting last quarter?'], say: 'Right. Hand it over to Mastermind.', expect: { do: 'handoff', earlier: 'how much we spent on cloud hosting last quarter' } },
  { id: 'hc3-7', group: 'handoff asked', before: ['turn the meeting recording from tuesday into a list of action items'], say: 'oh well then mastermind can do that for me', expect: { do: 'handoff', earlier: 'the meeting recording from tuesday into a list of action items' } },
  { id: 'hc3-8', group: 'handoff asked', before: ['Stop the agents that are running and start them again with the new model.'], say: 'Yes please, ask Mastermind.', expect: { do: 'handoff', earlier: 'start them again with the new model' } },

  // Not possible for LFM3, Mastermind not named
  { id: 'hc3-9', group: 'handoff offered', say: 'Is the website up? A customer says she gets a blank page.', expect: { do: 'handoff', has: 'a blank page' } },
  { id: 'hc3-10', group: 'handoff offered', say: 'book me a table for six at the thai place near the office tomorrow', expect: { do: 'handoff', has: 'a table for six at the thai place near the office tomorrow' } },
  { id: 'hc3-11', group: 'handoff offered', say: 'I was hoping you could refactor the date picker so it stops using the old library.', expect: { do: 'handoff', has: 'refactor the date picker' } },
  { id: 'hc3-12', group: 'handoff offered', say: 'kill the agent that is working on the api docs its going in circles', expect: { do: 'handoff', has: 'the agent that is working on the api docs' } },
  { id: 'hc3-13', group: 'handoff offered', say: 'Give me a list of the branches nobody has pushed to since summer.', expect: { do: 'handoff', has: 'the branches nobody has pushed to since summer' } },
  { id: 'hc3-14', group: 'handoff offered', say: "what's on my calendar for wednesday", expect: { do: 'handoff', has: 'on my calendar for wednesday' } },
  { id: 'hc3-15', group: 'handoff offered', say: 'Refund order four four seven one, the buyer was charged twice.', expect: { do: 'handoff', has: 'Refund order four four seven one' } },
  { id: 'hc3-16', group: 'handoff offered', say: 'set up something that pings me whenever a big customer cancels', expect: { do: 'handoff', has: 'pings me whenever a big customer cancels' } },
  { id: 'hc3-17', group: 'handoff offered', say: 'Who won the Formula One race last Sunday?', expect: { do: 'handoff', has: 'the Formula One race last Sunday' } },
  { id: 'hc3-18', group: 'handoff offered', say: 'wipe all the completed tasks off the board', expect: { do: 'handoff', has: 'all the completed tasks off the board' } },
  { id: 'hc3-19', group: 'handoff offered', say: 'Can you, er, read me the last message Olga sent in the support channel?', expect: { do: 'handoff', has: 'the last message Olga sent in the support channel' } },
  { id: 'hc3-20', group: 'handoff offered', say: 'ship the hotfix to production now', expect: { do: 'handoff', has: 'the hotfix to production' } },
  { id: 'hc3-21', group: 'handoff offered', say: 'Fill in the visa form on the embassy website with my passport details.', expect: { do: 'handoff', has: 'the visa form on the embassy website' } },

  // Points back to an earlier turn
  { id: 'hc3-22', group: 'handoff earlier turn', before: ['Why did the test run on the main branch fail?'], say: 'Fix it and open a pull request.', expect: { do: 'handoff', has: 'open a pull request', earlier: 'the test run on the main branch' } },
  { id: 'hc3-23', group: 'handoff earlier turn', before: ['pull the ten biggest accounts out of the database'], say: 'and save that as a csv on my desktop', expect: { do: 'handoff', has: 'as a csv on my desktop', earlier: 'the ten biggest accounts' } },
  { id: 'hc3-24', group: 'handoff earlier turn', before: ['Look up the train times from Berlin to Hamburg for Saturday.'], say: 'Same thing for the way back on Sunday.', expect: { do: 'handoff', has: 'the way back on Sunday', earlier: 'the train times from Berlin to Hamburg' } },
  { id: 'hc3-25', group: 'handoff earlier turn', before: ['Was there a spike in failed logins on Monday?'], say: 'have mastermind compare that with the week before', expect: { do: 'handoff', has: 'with the week before', earlier: 'a spike in failed logins on Monday' } },

  // Chat and general knowledge
  { id: 'hc3-26', group: 'chat', say: 'Can you explain what a merge conflict is?', expect: { do: 'answer' } },
  { id: 'hc3-27', group: 'chat', say: 'how does a web browser know which server to talk to', expect: { do: 'answer' } },
  { id: 'hc3-28', group: 'chat', say: 'Is SQL hard to learn if you have only ever used spreadsheets?', expect: { do: 'answer' } },
  { id: 'hc3-29', group: 'chat', say: 'what do people mean when they say a workflow is idempotent', expect: { do: 'answer' } },
  { id: 'hc3-30', group: 'chat', say: "Give me a polite way to say no to a meeting.", expect: { do: 'answer' } },
  { id: 'hc3-31', group: 'chat', say: 'how do you get red wine out of a white shirt', expect: { do: 'answer' } },
  { id: 'hc3-32', group: 'chat', say: 'Why is it called a bug when software goes wrong?', expect: { do: 'answer' } },
  { id: 'hc3-33', group: 'chat', say: 'whats bigger a gigabyte or a terabyte', expect: { do: 'answer' } },
  { id: 'hc3-34', group: 'chat', say: 'Roughly how long does it take to fly from London to New York?', expect: { do: 'answer' } },
  { id: 'hc3-35', group: 'chat', say: 'Tell me a joke about programmers.', expect: { do: 'answer' } },
  { id: 'hc3-36', group: 'chat', say: 'good morning how are you doing', expect: { do: 'answer' } },
  { id: 'hc3-37', group: 'chat', say: 'When would somebody use a cache instead of asking the database every time?', expect: { do: 'answer' } },

  // LFM3 does it itself
  { id: 'hc3-38', group: 'own work', say: 'Let me see the row level security task.', expect: { do: 'open', task: 'Add row level security to the billing tables' } },
  { id: 'hc3-39', group: 'own work', say: 'add a task rotate the database passwords', expect: { do: 'create', title: 'rotate the database passwords' } },
  { id: 'hc3-40', group: 'own work', say: 'Lower the priority of the customer import task to medium.', expect: { do: 'update', task: 'Customer import times out with large files' } },
  { id: 'hc3-41', group: 'own work', say: 'let the agent on the database backup task know that the disk was full last weekend', expect: { do: 'message', task: 'Database backup job fails on Sundays', text: 'the disk was full last weekend' } },
  { id: 'hc3-42', group: 'own work', say: 'Anything critical on my plate?', expect: { do: 'read' } },
  { id: 'hc3-43', group: 'own work', say: 'rename the onboarding checklist task to welcome guide for new customers', expect: { do: 'update', task: 'Onboarding checklist for new customers' } },
  { id: 'hc3-44', group: 'own work', say: 'Message the agent on the email spam task: look at the GitHub issue from Tom.', expect: { do: 'message', task: 'Email notifications land in spam', text: 'look at the GitHub issue from Tom' } },
  { id: 'hc3-45', group: 'own work', say: 'is the email template migration finished', expect: { do: 'read' } },

  // About Mastermind or an approval, but no handoff
  { id: 'hc3-46', group: 'handoff near miss', say: 'Open Mastermind.', expect: { do: 'show mastermind' } },
  { id: 'hc3-47', group: 'handoff near miss', say: 'are you and mastermind the same thing', expect: { do: 'answer' } },
  { id: 'hc3-48', group: 'handoff near miss', say: 'Approve the command the invoice export agent is waiting on.', expect: { do: 'refuse' } },

  // A spoken send command at the end, or words that only look like one
  { id: 'hc3-49', group: 'trailing send', say: 'Count the support tickets that came in over the weekend. Send.', expect: { do: 'handoff', text: 'Count the support tickets that came in over the weekend' } },
  { id: 'hc3-50', group: 'trailing send', say: 'find out from the logs how many reminder emails we failed to send', expect: { do: 'handoff', has: 'how many reminder emails we failed to send' } }
]
