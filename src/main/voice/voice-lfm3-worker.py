"""
Persistent LFM3 Audio worker for 20x.

One long-lived process loads the MLX checkpoint once and keeps it warm, so a
voice turn pays for inference only, not for a Python start and a 1.7 GB model
load on every step.

Protocol: JSON lines. Requests arrive on stdin, responses and events leave on
stdout. Everything else the libraries print goes to stderr.

  -> {"id": "1", "op": "asr", "pcm16": "<base64 16 kHz mono int16>"}
  <- {"id": "1", "type": "result", "text": "...", "ms": 512}

  -> {"id": "2", "op": "chat", "messages": [...], "tools": [...], "speak": true,
      "maxTokens": 400}
  <- {"id": "2", "type": "decision", "kind": "answer" | "tool_call", "ms": 380}
  <- {"id": "2", "type": "text", "delta": "The capital"}          (speak only)
  <- {"id": "2", "type": "audio", "pcm16": "<base64 24 kHz>", "sampleRate": 24000}
  <- {"id": "2", "type": "result", "kind": "answer", "text": "...", "ms": 4100}
     or {"id": "2", "type": "result", "kind": "tool_call", "text": "<tool_call>..."}

  -> {"id": "3", "op": "tts", "text": "Created the task."}
  <- audio events, then {"id": "3", "type": "result", "text": "...", "ms": ...}

  -> {"op": "cancel", "target": "2"}     stops request 2 between two slots
  -> {"id": "4", "op": "ping"}           <- {"id": "4", "type": "result", "pong": true}

On start the worker emits {"type": "ready", "loadMs": ...} or {"type": "fatal", "message": ...}.

A chat request decides in one pass: the prompt (system prompt, tool catalogue,
history, user words) is prefilled once and the first token is sampled in text
mode. If it opens a tool call, text generation continues and the call is
returned for validation by 20x. Otherwise the reply is spoken: the same cache
continues in interleaved text+audio mode and audio is streamed while it is
generated. The system prompt and tool catalogue are prefilled once and reused.

"prefix" requires a tool: the reply is made to start with that text (the opening
of a tool call) and the model continues it. "answerOnly" skips the decision.
"""

import base64
import copy
import json
import os
import queue
import re
import sys
import threading
import time
import traceback

PROTOCOL_OUT = sys.stdout
# Libraries print progress to stdout. Only protocol lines may go there.
sys.stdout = sys.stderr
_out_lock = threading.Lock()


def emit(obj):
    line = json.dumps(obj, ensure_ascii=False)
    with _out_lock:
        PROTOCOL_OUT.write(line + "\n")
        PROTOCOL_OUT.flush()


class Cancelled(Exception):
    pass


MODEL_DIR = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("VOICE_LFM3_MODEL_DIR", "")

_started = time.perf_counter()
try:
    import numpy as np
    import mlx.core as mx
    from mlx_vlm import load
    from mlx_vlm.generate.common import generation_stream, wired_limit

    model, processor = load(MODEL_DIR)
    tokenizer = processor.tokenizer
    codec = model.codec()
    CONFIG = model.config
    FRAME_TOKEN = CONFIG.audio_out_token_id
    EOS_CODE = CONFIG.audio_eos_code
    MIXED_START = CONFIG.mixed_start_token_id
    AUDIO_START = CONFIG.audio_start_token_id
    TEXT_END = CONFIG.text_end_token_id
    SAMPLE_RATE = codec.config.sampling_rate
    TOOL_CALL_IDS = tokenizer.encode("<tool_call>", add_special_tokens=False)
except Exception as err:  # noqa: BLE001
    emit({"type": "fatal", "message": f"{type(err).__name__}: {err}"})
    traceback.print_exc()
    sys.exit(1)


# ── Cache reuse ─────────────────────────────────────────────


class _CacheProvider:
    """Lets `stream_slots` run on a cache that already holds a prompt prefix."""

    def __init__(self):
        self.next = None
        self._make = model.make_cache

    def __call__(self):
        cache, self.next = self.next, None
        return cache if cache is not None else self._make()


_provider = _CacheProvider()
object.__setattr__(model, "make_cache", _provider)

# Prompt token tuple -> cache snapshot. Two kinds are kept: the system prompts
# (with and without the tool catalogue), and the last full prompts of the
# conversation. A conversation prompt is the previous prompt plus the reply and
# the new words, so the next turn prefills only what is new.
_snapshots = {}
_SNAPSHOTS_MAX = 8


def _slots(ids, cache, mode=None, max_tokens=512, **extra):
    _provider.next = cache
    return model.stream_slots(
        mx.array([ids]),
        generation_mode=mode,
        max_tokens=max_tokens,
        temperature=0.0,
        **model.audio_sampling,
        **extra,
    )


def _prefill(ids, cache, **extra):
    """Feeds `ids` into `cache` and returns the first token sampled in text mode."""
    gen = _slots(ids, cache, mode="text", max_tokens=1, **extra)
    token, _ = next(gen)
    gen.close()
    return token


def _remember(ids, cache):
    key = tuple(ids)
    _snapshots.pop(key, None)
    while len(_snapshots) >= _SNAPSHOTS_MAX:
        _snapshots.pop(next(iter(_snapshots)))
    _snapshots[key] = copy.deepcopy(cache)


def _longest_snapshot(ids):
    """The longest remembered prompt that `ids` extends, or (0, None)."""
    best_len, best_key = 0, None
    for key in _snapshots:
        n = len(key)
        if best_len < n < len(ids) and ids[n - 1] == key[-1] and tuple(ids[:n]) == key:
            best_len, best_key = n, key
    if best_key is None:
        return 0, None
    # Most recently used last, so eviction drops the oldest.
    snapshot = _snapshots.pop(best_key)
    _snapshots[best_key] = snapshot
    return best_len, copy.deepcopy(snapshot)


def _prefixed_cache(prefix_ids):
    key = tuple(prefix_ids)
    if key in _snapshots:
        return copy.deepcopy(_snapshots[key])
    cache = model.make_cache()
    _prefill(list(prefix_ids), cache)
    _remember(prefix_ids, cache)
    return cache


def _render(messages, tools=None, generation_prompt=True):
    return tokenizer.apply_chat_template(
        messages, tools=tools or None, add_generation_prompt=generation_prompt, tokenize=False
    )


def _encode(text, audio=None):
    inputs = processor(text=text, audio=audio)
    ids = np.asarray(inputs["input_ids"]).reshape(-1).tolist()
    extra = {k: v for k, v in inputs.items() if k not in ("input_ids", "attention_mask")}
    return ids, extra


def _start(messages, tools=None, remember=True):
    """Cache with the prompt prefilled and the first text-mode token."""
    full_ids, _ = _encode(_render(messages, tools))
    cache = None
    rest = full_ids
    if messages and messages[0].get("role") == "system":
        prefix_ids, _ = _encode(_render(messages[:1], tools, generation_prompt=False))
        if len(prefix_ids) < len(full_ids) and full_ids[: len(prefix_ids)] == prefix_ids:
            if tuple(prefix_ids) not in _snapshots:
                _prefixed_cache(prefix_ids)
            n, cache = _longest_snapshot(full_ids)
            rest = full_ids[n:]
    if cache is None:
        cache = model.make_cache()
    first = _prefill(rest, cache)
    if remember and messages and messages[0].get("role") == "system" and len(messages) > 1:
        _remember(full_ids, cache)
    return cache, first


# ── Streaming audio ─────────────────────────────────────────


class AudioStreamer:
    """Decodes speech frames in small windows and emits int16 PCM as it goes.

    Each window carries a little left context so the codec's overlap-add is
    seamless, and the newest frame is held back until its neighbour exists.
    """

    LEFT = 4
    HOLD = 1

    def __init__(self, req_id, first_frames=4, every=10):
        self.req_id = req_id
        self.frames = []
        self.sent = 0
        self.first = first_frames
        self.every = every
        self.chunks = 0
        self.first_audio_ms = None

    def add(self, codes):
        self.frames.append(codes)
        ready = len(self.frames) - self.HOLD - self.sent
        if ready >= (self.first if self.chunks == 0 else self.every):
            self._flush(len(self.frames) - self.HOLD)

    def finish(self):
        if len(self.frames) > self.sent:
            self._flush(len(self.frames))

    def _flush(self, upto):
        start = max(0, self.sent - self.LEFT)
        window = mx.stack(self.frames[start:upto], axis=-1)
        audio = codec.decode(window)
        hop = len(np.asarray(audio)) // max(1, upto - start)
        pcm = np.asarray(audio, dtype=np.float32)[(self.sent - start) * hop:]
        pcm16 = (np.clip(pcm, -1.0, 1.0) * 32767).astype("<i2").tobytes()
        self.sent = upto
        self.chunks += 1
        if self.first_audio_ms is None:
            self.first_audio_ms = round((time.perf_counter() - _request_started) * 1000)
        emit({
            "id": self.req_id,
            "type": "audio",
            "pcm16": base64.b64encode(pcm16).decode("ascii"),
            "sampleRate": SAMPLE_RATE,
            "index": self.chunks - 1,
        })


_cancelled = set()
_request_started = time.perf_counter()


def _check(req_id):
    if req_id in _cancelled:
        _cancelled.discard(req_id)
        raise Cancelled()


def _speak(req_id, gen, max_seconds=None, emit_text=True):
    """Runs an interleaved/audio generator, streaming audio and text deltas."""
    streamer = AudioStreamer(req_id)
    tokens = []
    sent_text = ""
    frames = 0
    max_frames = int(max_seconds * SAMPLE_RATE / 1920) if max_seconds else None
    for token, codes in gen:
        _check(req_id)
        if codes is not None:
            if codes[0].item() != EOS_CODE:
                streamer.add(codes)
                frames += 1
                if max_frames and frames >= max_frames:
                    break
            continue
        tokens.append(token)
        text = tokenizer.decode(tokens, skip_special_tokens=True)
        if emit_text and len(text) > len(sent_text) and not text.endswith("�"):
            emit({"id": req_id, "type": "text", "delta": text[len(sent_text):]})
            sent_text = text
    gen.close()
    streamer.finish()
    return tokenizer.decode(tokens, skip_special_tokens=True).strip(), streamer


# ── Operations ──────────────────────────────────────────────


def op_asr(req):
    pcm = np.frombuffer(base64.b64decode(req["pcm16"]), dtype="<i2").astype(np.float32) / 32768.0
    if pcm.size < 1600:
        return {"text": ""}
    language = req.get("language") or ""
    system = f"Perform ASR in {language}." if language else "Perform ASR."
    messages = [{"role": "system", "content": system}, {"role": "user", "content": [{"type": "audio"}]}]
    ids, extra = _encode(_render(messages), audio=[pcm])
    tokens = []
    for token, _codes in _slots(ids, None, mode="text", max_tokens=int(req.get("maxTokens", 256)), **extra):
        _check(req["id"])
        tokens.append(token)
    return {"text": tokenizer.decode(tokens, skip_special_tokens=True).strip()}


def _starts_tool_call(token):
    return bool(TOOL_CALL_IDS) and token == TOOL_CALL_IDS[0]


def _speak_messages(messages, system):
    """The conversation under the voice-chat prompt. Task IDs are left out of
    tool results: the model would read them aloud."""
    out = [{"role": "system", "content": system}]
    for m in messages[1:]:
        if m.get("role") == "tool":
            m = {**m, "content": re.sub(r'"id":"[^"]*",?', "", m.get("content") or "")}
        if m.get("role") != "system":
            out.append(m)
    return out


def op_chat(req):
    req_id = req["id"]
    messages = req["messages"]
    tools = req.get("tools") or None
    max_tokens = int(req.get("maxTokens", 400))
    speak_system = req.get("speakSystem")
    if req.get("answerOnly") and speak_system:
        cache, first, decided_ms = None, None, 0
    else:
        cache, first = _start(messages, tools)
        _check(req_id)
        decided_ms = round((time.perf_counter() - _request_started) * 1000)

    prefix = str(req.get("prefix") or "")
    if tools and (prefix or _starts_tool_call(first)):
        emit({"id": req_id, "type": "decision", "kind": "tool_call", "ms": decided_ms})
        tokens = tokenizer.encode(prefix, add_special_tokens=False) if prefix else [first]
        for token, _codes in _slots(list(tokens), cache, mode="text", max_tokens=256):
            _check(req_id)
            tokens.append(token)
        text = tokenizer.decode(tokens, skip_special_tokens=False)
        text = text.replace("<|im_end|>", "").strip()
        return {"kind": "tool_call", "text": text, "decisionMs": decided_ms}

    emit({"id": req_id, "type": "decision", "kind": "answer", "ms": decided_ms})
    if not req.get("speak", True):
        if first is None:
            cache, first = _start(_speak_messages(messages, speak_system))
        tokens = [first]
        for token, _codes in _slots([first], cache, mode="text", max_tokens=max_tokens):
            _check(req_id)
            tokens.append(token)
        return {"kind": "answer", "text": tokenizer.decode(tokens, skip_special_tokens=True).strip()}

    # The reply is spoken in the interleaved mode the checkpoint uses for voice
    # chat. That mode answers best under its own short system prompt without
    # the tool catalogue, so the conversation is prefilled again under it (the
    # system prompt itself is cached, so only the history is new work).
    if speak_system:
        cache, _first = _start(_speak_messages(messages, speak_system))
        _check(req_id)
    speak_ready_ms = round((time.perf_counter() - _request_started) * 1000)
    text, streamer = _speak(
        req_id,
        _slots([MIXED_START], cache, mode=None, max_tokens=max_tokens),
        max_seconds=req.get("maxSeconds"),
    )
    fallback = False
    if streamer.chunks == 0 and text:
        # The audio head sometimes samples end-of-speech on its first frame
        # (audio sampling is not greedy), leaving a text-only reply. Speak the
        # text here rather than make the app ask for it in a second request.
        streamer = _tts(req_id, text)
        fallback = True
    return {"kind": "answer", "text": text, "spoken": True, "audioChunks": streamer.chunks,
            "firstAudioMs": streamer.first_audio_ms, "decisionMs": decided_ms, "speakPrefillMs": speak_ready_ms,
            "ttsFallback": fallback}


TTS_VOICE = "Perform TTS in American English using a female voice."


def _tts(req_id, text, voice=None, max_tokens=1200):
    messages = [{"role": "system", "content": voice or TTS_VOICE}, {"role": "user", "content": text}]
    cache, _first = _start(messages, remember=False)
    # The reply is the spoken text only, in audio mode.
    _spoken, streamer = _speak(req_id, _slots([AUDIO_START], cache, mode=None, max_tokens=max_tokens), emit_text=False)
    return streamer


def op_tts(req):
    text = str(req.get("text") or "").strip()
    if not text:
        return {"text": "", "audioChunks": 0}
    streamer = _tts(req["id"], text, req.get("voice"), int(req.get("maxTokens", 1200)))
    return {"text": text, "audioChunks": streamer.chunks, "firstAudioMs": streamer.first_audio_ms}


def op_warm(req):
    """Prefills the given system prompts so the first turn does not pay for them."""
    warmed = 0
    for item in req.get("prompts") or []:
        system = str(item.get("system") or "")
        if not system:
            continue
        prefix_ids, _ = _encode(_render([{"role": "system", "content": system}], item.get("tools") or None, generation_prompt=False))
        _prefixed_cache(prefix_ids)
        warmed += 1
    return {"warmed": warmed}


OPS = {"asr": op_asr, "chat": op_chat, "tts": op_tts, "warm": op_warm, "ping": lambda req: {"pong": True}}


# ── Main loop ───────────────────────────────────────────────

_requests = queue.Queue()


def _reader():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            emit({"type": "error", "message": "bad request line"})
            continue
        if req.get("op") == "cancel":
            _cancelled.add(str(req.get("target")))
            continue
        _requests.put(req)
    _requests.put(None)


def _warm_audio():
    """Generates and decodes a little audio, unsent. The first audio of a run
    otherwise pays for the audio head and codec kernels (seconds, measured)."""
    messages = [
        {"role": "system", "content": "Perform TTS in American English using a female voice."},
        {"role": "user", "content": "Hello."},
    ]
    ids, _ = _encode(_render(messages))
    frames = []
    cache = model.make_cache()
    _prefill(ids, cache)
    gen = _slots([AUDIO_START], cache, mode=None, max_tokens=24)
    for _token, codes in gen:
        if codes is not None and codes[0].item() != EOS_CODE:
            frames.append(codes)
            if len(frames) >= 15:
                break
    gen.close()
    # The two window sizes the streamer uses: the first chunk, then the rest.
    for size in (AudioStreamer.LEFT, AudioStreamer.LEFT + 10):
        if len(frames) >= size:
            mx.eval(codec.decode(mx.stack(frames[:size], axis=-1)))


def main():
    global _request_started
    # Warm the kernels once so the first real turn is not the slow one.
    try:
        with wired_limit(model, [generation_stream]), mx.stream(generation_stream):
            _prefill(_encode(_render([{"role": "user", "content": "Hi"}]))[0], model.make_cache())
            _warm_audio()
    except Exception:  # noqa: BLE001
        traceback.print_exc()
    emit({"type": "ready", "loadMs": round((time.perf_counter() - _started) * 1000), "sampleRate": SAMPLE_RATE})
    threading.Thread(target=_reader, daemon=True).start()
    while True:
        req = _requests.get()
        if req is None:
            return
        req_id = str(req.get("id", ""))
        req["id"] = req_id
        handler = OPS.get(req.get("op"))
        if handler is None:
            emit({"id": req_id, "type": "error", "message": f"unknown op {req.get('op')}"})
            continue
        if req_id in _cancelled:
            _cancelled.discard(req_id)
            emit({"id": req_id, "type": "cancelled"})
            continue
        _request_started = time.perf_counter()
        try:
            with wired_limit(model, [generation_stream]), mx.stream(generation_stream):
                result = handler(req)
            result.update({"id": req_id, "type": "result", "ms": round((time.perf_counter() - _request_started) * 1000)})
            emit(result)
        except Cancelled:
            emit({"id": req_id, "type": "cancelled"})
        except Exception as err:  # noqa: BLE001
            traceback.print_exc()
            emit({"id": req_id, "type": "error", "message": f"{type(err).__name__}: {err}"[:2000]})
        finally:
            mx.clear_cache()


if __name__ == "__main__":
    main()
