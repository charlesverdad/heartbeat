"""Scrub secrets out of anything the runner logs or sends to the website.

A failed subprocess carries its whole argv in the exception (CalledProcessError), and a
traceback carries its locals' text; the job error is readable by every team member. So:
nothing from an exception goes anywhere without passing through here, and what goes to the
Worker is a short message from `safe_message`, never `str(e)` of a subprocess error.
"""
import os, re, subprocess, traceback

# Environment variables whose values are secrets: scrubbed by value wherever they appear.
SECRET_ENV = ("AZURE_OPENAI_KEY", "ANTHROPIC_API_KEY", "SUBS_DEV_TOKEN")

_PATTERNS = [
    # An argv list echoed by an exception ("Command '[...]' returned non-zero exit status 1"): drop it.
    (re.compile(r"Command '.*?' (returned|timed out)", re.S), r"Command [argv removed] \1"),
    (re.compile(r"Command \[.*?\](?= |$|\n)", re.S), "Command [argv removed]"),
    (re.compile(r"(\s-[wWpX]\s+)\S+"), r"\1[redacted]"),
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}"), "Bearer [redacted]"),
    # Header and credential words followed by : or = (JSON, headers, key=value).
    (re.compile(r"(?i)\b(authorization|api[-_]?key|x-api-key|apikey|password|passwd|client[-_]?secret|secret|refresh[-_]?token|access[-_]?token|token)(['\"]?\s*[:=]\s*)(['\"]?)[^\s'\",;}]{3,}"), r"\1\2\3[redacted]"),
    # Well-known token shapes.
    (re.compile(r"\bsk-[A-Za-z0-9_-]{10,}"), "[redacted]"),
    (re.compile(r"\bya29\.[A-Za-z0-9._-]{10,}"), "[redacted]"),
    (re.compile(r"\b1//[A-Za-z0-9._-]{20,}"), "[redacted]"),
    (re.compile(r"\bGOCSPX-[A-Za-z0-9_-]{10,}"), "[redacted]"),
    (re.compile(r"\bAIza[A-Za-z0-9_-]{20,}"), "[redacted]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*"), "[redacted]"),   # a JWT
    # The runner's own token: <name>.<secret>.
    (re.compile(r"\b[a-z0-9-]{1,40}\.[A-Za-z0-9_-]{32,200}\b"), "[redacted]"),
    # Anything else that looks like a long opaque token (hex, base64, base64url).
    (re.compile(r"(?<![A-Za-z0-9/_.-])[A-Za-z0-9_+/=-]{32,}(?![A-Za-z0-9/_.-])"), "[redacted]"),
]


def redact(text, extra=()):
    """`text` with credentials, token-like strings and subprocess argv removed."""
    text = str(text)
    for name in SECRET_ENV:
        v = os.environ.get(name)
        if v and len(v) >= 6:
            text = text.replace(v, "[redacted]")
    for v in extra:
        if v and len(v) >= 6:
            text = text.replace(v, "[redacted]")
    for rx, sub in _PATTERNS:
        text = rx.sub(sub, text)
    return text


def safe_message(e, limit=300):
    """A short message about an exception that is safe to log and to show on the job page.
    A failed subprocess is reduced to which program failed and how; other errors keep their text,
    redacted and cut short."""
    if isinstance(e, subprocess.CalledProcessError):
        cmd = e.cmd[0] if isinstance(e.cmd, (list, tuple)) and e.cmd else "a command"
        return f"{os.path.basename(str(cmd))} failed (exit {e.returncode})"
    if isinstance(e, subprocess.TimeoutExpired):
        cmd = e.cmd[0] if isinstance(e.cmd, (list, tuple)) and e.cmd else "a command"
        return f"{os.path.basename(str(cmd))} timed out after {e.timeout:g} s"
    msg = redact(f"{type(e).__name__}: {e}")
    return msg if len(msg) <= limit else msg[:limit - 1] + "…"


def safe_traceback(limit=4000):
    """The current exception's traceback, redacted, for the runner's own log."""
    return redact(traceback.format_exc())[-limit:]
