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
      "voice": "female", "maxTokens": 400}
  <- {"id": "2", "type": "decision", "kind": "answer" | "tool_call", "ms": 380}
  <- {"id": "2", "type": "text", "delta": "The capital"}          (speak only)
  <- {"id": "2", "type": "audio", "pcm16": "<base64 24 kHz>", "sampleRate": 24000}
  <- {"id": "2", "type": "result", "kind": "answer", "text": "...", "ms": 4100}
     or {"id": "2", "type": "result", "kind": "tool_call", "text": "<tool_call>..."}

  -> {"id": "3", "op": "tts", "text": "Created the task.", "voice": "female"}
  <- audio events, then {"id": "3", "type": "result", "text": "...", "ms": ...}

  -> {"op": "cancel", "target": "2"}     stops request 2 between two slots
  -> {"id": "4", "op": "ping"}           <- {"id": "4", "type": "result", "pong": true}

On start the worker emits {"type": "ready", "loadMs": ...} or {"type": "fatal", "message": ...}.

A chat request decides in one pass: the prompt (system prompt, tool catalogue,
history, user words) is prefilled once and the first token is sampled in text
mode. If it opens a tool call, text generation continues and the call is
returned for validation by 20x. Otherwise the reply is written and spoken one
sentence at a time, and audio is streamed while it is generated. The system
prompt and tool catalogue are prefilled once and reused.

All speech is made in the checkpoint's TTS mode. Its system prompt names a
"female" or a "male" voice, and each is one steady speaker. The interleaved
text+audio mode of the checkpoint has no such choice: it picks a speaker for
every reply, mostly a woman, sometimes a man, and ignores a voice in the prompt.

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
    AUDIO_START = CONFIG.audio_start_token_id
    END_IDS = {CONFIG.text_end_token_id, *np.atleast_1d(CONFIG.eos_token_id).tolist()}
    THINK_IDS = tokenizer.encode("<think>", add_special_tokens=False)[:1]
    SAMPLE_RATE = codec.config.sampling_rate
    TOOL_CALL_IDS = tokenizer.encode("<tool_call>", add_special_tokens=False)
    # A spoken reply is words only: reasoning or a tool call would be read aloud.
    NOT_SPOKEN_IDS = [*THINK_IDS, *TOOL_CALL_IDS[:1]]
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

# Text tokens the next generator may not write. Read once, when it starts.
_never_written = model.placeholder_token_ids()
_suppressed = []
object.__setattr__(model, "placeholder_token_ids", lambda: [*_never_written, *_suppressed])

# Prompt token tuple -> cache snapshot. Two kinds are kept: the system prompts
# (with and without the tool catalogue), and the last full prompts of the
# conversation. A conversation prompt is the previous prompt plus the reply and
# the new words, so the next turn prefills only what is new.
_snapshots = {}
_SNAPSHOTS_MAX = 8


def _slots(ids, cache, mode=None, max_tokens=512, suppress=(), **extra):
    _provider.next = cache
    _suppressed[:] = suppress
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


def _recall(key):
    """A copy of a snapshot. Most recently used last, so eviction drops the oldest."""
    snapshot = _snapshots.pop(key)
    _snapshots[key] = snapshot
    return copy.deepcopy(snapshot)


def _longest_snapshot(ids):
    """The longest remembered prompt that `ids` extends, or (0, None)."""
    best_len, best_key = 0, None
    for key in _snapshots:
        n = len(key)
        if best_len < n < len(ids) and ids[n - 1] == key[-1] and tuple(ids[:n]) == key:
            best_len, best_key = n, key
    if best_key is None:
        return 0, None
    return best_len, _recall(best_key)


def _prefixed_cache(prefix_ids):
    key = tuple(prefix_ids)
    if key in _snapshots:
        return _recall(key)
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


def _start(messages, tools=None, suppress=()):
    """Cache with the prompt prefilled and the first text-mode token."""
    full_ids, _ = _encode(_render(messages, tools))
    cache = None
    rest = full_ids
    if messages and messages[0].get("role") == "system":
        prefix_ids, _ = _encode(_render(messages[:1], tools, generation_prompt=False))
        if len(prefix_ids) < len(full_ids) and full_ids[: len(prefix_ids)] == prefix_ids:
            # Also marks the system prompt as used: a long conversation must not
            # push it out, or the next conversation waits for it again.
            _prefixed_cache(prefix_ids)
            n, cache = _longest_snapshot(full_ids)
            rest = full_ids[n:]
    if cache is None:
        cache = model.make_cache()
    first = _prefill(rest, cache, suppress=suppress)
    if messages and messages[0].get("role") == "system" and len(messages) > 1:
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

    def __init__(self, req_id, first_frames=4, every=10, index=0):
        self.req_id = req_id
        self.frames = []
        self.sent = 0
        self.first = first_frames
        self.every = every
        self.index = index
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
            "index": self.index + self.chunks - 1,
        })


_cancelled = set()
_request_started = time.perf_counter()


def _check(req_id):
    if req_id in _cancelled:
        _cancelled.discard(req_id)
        raise Cancelled()


# ── Words to say ────────────────────────────────────────────
# Plain text functions, tested on their own in voice-lfm3-worker-text.test.ts.

_ONES = ("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen "
         "seventeen eighteen nineteen").split()
_TENS = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split()
_SCALES = ((10**9, "billion"), (10**6, "million"), (1000, "thousand"))
_ORDINALS = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth", "nine": "ninth",
             "twelve": "twelfth"}
_FRACTIONS = {"1/2": "one half", "1/3": "one third", "2/3": "two thirds", "1/4": "one quarter", "3/4": "three quarters"}
_CURRENCIES = {"$": ("dollar", "cent"), "€": ("euro", "cent"), "£": ("pound", "penny")}
_NUMBER = r"\d{1,3}(?:,\d{3})+|\d+"


def _cardinal(n):
    if n < 20:
        return _ONES[n]
    if n < 100:
        return _TENS[n // 10] + (f"-{_ONES[n % 10]}" if n % 10 else "")
    if n < 1000:
        return f"{_ONES[n // 100]} hundred" + (f" {_cardinal(n % 100)}" if n % 100 else "")
    for size, name in _SCALES:
        if n >= size:
            return f"{_cardinal(n // size)} {name}" + (f" {_cardinal(n % size)}" if n % size else "")


def _digits(text):
    return " ".join(_ONES[int(d)] for d in text)


def _integer(text):
    """A whole number as it is said: 1813 is a year, 007 is three digits."""
    plain = text.replace(",", "")
    n = int(plain)
    if len(plain) > 12 or (len(plain) > 1 and plain[0] == "0"):
        return _digits(plain)
    if plain == text and 1100 <= n < 2100 and not 2000 <= n < 2010:
        rest = n % 100
        return f"{_cardinal(n // 100)} " + ("hundred" if not rest else f"oh {_ONES[rest]}" if rest < 10 else _cardinal(rest))
    return _cardinal(n)


def _ordinal(n):
    words = _cardinal(n)
    head, last = re.match(r"(.*?)([a-z]+)$", words).groups()
    return head + _ORDINALS.get(last, f"{last[:-1]}ieth" if last.endswith("y") else f"{last}th")


def _decimal(match):
    whole, parts = match[1], match[2].split(".")[1:]
    return _cardinal(int(whole.replace(",", ""))) + "".join(f" point {_digits(part)}" for part in parts)


def _money(match):
    unit, small = _CURRENCIES[match[1]]
    whole, cents, scale = int(match[2].replace(",", "")), match[3], match[4]
    if scale:
        return f"{_cardinal(whole)}{f' point {_digits(cents)}' if cents else ''} {scale} {unit}s"
    words = f"{_cardinal(whole)} {unit}{'' if whole == 1 else 's'}"
    if cents and len(cents) == 2 and int(cents):
        small = small if int(cents) == 1 else "pence" if small == "penny" else f"{small}s"
        words += f" and {_cardinal(int(cents))} {small}"
    elif cents and len(cents) != 2:
        words = f"{_cardinal(whole)} point {_digits(cents)} {unit}s"
    return words


def _clock(match):
    hour, minute = int(match[1]), match[2]
    if minute == "00":
        return _cardinal(hour) if match[3] else f"{_cardinal(hour)} o'clock"
    return f"{_cardinal(hour)} {'oh ' + _ONES[int(minute)] if minute[0] == '0' else _cardinal(int(minute))}"


def _spell_numbers(text):
    """Numbers as English words. In TTS mode the model misreads digits, also
    short ones ("37" became "thirteen"). It reads words without a mistake."""
    if not re.search(r"\d", text):
        return text
    for sign, word in (("*", "times"), ("×", "times"), ("+", "plus"), ("=", "equals")):
        text = re.sub(rf"(?<=\d)\s*{re.escape(sign)}\s*(?=\d)", f" {word} ", text)
    text = re.sub(r"(?<![\d/])([123]/[234])(?![\d/])", lambda m: _FRACTIONS.get(m[1], m[1]), text)
    text = re.sub(r"([$€£])\s?(" + _NUMBER + r")(?:\.(\d+))?(?:\s(thousand|million|billion|trillion)\b)?", _money, text)
    text = re.sub(r"\b([01]?\d|2[0-3]):([0-5]\d)\b(?!:)(?=(\s?[ap]\.?m\b)?)", _clock, text, flags=re.IGNORECASE)
    text = re.sub(r"(?<=\d)\s?%", " percent", text)
    # A range, but not a date such as 2026-07-20 or an ID such as TSK-173-2.
    text = re.sub(r"(?<![\w.-])(\d[\d,.]*)\s?[-–]\s?(?=\d[\d,.]*(?![\w-]))", r"\1 to ", text)
    text = re.sub(r"(?<![\w.)])[-−](?=\d)", "minus ", text)
    # The number of an ID is read digit by digit: TSK-17332.
    text = re.sub(r"(?<=[A-Za-z]-)\d{3,}\b", lambda m: _digits(m[0]), text)
    text = re.sub(r"\b(\d{1,4})(?:st|nd|rd|th)\b", lambda m: _ordinal(int(m[1])), text)
    text = re.sub(r"(" + _NUMBER + r")((?:\.\d+)+)", _decimal, text)
    # "20x" and "v2" keep their letters as a word of their own.
    text = re.sub(rf"(?<=[A-Za-z])(?={_NUMBER})", " ", text)
    return re.sub(rf"({_NUMBER})(?=([A-Za-z])?)", lambda m: _integer(m[1]) + (" " if m[2] else ""), text)


def _speakable(text):
    """The words to say: no Markdown, and numbers spelled out."""
    text = re.sub(r"(^|\n)\s*[-•]\s+", r"\1", text)
    text = re.sub(r"[*`#]+", "", _spell_numbers(text))
    return re.sub(r"\s+", " ", text).strip()


# The first sound waits for the first piece, so a long opening is cut at a clause.
_LEAD_IN_CHARS = 60
_MIN_PIECE_CHARS = 12
_MAX_PIECE_CHARS = 200
_SENTENCE_END = re.compile(r"[.!?…]+[\"'”’)\]]*\s+|\n+")
# A full stop that does not end a sentence: "Dr.", "e.g.", "J.", "1." in a list.
_NOT_AN_END = re.compile(r"(?:\b(?:mr|mrs|ms|dr|st|vs|prof|approx|[a-z])|(?:^|\n)\s*\d+)\.\s+$", re.IGNORECASE)


def _next_piece(text, first):
    """Length of the piece at the start of `text` that can be spoken, or 0."""
    for match in _SENTENCE_END.finditer(text):
        end = match.end()
        if len(text[:end].strip()) >= _MIN_PIECE_CHARS and not _NOT_AN_END.search(text[:end]):
            return end
    limit = _LEAD_IN_CHARS if first else _MAX_PIECE_CHARS
    if len(text) <= limit:
        return 0
    clause = max(text.rfind(mark, 0, limit) for mark in (", ", "; ", ": "))
    if clause >= limit // 3:
        return clause + 2
    return 0 if first and len(text) <= _MAX_PIECE_CHARS else text.rfind(" ", 0, limit) + 1


# ── Speech ──────────────────────────────────────────────────

VOICES = ("female", "male")
DEFAULT_VOICE = "female"
# Speech sometimes ends on its first frame (audio sampling is not greedy).
TTS_ATTEMPTS = 3


def _voice(req):
    voice = req.get("voice")
    return voice if voice in VOICES else DEFAULT_VOICE


def _tts_system(voice):
    return f"Perform TTS in American English using a {voice} voice."


class Speaker:
    """Says the sentences of one request in one voice, as one audio stream."""

    def __init__(self, req_id, voice, max_tokens=1200):
        self.req_id = req_id
        system = [{"role": "system", "content": _tts_system(voice)}]
        self.system = system
        self.prefix, _ = _encode(_render(system, generation_prompt=False))
        self.max_tokens = max_tokens
        self.chunks = 0
        self.frames = 0
        self.first_audio_ms = None

    @property
    def seconds(self):
        return self.frames * 1920 / SAMPLE_RATE

    def say(self, text):
        text = _speakable(text)
        if not text:
            return
        ids, _ = _encode(_render([*self.system, {"role": "user", "content": text}]))
        for _attempt in range(TTS_ATTEMPTS):
            cache = _prefixed_cache(self.prefix)
            streamer = AudioStreamer(self.req_id, index=self.chunks)
            gen = _slots([*ids[len(self.prefix):], AUDIO_START], cache, mode=None, max_tokens=self.max_tokens)
            for _token, codes in gen:
                _check(self.req_id)
                if codes is not None and codes[0].item() != EOS_CODE:
                    streamer.add(codes)
            gen.close()
            streamer.finish()
            if streamer.chunks:
                break
        self.chunks += streamer.chunks
        self.frames += len(streamer.frames)
        if self.first_audio_ms is None:
            self.first_audio_ms = streamer.first_audio_ms


def _speak_reply(req_id, tokens, speaker, max_seconds=None):
    """Writes the reply with `tokens` and speaks each sentence once it is there.
    Returns the words that were spoken: a reply that is too long ends after a
    sentence."""
    ids = []
    text = ""
    spoken = 0
    for token in tokens:
        _check(req_id)
        ids.append(token)
        now = tokenizer.decode(ids, skip_special_tokens=True)
        if len(now) <= len(text) or now.endswith("\ufffd"):
            continue
        emit({"id": req_id, "type": "text", "delta": now[len(text):]})
        text = now
        while size := _next_piece(text[spoken:], spoken == 0):
            speaker.say(text[spoken:spoken + size])
            spoken += size
            if max_seconds and speaker.seconds >= max_seconds:
                return text[:spoken].strip()
    speaker.say(text[spoken:])
    return text.strip()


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

    # The spoken reply has its own short system prompt without the tool
    # catalogue, so the conversation is prefilled again under it (the system
    # prompt itself is cached, so only the history is new work).
    if speak_system:
        cache, first = _start(_speak_messages(messages, speak_system), suppress=NOT_SPOKEN_IDS)
        _check(req_id)
    speak_ready_ms = round((time.perf_counter() - _request_started) * 1000)
    speaker = Speaker(req_id, _voice(req))
    text = _speak_reply(req_id, _reply_tokens(first, cache, max_tokens), speaker, req.get("maxSeconds"))
    return {"kind": "answer", "text": text, "spoken": True, "audioChunks": speaker.chunks,
            "firstAudioMs": speaker.first_audio_ms, "decisionMs": decided_ms, "speakPrefillMs": speak_ready_ms}


def _reply_tokens(first, cache, max_tokens):
    """The words of a spoken reply."""
    yield first
    if first in END_IDS:
        return
    for token, _codes in _slots([first], cache, mode="text", max_tokens=max_tokens, suppress=NOT_SPOKEN_IDS):
        yield token


def op_tts(req):
    text = str(req.get("text") or "").strip()
    if not text:
        return {"text": "", "audioChunks": 0}
    speaker = Speaker(req["id"], _voice(req), int(req.get("maxTokens", 1200)))
    speaker.say(text)
    return {"text": text, "audioChunks": speaker.chunks, "firstAudioMs": speaker.first_audio_ms}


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
        {"role": "system", "content": _tts_system(DEFAULT_VOICE)},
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
