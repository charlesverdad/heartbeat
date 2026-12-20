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

RESOLVER_NAMES = """

## Names in this sermon (from the whole transcript)

These names were found by reading the whole sermon. Fix every variant of them on ANY line, marked `**` or
not, and list that line. A name-only fix is applied even when it touches many words. "(only where the
sentence fits)" means the heard form is sometimes a real different word: decide by the sentence.

"""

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


def _words(t):
    return [w for w in re.findall(r"[^\W_]+", re.sub(r"['’]s\b", "", str(t), flags=re.I).lower())]


def _has_run(big, small):
    return bool(small) and any(big[i:i + len(small)] == small for i in range(len(big)))


def name_only_change(a, b, names):
    """True when every changed span of a -> b swaps old words for (the words of) ONE right spelling from
    `names`, and the old words are (within one word of) a way that name was heard: such a fix is not held to
    FIX_MAX_CHANGED_WORDS. A long deletion plus a name word is not name-only."""
    import difflib
    lst = []
    for n in names or []:
        right = set(re.findall(r"[^\W_]+", str(n.get("right", "")).lower()))
        if right:
            lst.append((right, [w for w in (_words(h) for h in n.get("heard") or []) if w]))
    if not lst:
        return False
    x, y = a.split(), b.split()
    seen = False
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(a=x, b=y, autojunk=False).get_opcodes():
        if op == "equal":
            continue
        if op != "replace":
            return False
        new = [w for t in y[j1:j2] for w in _words(t)]
        old = [w for t in x[i1:i2] for w in _words(t)]
        ok = bool(new) and any(
            all(w in right or (w.endswith("s") and w[:-1] in right) for w in new)
            and any(len(old) <= len(hw) + 1 and (_has_run(old, hw) or _has_run(hw, old)) and abs(len(old) - len(hw)) <= 1
                    for hw in heard)
            for right, heard in lst)
        if not ok:
            return False
        seen = True
    return seen


def decide(f, text, names=None):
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
    if (d == "fix" and changed and conf in FIX_CONFIDENCE
            and (changed_words(text, en) <= FIX_MAX_CHANGED_WORDS or name_only_change(text, en, names))):
        return "fix"
    if d in ("fix", "ask") and (meaning or not ASK_NEEDS_MEANING_CHANGE) and (conf not in FIX_CONFIDENCE or changed):
        return "ask"
    return "note" if changed or f.get("options") else "keep"


# ---------------------------------------------------------------- names pass

NAMES_SYSTEM = """You read the whole transcript of a church service, produced by speech recognition, and list
the NAMES in it that the recogniser got wrong. Names are the commonest and costliest error: people (first
names, full names), places, the church, ministries, Bible people and places, and any unusual proper word.

For every name that is spoken in this service, give its right spelling and EVERY way the transcript
misheard it (each variant exactly as it appears in the lines: "Zorbow", "Zor Bo", "Zorbow's" ...). Use the
whole transcript: a name introduced or spelled out in one place tells you what a garbled copy elsewhere was.
A sound-alike of a known name or of a name in "This service" is a mishearing. Keep the spelling of the
known names and "This service" EXACTLY as written there, case included. Do not list a name the recogniser
spelled right everywhere. Do not list ordinary words used as words.

`always` is true ONLY when the heard form can be nothing else in this sermon, so it may be replaced on
every line without looking (a made-up sound-alike such as "Harpik" for "Heartbeat"). It is false when the
heard form might be a real, different word or person ("Justin" might really be Justin), or it depends on
the sentence. When unsure, false. Decide per variant, not per name: put the invented, unlikely spellings
("Zorbow", "Zor Bo", "Zorbooo") in one entry with always true, and the variants that could be a real different
word or person in a second entry for the same name with always false.

Reply with ONLY this JSON, no prose and no code fence:
{"names": [{"right": "<right spelling>", "heard": ["<variant>", "..."], "always": true, "why": "<short>"}]}
If nothing needs fixing: {"names": []}. The user message is the transcript, one line per row: `<id> <text>`."""

NAMES_MAX_ROWS = 2000     # a sermon is ~600 lines; never send a runaway transcript in one call


def service_block(title=None, notes=None):
    """The "## This service" text for the prompts (empty when the person told us nothing)."""
    bits = []
    if title and str(title).strip():
        bits.append(f"Video title (typed by the person, so its names are right): {str(title).strip()[:300]}")
    if notes and str(notes).strip():
        bits.append("Notes from the person (names are spelled right here): " + str(notes).strip()[:1000])
    return "\n".join(bits)


def names_block(names):
    """The list of names handed to each resolver part."""
    rows = []
    for n in names or []:
        rows.append(f"- {n['right']}: heard as " + ", ".join(f'"{h}"' for h in n["heard"])
                    + ("" if n.get("always") else " (only where the sentence fits)"))
    return "\n".join(rows)


def _spelled_right(h, vocab, service):
    """A heard form that is already spelled right: a known name (asr_vocab / word list) or in the title / notes."""
    if h in (vocab or []):
        return True
    return bool(service) and re.search(r"(?<![\w])" + r"[\s\-]+".join(re.escape(w) for w in re.split(r"[\s\-]+", h)) + r"(?!\w)", service) is not None


def _clean_names(obj, vocab=None, service=None):
    out = []
    for n in obj.get("names") or []:
        if not isinstance(n, dict) or not isinstance(n.get("right"), str) or not n["right"].strip():
            continue
        right = n["right"].strip()[:60]
        # "Zorbow's" is the variant "Zorbow" with its possessive: replace the stem, keep the 's on the line.
        heard = [re.sub(r"['’]s$", "", h.strip())[:60] for h in n.get("heard") or [] if isinstance(h, str) and h.strip()]
        heard = [h for h in heard if h and h != right and not _spelled_right(h, vocab, service)]
        if heard:
            out.append({"right": right, "heard": list(dict.fromkeys(heard)),
                        "always": n.get("always") is True, "why": str(n.get("why", ""))[:200]})
    return out


def names(provider, lines, vocab=None, service=None):
    """One call over the WHOLE transcript -> [{right, heard:[...], always, why}] (possibly empty).

    `lines` are {sid, text} for every speech line; `service` is service_block(); `vocab` the known names.
    A ProviderError propagates (the caller skips the pass); an unusable reply yields []."""
    if hasattr(provider, "call_kind"):
        provider.call_kind = "names"      # the Worker sets a medium reasoning effort for this
    system = NAMES_SYSTEM
    if vocab:
        system += "\n\n## Known names (asr_vocab.txt)\n\n" + "\n".join(vocab)
    if service:
        system += "\n\n## This service\n\n" + service
    user = "\n".join(f"{ln['sid']} {ln['text']}" for ln in lines[:NAMES_MAX_ROWS])
    try:
        return _clean_names(_json_object(provider.complete(system, user, retries=2)), vocab, service)
    except ValueError:
        return []


_COMMON = None


def _common_words():
    """The ordinary English words of public/video/commonwords.js (one list, shared with the Studio's word-list
    check); empty when that file is not beside this one (then single words are not refused)."""
    global _COMMON
    if _COMMON is None:
        _COMMON = set()
        for rel in ("../../app/subtitle-studio/public/video/commonwords.js", "commonwords.js"):
            f = (HERE / rel)
            if f.exists():
                js = f.read_text(encoding="utf-8")
                for blk in re.findall(r"(?:FUNCTION_WORDS = new Set\(\[|COMMON = new Set\(\[)(.*?)\]\)", js, re.S):
                    _COMMON.update(w.lower() for w in re.findall(r'"([^"]+)"', blk))
                break
        if not _COMMON:
            print("names pass: commonwords.js not found; single ordinary words are not refused", file=sys.stderr)
    return _COMMON


def _variant_re(words):
    ws = [re.escape(w) for w in words]
    ups = [re.escape(w.upper()) for w in words]
    sep = r"[\s\-]+"
    return re.compile(r"(?<![\w])(?:" + sep.join(ws) + "|" + sep.join(ups) + r")(?!\w)")


def apply_names(text, names):
    """Replace every `always` heard form in `text` with its right spelling: whole words only (a possessive
    's is kept), multi-word forms allowed ("Zor Bo"), the form exactly as given or in ALL CAPS ("ZORBOW" ->
    "ZORBO"). Longest forms first across all names. A single-word form that is an ordinary English word is
    never replaced, nor one that is itself the right spelling of a name. A plural without apostrophe
    ("Zorbows") whose stem is also a heard form keeps its s ("Zorbos"). Returns the new text."""
    rights = {n["right"].lower() for n in names or []}
    common = _common_words()
    pairs = []
    for n in names or []:
        if not n.get("always"):
            continue
        for heard in n["heard"]:
            h = heard.strip()
            words = [w for w in re.split(r"[\s\-]+", h) if w]
            if len(h) < 3 or not words or h.lower() in rights or (len(words) == 1 and h.lower().replace("’", "'") in common):
                continue
            plural = h.endswith("s") and not n["right"].endswith("s") and h[:-1] in n["heard"]
            pairs.append((h, words, n["right"] + "s" if plural else n["right"]))
    pairs.sort(key=lambda p: len(p[0]), reverse=True)
    for _h, words, right in pairs:
        def sub(m, right=right):
            got = m.group(0)
            return right.upper() if len(got) > 1 and got.isupper() and not right.isupper() else right
        text = _variant_re(words).sub(sub, text)
    return text


MAX_OPTIONS = 3


def merge_name_fixes(res, lines, names):
    """Fold the deterministic `always` replacements into the resolver's answer `res` (in place, returned).

    A line the resolver fixed keeps its fix with the replacements applied (options too); when that makes it
    the line as heard, the entry is dropped (a fix equal to its line is refused by the Worker). A line the
    resolver asked about stays an ask (the unrelated doubt is not lost): suggest and options get the
    replacements, and the first option is the line as heard with only the name fixed. A line it only noted,
    or did not list, gets the plain name fix (decision fix, so it shows under "Fixed by AI")."""
    def ap(t):
        return apply_names(t, names) if isinstance(t, str) else t
    for ln in lines:
        text = ln["text"]
        new = apply_names(text, names)
        cur = res.get(ln["sid"])
        if cur and cur.get("decision") == "fix" and cur.get("suggest"):
            sug = ap(cur["suggest"])
            if sug.strip() == text.strip():
                del res[ln["sid"]]
            else:
                cur["suggest"] = sug
                if isinstance(cur.get("options"), list):
                    cur["options"] = [o for o in dict.fromkeys(ap(o) for o in cur["options"]) if o.strip() != text.strip()]
        elif cur and cur.get("decision") == "ask":
            sug = ap(cur.get("suggest"))
            cur["suggest"] = sug if sug and sug.strip() != text.strip() else None
            opts = ([new] if new != text else []) + [ap(o) for o in cur.get("options") or []] + ([cur["suggest"]] if cur["suggest"] else [])
            cur["options"] = list(dict.fromkeys(opts))[:MAX_OPTIONS]
        elif new != text:
            res[ln["sid"]] = {"suggest": new, "why": "a name heard wrong (names pass)", "confidence": "high",
                              "options": [], "decision": "fix", "meaning_changes": False}
    return res


def resolve(provider, lines, vocab=None, chunk=RESOLVE_CHUNK, context=RESOLVE_CONTEXT, on_part=None, retries=2,
            checked=None, names=None, service=None):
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

    `names` (from names()) and `service` (service_block()) go into every part's prompt; a fix that only
    swaps words for a right spelling from `names` is not held to FIX_MAX_CHANGED_WORDS.

    Each result carries `decision` (fix | ask | note, see decide(); keep is left out), and
    `meaning_changes`. `checked`, a set if given, gets the sid of every line in a part that was answered."""
    if hasattr(provider, "call_kind"):
        provider.call_kind = "resolve"   # the Worker sets a low reasoning effort for these
    brief = (HERE / "ASR_RESOLVER_BRIEF.md").read_text(encoding="utf-8")
    base = brief + ("\n\n## Known names (asr_vocab.txt)\n\n" + "\n".join(vocab) if vocab else "") \
        + (("\n\n## This service\n\n" + service) if service else "") \
        + (RESOLVER_NAMES + names_block(names) if names else "") + RESOLVER_RUNTIME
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
            d = decide(f, by_sid[sid], names)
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
