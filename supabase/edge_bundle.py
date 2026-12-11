"""Build the Edge Function upload from the packaged planner."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
html = (ROOT.parent / "index.html").read_text(encoding="utf-8")
data = json.loads(re.search(r'<script id="embedded-data"[^>]*>(.*?)</script>', html, re.S)[1])
replay = data["worker"].split("\nonmessage = ", 1)[0]
# Deno exposes Node compatibility globals, but the solver is self-contained.
replay = replay.replace("globalThis.process?.versions?.node", "false", 1)
replay += "\nexport const ready = IdleEventsModule().then(module => { engine = module; });\n"
replay += "export { replayRecord };\n"
print(json.dumps([
    {"name": "index.ts", "content": (ROOT / "submit-record.ts").read_text(encoding="utf-8")},
    {"name": "replay.js", "content": replay},
    {"name": "events.json", "content": json.dumps(data["events"])},
]))
