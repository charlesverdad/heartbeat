#!/usr/bin/env python3
"""LLM provider for the subtitle service: translation batches and the ASR resolver.

The CLI skill has the session's own model do this work. A service has no
session, so the runner calls a model through here. Three backends, same
interface, chosen by name:

    worker  The runner's default. The request goes to the website's Worker
            (JobClient.llm), which holds the Azure OpenAI key, enforces the
            per-job token budget and forwards it. The computer running this
            holds no key at all.
    azure   Azure OpenAI chat completions. AZURE_OPENAI_ENDPOINT,
            AZURE_OPENAI_DEPLOYMENT, AZURE_OPENAI_KEY (optional
            AZURE_OPENAI_API_VERSION).
    claude  Anthropic Messages API over plain https (the SDK would add nothing
            here and is not installed on the runner). ANTHROPIC_API_KEY;
            model from the argument or CLAUDE_MODEL, default DEFAULT_CLAUDE_MODEL.

Keys come from the environment only (the runner loads them from the keychain),
are never read from files and never appear in an error or a log line. HTTP is
injectable (`http=`) so tests run with no network.
"""
import json, os, pathlib, re, sys, threading, time, urllib.request, urllib.error

HERE = pathlib.Path(__file__).parent
DEFAULT_CLAUDE_MODEL = "claude-opus-5-5"
AZURE_API_VERSION = "2024-10-21"

class ProviderError(RuntimeError):
    pass

def urllib_http(url, headers, body, timeout=300):
    """Default transport: POST bytes, return (status, bytes). Never raises on HTTP status."""
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()

def _env(name):
    v = os.environ.get(name)
    if not v:
        raise ProviderError(f"{name} is not set")
    return v

class Provider:
    """complete(system, user) -> text. Subclasses build the request and parse the reply."""
    name = "base"

    def __init__(self, http=None, sleep=time.sleep, retries=3):
        self.http, self.sleep, self.retries = http or urllib_http, sleep, retries
        self.usage = {"input": 0, "output": 0}      # running token totals, for per-job cost logs
        self._lock, self._tl = threading.Lock(), threading.local()
        # The runner's spend guard. before_call() runs ahead of every paid request (retries
        # included) and may raise to stop it; after_call(tokens) runs with that request's
        # input + output tokens.
        self.before_call = None
        self.after_call = None

    def _count(self, inp, out):
        with self._lock:
            self.usage["input"] += inp; self.usage["output"] += out
        self._tl.last = inp + out

    def _request(self, system, user, max_tokens):
        raise NotImplementedError

    def _parse(self, obj):
        raise NotImplementedError

    def complete(self, system, user, max_tokens=16000, retries=None):
        url, headers, body = self._request(system, user, max_tokens)
        tries = self.retries if retries is None else max(1, int(retries))
        for attempt in range(tries):
            if self.before_call:
                self.before_call()
            self._tl.last = 0
            status, raw = self.http(url, headers, json.dumps(body).encode("utf-8"))
            if status in (429, 500, 502, 503, 529) and attempt + 1 < tries:
                self.sleep(2 ** attempt * 5)
                continue
            if status != 200:
                # the body is the service's error text; headers (the key) are never echoed
                raise ProviderError(f"{self.name} returned HTTP {status}: "
                                    f"{raw[:300].decode('utf-8', 'replace')}")
            text = self._parse(json.loads(raw))
            if self.after_call:
                self.after_call(self._tl.last)
            return text
        raise ProviderError(f"{self.name}: out of retries")

class AzureProvider(Provider):
    name = "azure"

    def __init__(self, endpoint=None, deployment=None, **kw):
        super().__init__(**kw)
        self.endpoint = (endpoint or _env("AZURE_OPENAI_ENDPOINT")).rstrip("/")
        self.deployment = deployment or _env("AZURE_OPENAI_DEPLOYMENT")
        self.version = os.environ.get("AZURE_OPENAI_API_VERSION", AZURE_API_VERSION)

    def _request(self, system, user, max_tokens):
        url = (f"{self.endpoint}/openai/deployments/{self.deployment}/chat/completions"
               f"?api-version={self.version}")
        headers = {"Content-Type": "application/json", "api-key": _env("AZURE_OPENAI_KEY")}
        return url, headers, {"messages": [{"role": "system", "content": system},
                                           {"role": "user", "content": user}],
                              "max_completion_tokens": max_tokens}

    def _parse(self, obj):
        u = obj.get("usage") or {}
        self._count(u.get("prompt_tokens", 0), u.get("completion_tokens", 0))
        return obj["choices"][0]["message"]["content"] or ""

class ClaudeProvider(Provider):
    name = "claude"

    def __init__(self, model=None, **kw):
        super().__init__(**kw)
        self.model = model or os.environ.get("CLAUDE_MODEL") or DEFAULT_CLAUDE_MODEL

    def _request(self, system, user, max_tokens):
        headers = {"Content-Type": "application/json", "x-api-key": _env("ANTHROPIC_API_KEY"),
                   "anthropic-version": "2023-06-01"}
        # the system prompt (brief + glossary) is identical for every batch of a
        # job, so mark it cacheable
        return ("https://api.anthropic.com/v1/messages", headers,
                {"model": self.model, "max_tokens": max_tokens,
                 "system": [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}],
                 "messages": [{"role": "user", "content": user}]})

    def _parse(self, obj):
        u = obj.get("usage") or {}
        self._count(u.get("input_tokens", 0), u.get("output_tokens", 0))
        return "".join(b.get("text", "") for b in obj.get("content", []) if b.get("type") == "text")

class WorkerProvider(Provider):
    """Chat through the website's Worker. `post(body) -> reply` is the runner's JobClient.llm:
    it sends {messages, max_completion_tokens} (the Worker fixes the model, adds the key, and
    charges the job's budget from the reply's usage), and raises an object with .status and
    .body for an HTTP error. A lost lease (StaleEpoch) is not caught here: the stage must stop."""
    name = "worker"
    server_metered = True   # the Worker charges the budget itself; the runner must not charge twice

    def __init__(self, post=None, **kw):
        super().__init__(**kw)
        if post is None:
            raise ProviderError("the worker provider needs a job to talk through")
        self.post = post
        self.on_budget = None   # called with the Worker's {used, budget, remaining} after each reply
        self.on_progress = None  # called with tokens written so far while a streamed answer comes in
        self.call_kind = None   # "resolve" | "translate": the Worker fixes what each means (reasoning effort)
        self.http = self._via_worker

    def _via_worker(self, url, headers, body):
        try:
            reply = self.post(json.loads(body), on_progress=self.on_progress) if self.on_progress \
                else self.post(json.loads(body))
        except Exception as e:
            status = getattr(e, "status", None)
            if not isinstance(status, int):
                if type(e).__name__ == "StaleEpoch":
                    raise
                return 503, b"the website could not be reached"
            text = getattr(e, "body", "") or ""
            try:   # the Worker's own words ({"error": ...}) rather than the raw JSON
                text = json.loads(text).get("error", text)
            except (ValueError, AttributeError):
                pass
            return status, str(text).encode("utf-8")
        return 200, json.dumps(reply).encode("utf-8")

    def _request(self, system, user, max_tokens):
        body = {"messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
                "max_completion_tokens": min(int(max_tokens), 16000)}
        if self.call_kind:
            body["kind"] = self.call_kind
        return ("worker", {}, body)

    def _parse(self, obj):
        u = obj.get("usage") or {}
        self._count(u.get("prompt_tokens", 0), u.get("completion_tokens", 0))
        if self.on_budget and isinstance(obj.get("budget"), dict):
            self.on_budget(obj["budget"])
        return obj["choices"][0]["message"]["content"] or ""

def make_provider(name, **kw):
    try:
        return {"worker": WorkerProvider, "azure": AzureProvider, "claude": ClaudeProvider}[name](**kw)
    except KeyError:
        raise ProviderError(f"unknown provider {name!r}; use worker, azure or claude") from None

# ---------------------------------------------------------------- translation

BRIEFS = {"zh": ("TRANSLATION_BRIEF.md", "glossary_zh.json"),
          "fa": ("TRANSLATION_BRIEF_fa.md", "glossary_fa.json")}

def load_brief(lang):
    """(brief, glossary) texts for a language, verbatim from the skill's files."""
    b, g = BRIEFS[lang]
    return (HERE / b).read_text(encoding="utf-8"), (HERE / g).read_text(encoding="utf-8")

RUNTIME = """

---
# How this request differs from the brief above

There is no file system here. Ignore every instruction above about reading or
writing files. The user message is one JSON batch: `context_before` (and maybe
`context_after`) are untranslated neighbours for continuity only, and
`sentences` is a list of {{"id", "start", "end", "en"}}. Each `id` is a string:
copy it exactly. Reply with ONLY this JSON, no prose and no code fence:

{{"translations": [{{"id": "<id>", "en_head": "<first 3 words of that sentence's en>", "{lang}": "<translation>"}}]}}

One entry per sentence you were given, same ids. Never merge, split, drop or
invent ids. `en_head` is the first three words of the `en` you translated for
that id, copied exactly: it is checked, and an entry whose words belong to a
different sentence is thrown away."""

def _json_object(text):
    """Strict JSON, tolerating only a wrapping code fence."""
    t = text.strip()
    m = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", t, re.S)
    obj = json.loads(m[1] if m else t)
    if not isinstance(obj, dict):
        raise ValueError("not a JSON object")
    return obj

def _words(text):
    return re.findall(r"[\w']+", text.lower())

def head_matches(en, head):
    """Does the echoed en_head start the sentence it is filed under? This catches a reply
    shifted by a line (every id present, each text belonging to its neighbour), which the
    2026-12-11 eval saw from gpt-5.4-mini. Lenient on case and punctuation; one to five
    words, all of which must match the start of en."""
    h, e = _words(head if isinstance(head, str) else ""), _words(en)
    if not e:
        return True                              # nothing to compare against
    return 1 <= len(h) <= 5 and e[:len(h)] == h

# Lines missing after the first answer are asked for one by one when there are at most this many.
ALONE_MAX = 10
ONE_LINE = ("Translate this one sentence. It is short, but it still needs a translation: an interjection or a "
            "tag question such as \"Right?\", \"Amen.\" or \"Isn't it?\" is translated too. Reply with the same JSON "
            "object, with exactly this one item in translations.")


def translate_batch(provider, lang, batch, brief, glossary, max_retries=2):
    """Translate one batch -> {sid: text}.

    The system prompt is the brief and the glossary word for word plus a short
    runtime note, so it is identical for every batch of a job (cache-friendly).
    The reply must be strict JSON. Ids that did not come back (or came back
    empty, or with an en_head from another sentence) are asked for again, alone, up to max_retries times; whatever is
    still missing is simply absent from the result. The caller checks coverage
    (the check_batches.py rule: a silent hole is a stretch with no subtitle).
    """
    if not isinstance(glossary, str):
        glossary = json.dumps(glossary, ensure_ascii=False, indent=1)
    system = (brief + "\n\n## Glossary (glossary JSON, verbatim)\n\n" + glossary
              + RUNTIME.format(lang=lang))
    items = [{"id": s.get("sid", s.get("id")), "start": s.get("start"), "end": s.get("end"),
              "en": s["en"]} for s in batch["sentences"]]
    ask = {s["id"]: s["en"] for s in items}
    got = {}

    def attempt(todo, note=None):
        payload = {k: v for k, v in batch.items() if k.startswith("context_")}
        if note:
            payload["instruction"] = note
        payload["sentences"] = todo
        try:
            obj = _json_object(provider.complete(system, json.dumps(payload, ensure_ascii=False)))
        except ValueError:                       # bad JSON: counts as an attempt, nothing kept
            return
        for t in obj.get("translations") or []:
            sid, text = t.get("id"), t.get(lang)
            if (sid in ask and sid not in got and isinstance(text, str) and text.strip()
                    and head_matches(ask[sid], t.get("en_head"))):
                got[sid] = text.strip()

    attempt(items)
    for _ in range(max_retries):
        todo = [s for s in items if s["id"] not in got]
        if not todo:
            break
        if len(todo) > ALONE_MAX:                # a lost part: ask for it again as a part
            attempt(todo)
            continue
        # A few lines the model skipped (a short "Right?" is the usual one): each alone, told plainly.
        for s in todo:
            attempt([s], ONE_LINE)
    return got

# ---------------------------------------------------------------- ASR resolver

def mmss(t):
    t = int(t or 0); return f"{t//3600}:{t//60%60:02d}:{t%60:02d}" if t >= 3600 else f"{t//60}:{t%60:02d}"

RESOLVER_RUNTIME = """

---
# How this request differs from the brief above

There is no file system here. The user message is the transcript (`asr_review.md`
style) with ids that are strings like `s0042`. Reply with ONLY the JSON object
described under Output, no prose and no code fence; `id` is the string id exactly
as given. Give a `decision` for every line marked `**`, and list any other line
only if you fix or doubt it."""

# The AI check decides (decided by Charles 2026-12-13: "make the AI figure out more of the words and only
# give it to me if it really makes sense, and if the meaning changes drastically"; thresholds by Opus-5.5,
# DESIGN.md "The AI check decides"). Whatever the model says, the runner enforces:
FIX_CONFIDENCE = ("high",)    # a fix is applied by itself only at these confidences
FIX_MAX_CHANGED_WORDS = 6     # ...and only if it rewrites at most this many words (else it is offered, not applied)
ASK_NEEDS_MEANING_CHANGE = True   # "needs a look" only when the readings differ in meaning (names, numbers,
                                  # verses, negations, claims) and the model is not sure which is right

RESOLVE_CHUNK = 250    # speech lines asked about per call (120 while the Worker cut calls off at 110 s; now streamed)
RESOLVE_CONTEXT = 6    # lines either side, shown as context only

RESOLVER_PART = """

This is part {i} of {n} of the sermon. Lines under "Context only" are there so you can read
across the cut: do not list fixes for them."""


def _resolver_rows(lines):
    rows = []
    for ln in lines:
        toks = ln["text"].split()
        low = ln.get("low") or []
        for k, _w, _p in low:
            if k < len(toks):
                toks[k] = f"{{?{toks[k]}?}}"
        rows.append(f"{ln['sid']} [{mmss(ln.get('start'))}] " + ("** " if low or ln.get("alts") else "")
                    + " ".join(toks))
        for name, t in (ln.get("alts") or {}).items():
            if t and t.lower().strip(" .,") != ln["text"].lower().strip(" .,"):
                rows.append(f"    alt {name}: {t}")
    return rows


def changed_words(a, b):
    """How many words a rewrite touches (the larger side of every changed span)."""
    import difflib
    x, y = a.split(), b.split()
    return sum(max(i2 - i1, j2 - j1) for op, i1, i2, j1, j2 in
               difflib.SequenceMatcher(a=x, b=y, autojunk=False).get_opcodes() if op != "equal")


def decide(f, text):
    """The runner's rule over the model's answer for one line -> keep | fix | ask | note.

    fix: applied by itself (and listed under "Fixed by AI"); ask: "Needs a look"; note: kept as it
    is but the idea is shown under "All unsure words"; keep: nothing to show. A reply without a
    `decision` (an older brief) reads as fix when high, else ask, and then goes through the same rules."""
    conf = str(f.get("confidence") or "low").lower()
    d = str(f.get("decision") or ("fix" if conf in FIX_CONFIDENCE else "ask")).lower()
    en = f.get("en").strip() if isinstance(f.get("en"), str) else ""
    changed = bool(en) and en != text.strip()
    meaning = f.get("meaning_changes") is True
    if d == "keep" and not changed:
        return "keep"
    if d == "fix" and changed and conf in FIX_CONFIDENCE and changed_words(text, en) <= FIX_MAX_CHANGED_WORDS:
        return "fix"
    if d in ("fix", "ask") and (meaning or not ASK_NEEDS_MEANING_CHANGE) and (conf not in FIX_CONFIDENCE or changed):
        return "ask"
    return "note" if changed or f.get("options") else "keep"


def resolve(provider, lines, vocab=None, chunk=RESOLVE_CHUNK, context=RESOLVE_CONTEXT, on_part=None, retries=2,
            checked=None):
    """Ask the model to fix mishearings -> {sid: {suggest, why, confidence, options}}.

    `lines` is every speech line in order: {sid, start, text, low?:[[k,word,p]],
    alts?:{decoder: text}}. Lines with low-confidence words or alternative
    hearings are marked like asr_suspects.py marks them. The answer is never
    applied here: these are suggestions for a person. A `suggest` identical to
    the line's own text is dropped, as are ids that were not asked about.

    The sermon goes in parts of `chunk` lines (with `context` lines either side, context only),
    one call at a time. These are only suggestions, so a part whose call fails (ProviderError,
    after one retry on 429/5xx) is skipped, not fatal: on_part(i, n, error_or_None) hears about
    every part. A lost lease (StaleEpoch) is not a ProviderError and still stops the stage.

    Each result carries `decision` (fix | ask | note, see decide(); keep is left out), and
    `meaning_changes`. `checked`, a set if given, gets the sid of every line in a part that was answered."""
    if hasattr(provider, "call_kind"):
        provider.call_kind = "resolve"   # the Worker sets a low reasoning effort for these
    brief = (HERE / "ASR_RESOLVER_BRIEF.md").read_text(encoding="utf-8")
    base = brief + ("\n\n## Known names (asr_vocab.txt)\n\n" + "\n".join(vocab) if vocab else "") \
        + RESOLVER_RUNTIME
    parts = [(i, min(i + chunk, len(lines))) for i in range(0, len(lines), chunk)]
    out = {}
    for k, (lo, hi) in enumerate(parts, 1):
        part = lines[lo:hi]
        by_sid = {ln["sid"]: ln["text"] for ln in part}
        before, after = lines[max(0, lo - context):lo], lines[hi:hi + context]
        user = "\n".join(_resolver_rows(part))
        if before:
            user = "Context only (before):\n" + "\n".join(_resolver_rows(before)) + "\n\nLines to check:\n" + user
        if after:
            user += "\n\nContext only (after):\n" + "\n".join(_resolver_rows(after))
        system = base + (RESOLVER_PART.format(i=k, n=len(parts)) if len(parts) > 1 else "")
        try:
            obj = _json_object(provider.complete(system, user, retries=retries))
        except ProviderError as e:
            if on_part:
                on_part(k, len(parts), e)
            continue
        except ValueError:
            obj = {}
        if checked is not None:
            checked.update(by_sid)
        for f in obj.get("fixes") or []:
            sid = f.get("id") if isinstance(f, dict) else None
            if sid not in by_sid:
                continue
            d = decide(f, by_sid[sid])
            if d == "keep":
                continue
            en = f.get("en").strip() if isinstance(f.get("en"), str) else ""
            opts = [o.strip() for o in f.get("options") or [] if isinstance(o, str) and o.strip()]
            if en == by_sid[sid].strip():
                en = ""
            if not en and not opts:
                continue
            out[sid] = {"suggest": en or None, "why": str(f.get("why", ""))[:200],
                        "confidence": f.get("confidence", "low"), "options": opts, "decision": d,
                        "meaning_changes": f.get("meaning_changes") is True}
        if on_part:
            on_part(k, len(parts), None)
    return out
