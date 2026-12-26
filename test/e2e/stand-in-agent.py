#!/usr/bin/env python3
"""Stand-in for the Claude Code CLI in the isolated Orca test instance.

It makes no model call. Like Claude Code, it runs the hooks Orca installed in
~/.claude/settings.json (UserPromptSubmit, Stop), so Orca's real agent-status path is exercised.
What it "answers" is scripted by FAKE_AGENT_SCRIPT (a JSON file): see README.md next to this file.
"""
import json, os, subprocess, sys, time, re, uuid

LOG = os.environ.get("FAKE_AGENT_LOG") or os.path.expanduser("~/stand-in-agent.log")
def log(msg):
    with open(LOG, "a") as f: f.write(f"{time.strftime('%H:%M:%S')} {msg}\n")

if len(sys.argv) > 1 and sys.argv[1] in ("--version", "-v"):
    print("2.1.0 (Claude Code)"); sys.exit(0)
log("argv=" + json.dumps(sys.argv[1:]))
session = str(uuid.uuid4())
def hook(event, extra=None):
    try: settings = json.load(open(os.path.expanduser("~/.claude/settings.json")))
    except Exception as e: log(f"no settings: {e}"); return
    payload = {"session_id": session, "transcript_path": "", "cwd": os.getcwd(), "hook_event_name": event, **(extra or {})}
    for group in settings.get("hooks", {}).get(event, []):
        for h in group.get("hooks", []):
            r = subprocess.run(["sh", "-c", h["command"]], input=json.dumps(payload), text=True, capture_output=True)
            log(f"hook {event} rc={r.returncode} out={r.stdout[:80]!r} err={r.stderr[:120]!r}")
hook("SessionStart", {"source": "startup"})
def title(t):
    sys.stdout.write(f"\x1b]0;{t}\x07"); sys.stdout.flush()
print("fake claude ready\n> ", end="", flush=True)
title("\u2733 Claude Code")
last_out = None
import termios, tty, select
fd = sys.stdin.fileno()
old = termios.tcgetattr(fd)
tty.setraw(fd)
try:
    data = b""
    while True:
        r, _, _ = select.select([fd], [], [], 0.6)
        if r:
            chunk = os.read(fd, 65536)
            if not chunk: break
            data += chunk
            if b"\x03" in chunk or b"\x04" in chunk: break
            continue
        if not data: continue
        text = data.decode("utf-8", "replace"); data = b""
        log("input=" + json.dumps(text)[:3000])
        prompt = re.sub(r"\x1b\[20[01]~", "", text).strip()
        hook("UserPromptSubmit", {"prompt": prompt})
        title("\u2802 Working"); sys.stdout.write("\r\nworking...\r\n"); sys.stdout.flush()
        script = os.environ.get("FAKE_AGENT_SCRIPT") or os.path.expanduser("~/fake-agent-script.json")
        try:
            rules = json.load(open(script))
        except Exception:
            rules = []
        for rule in rules:
            if rule["match"] in prompt:
                m = re.search(r"AWP_OUTPUTS=(\S+)", prompt)
                out = m.group(1) if m else last_out
                last_out = out
                key = rule.get("counter")
                n = 0
                if key:
                    cf = os.path.expanduser(f"~/.fake-agent-count-{key}")
                    n = int(open(cf).read()) if os.path.exists(cf) else 0
                    open(cf, "w").write(str(n + 1))
                writes = rule["writes"][min(n, len(rule["writes"]) - 1)] if rule.get("writes") else {}
                for name, content in writes.items():
                    if out:
                        os.makedirs(out, exist_ok=True)
                        open(os.path.join(out, name), "w").write(content if isinstance(content, str) else json.dumps(content))
                        log(f"wrote {name} to {out}")
                time.sleep(rule.get("sleep", 1))
                break
        hook("Stop", {"stop_hook_active": False})
        sys.stdout.write("done.\r\n> "); sys.stdout.flush(); title("\u2733 Claude Code")
finally:
    termios.tcsetattr(fd, termios.TCSADRAIN, old)
hook("SessionEnd", {"reason": "exit"})
