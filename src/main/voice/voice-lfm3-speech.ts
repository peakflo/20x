/**
 * The LFM3 voice for spoken answers, backed by the persistent LFM3 worker.
 *
 * It mirrors the part of `VoiceTtsWorkerClient` that `VoiceSpeechService` uses
 * (speak / append / finish / cancel, and `chunk` / `done` / `error` events), so
 * the speech service treats it as just another engine. Sentences of one
 * passage are synthesised in order through the warm worker; audio is streamed
 * to the renderer as it is produced. Nothing spawns a process per sentence.
 */

import { EventEmitter } from 'events'
import type { Lfm3Voice } from '../../shared/voice-tts'
import type { Lfm3WorkerClient } from './voice-lfm3-worker-client'
import type { VoiceTtsChunk, VoiceTtsSpeakRequest } from './voice-tts-worker-client'

interface Passage {
  speechId: string
  /** Fixed for the whole passage: a new choice starts with the next one. */
  voice: Lfm3Voice
  queue: string[]
  open: boolean
  index: number
  running: boolean
  abort: AbortController
}

export class Lfm3SpeechBackend extends EventEmitter {
  private passage: Passage | null = null

  constructor(private readonly client: () => Lfm3WorkerClient | null) {
    super()
  }

  speak(request: Pick<VoiceTtsSpeakRequest, 'speechId' | 'sentences' | 'open'> & { voice: Lfm3Voice }): void {
    this.cancelCurrent()
    this.passage = {
      speechId: request.speechId,
      voice: request.voice,
      queue: [...request.sentences],
      open: Boolean(request.open),
      index: 0,
      running: false,
      abort: new AbortController(),
    }
    void this.pump()
  }

  append(speechId: string, sentences: string[]): void {
    const passage = this.passage
    if (!passage || passage.speechId !== speechId) return
    passage.queue.push(...sentences)
    void this.pump()
  }

  finish(speechId: string): void {
    const passage = this.passage
    if (!passage || passage.speechId !== speechId) return
    passage.open = false
    void this.pump()
  }

  cancel(speechId: string): void {
    const passage = this.passage
    if (!passage || passage.speechId !== speechId) return
    this.cancelCurrent()
    this.emit('done', speechId, true)
  }

  private cancelCurrent(): void {
    const passage = this.passage
    this.passage = null
    passage?.abort.abort()
  }

  private async pump(): Promise<void> {
    const passage = this.passage
    if (!passage || passage.running) return
    passage.running = true
    try {
      while (this.passage === passage) {
        const sentence = passage.queue.shift()
        if (sentence === undefined) {
          if (!passage.open) {
            this.passage = null
            this.emit('done', passage.speechId, false)
          }
          return
        }
        const client = this.client()
        if (!client) throw new Error('The LFM3 voice is not loaded.')
        await client.tts(sentence, passage.voice, {
          signal: passage.abort.signal,
          onAudio: (chunk) => {
            if (this.passage !== passage) return
            this.emit('chunk', {
              speechId: passage.speechId,
              index: passage.index++,
              pcm: chunk.pcm,
              sampleRate: chunk.sampleRate,
              text: sentence,
            } satisfies VoiceTtsChunk)
          },
        })
      }
    } catch (err) {
      if (this.passage !== passage) return
      this.passage = null
      this.emit('error', err instanceof Error ? err.message : String(err), passage.speechId)
    } finally {
      passage.running = false
    }
  }
}
