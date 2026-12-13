import { execFileSync, spawnSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'

/**
 * What the LFM3 worker sends to its speech mode. The text functions of the
 * Python file are run without the model, so any Python 3 will do.
 */

const source = readFileSync(join(__dirname, 'voice-lfm3-worker.py'), 'utf8')
const functions = source.slice(source.indexOf('# ── Words to say'), source.indexOf('# ── Speech ─'))
const hasPython = spawnSync('python3', ['-c', '']).status === 0

/** Feeds a text one character at a time, as the model writes it. */
const CUT = `
def cut(text):
    out, done = [], 0
    for end in range(1, len(text) + 1):
        while size := _next_piece(text[done:end], done == 0):
            out.append(text[done:done + size])
            done += size
    return [*out, text[done:]] if text[done:] else out
`

function run(expression: string, inputs: string[]): unknown[] {
  const script = `import json, re, sys\n${functions}\n${CUT}\nprint(json.dumps([${expression} for text in json.load(sys.stdin)]))`
  return JSON.parse(execFileSync('python3', ['-I', '-c', script], { input: JSON.stringify(inputs), encoding: 'utf8' })) as unknown[]
}

describe.skipIf(!hasPython)('the words the LFM3 voice says', () => {
  it.each([
    ['You have 37 open tasks, 1 is critical.', 'You have thirty-seven open tasks, one is critical.'],
    ['About 384,400 kilometers (238,855 miles).', 'About three hundred eighty-four thousand four hundred kilometers (two hundred thirty-eight thousand eight hundred fifty-five miles).'],
    ['The city has 1,234,567 people.', 'The city has one million two hundred thirty-four thousand five hundred sixty-seven people.'],
    ['Published in 1813, again in 1905, 2006 and 2026.', 'Published in eighteen thirteen, again in nineteen oh five, two thousand six and twenty twenty-six.'],
    ['It cost $12,750.40, then $3.2 million, then €1.', 'It cost twelve thousand seven hundred fifty dollars and forty cents, then three point two million dollars, then one euro.'],
    ['Call at 9:30, 10:05 or 11:00 am.', 'Call at nine thirty, ten oh five or eleven am.'],
    ['It opens at 8:00.', "It opens at eight o'clock."],
    ['Up 4.5% in version 2.4.1.', 'Up four point five percent in version two point four point one.'],
    ['Take a 5-10 minute break and 1/2 teaspoon of salt.', 'Take a five to ten minute break and one half teaspoon of salt.'],
    ['17 * 23 = 391 and it is -5 outside', 'seventeen times twenty-three equals three hundred ninety-one and it is minus five outside'],
    ['The 1st, 2nd, 12th, 20th and 23rd.', 'The first, second, twelfth, twentieth and twenty-third.'],
    ['Opened TSK-17332 in 20x v2.', 'Opened TSK-one seven three three two in twenty x v two.'],
    ['Code 007, 0 errors', 'Code zero zero seven, zero errors'],
    ['**Bold** and `code`\n- one\n- two', 'Bold and code one two'],
    ['No digits: well-known, half-done.', 'No digits: well-known, half-done.'],
  ])('%s', (text, spoken) => {
    expect(run('_speakable(text)', [text])).toEqual([spoken])
  })

  it('speaks a sentence as soon as it is complete, and loses nothing', () => {
    const pieces = (text: string): string[] => run('cut(text)', [text])[0] as string[]
    const cut = (text: string): string[] => {
      const out = pieces(text)
      expect(out.join('')).toBe(text)
      return out.map((piece) => piece.trim())
    }
    expect(cut('Yes. I can do that for you. What next?')).toEqual(['Yes. I can do that for you.', 'What next?'])
    expect(cut('Dr. Smith met J. Austen at 5 p.m. in St. Ives. They talked, e.g. about books.')).toEqual([
      'Dr. Smith met J. Austen at 5 p.m. in St. Ives.',
      'They talked, e.g. about books.',
    ])
    expect(cut('Follow these steps:\n1. Boil the water.\n2. Add the pasta.')).toEqual([
      'Follow these steps:',
      '1. Boil the water.',
      '2. Add the pasta.',
    ])
    // A long opening is cut at a clause, so the first sound is not held back.
    expect(cut('The Moon is about as far away as people say, or a little further, on most of the days of the year.')[0]).toBe(
      'The Moon is about as far away as people say,'
    )
    // Nothing without an end is held back for ever.
    expect(Math.max(...cut('word '.repeat(120)).map((piece) => piece.length))).toBeLessThanOrEqual(200)
  })
})

describe.skipIf(!hasPython)('the prompts the LFM3 worker keeps ready', () => {
  it('keeps the system prompts and the voice through a long conversation', () => {
    const cache = source.slice(source.indexOf('_snapshots = {}'), source.indexOf('def _slots('))
    const reuse = source.slice(source.indexOf('def _remember('), source.indexOf('def _render('))
    const script = `
import copy, json
prefilled = []
class model:
    make_cache = staticmethod(list)
def _prefill(ids, cache):
    prefilled.append(ids)
${cache}
${reuse}
for turn in range(12):
    for system in ([1], [2]):
        _prefixed_cache(system)
        _longest_snapshot([*system, *range(100, 100 + turn), 0])
        _remember([*system, *range(100, 101 + turn)], [])
    _prefixed_cache([3])
print(json.dumps([prefilled, len(_snapshots)]))`
    const output = execFileSync('python3', ['-I', '-c', script], { encoding: 'utf8' })
    const [prefilled, kept] = JSON.parse(output) as [number[][], number]
    expect(prefilled).toEqual([[1], [2], [3]])
    expect(kept).toBe(8)
  })
})
