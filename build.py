"""Build and package the offline Idle Apocalypse event planner."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
TITLES = {
    "other_tower": "Other Tower",
    "sid_in_space": "Sid in Space",
    "happy_time": "Happy Time",
    "aqua_adventure": "Aqua Adventure",
    "lost_in_time": "Lost in Time",
    "through_the_portal": "Through the Portal",
}


def build_wasm(build_dir, sdk=None, jobs=1):
    env = os.environ.copy()
    sdk = sdk or env.get("EMSDK")
    if sdk:
        sdk_path = Path(sdk).resolve()
        config = sdk_path / ".emscripten"
        emcmake = sdk_path / "upstream/emscripten" / ("emcmake.bat" if os.name == "nt" else "emcmake")
        if not config.is_file() or not emcmake.is_file():
            raise SystemExit(f"Activate the Emscripten SDK first: {sdk_path}")
        env["EM_CONFIG"] = str(config)
    else:
        emcmake = shutil.which("emcmake")
        if emcmake is None:
            raise SystemExit("Put emcmake on PATH or provide --emsdk")

    build = build_dir.resolve()
    temp = build / "temp"
    temp.mkdir(parents=True, exist_ok=True)
    env.setdefault("EMCC_TEMP_DIR", str(temp))
    configure = [str(emcmake), "cmake", "-S", str(ROOT), "-B", str(build), "-G", "Ninja",
                 "-DCMAKE_BUILD_TYPE=Release"]
    subprocess.run(configure, cwd=ROOT, env=env, check=True)
    subprocess.run(["cmake", "--build", str(build), "--parallel", str(jobs)],
                   cwd=ROOT, env=env, check=True)
    return build / "idle_events.js"


def read(path):
    return path.read_text(encoding="utf-8")


def package(wasm, output, records_path=WEB / "records.json"):
    module = read(wasm)
    if "IdleEventsModule" not in module or "ie_session_expanded_nodes" not in module:
        raise ValueError("Build the planner's Emscripten module first")
    css = read(WEB / "style.css")
    app = "\n".join(read(WEB / name) for name in (
        "online.js", "records.js", "player-state.js", "plan-timeline.js", "tree-view.js", "app.js",
    ))
    records = json.loads(read(records_path))
    if records.keys() - TITLES.keys():
        raise ValueError("Unknown event in the bundled records")
    events = {}
    for event, title in TITLES.items():
        path = ROOT / "event_info" / f"{event}.json"
        rules = json.loads(read(path))
        # Keep the historical record fingerprint across JSON formatting changes.
        rules_hash = sha256(json.dumps(rules).encode("utf-8")).hexdigest()
        for gem, variants in records.get(event, {}).items():
            for ads, record in variants.items():
                if (gem not in ("0", "1", "2", "3", "4", "5") or ads not in ("on", "off")
                        or record["adBoost"] is not (ads == "on") or record["event"] != event
                        or record["gemLevel"] != int(gem) or record["rulesHash"] != rules_hash):
                    raise ValueError(f"Record needs verification: {event}, gems {gem}, ads {ads}")
        events[event] = {"title": title, "rules": rules, "rulesHash": rules_hash}
    data = {
        "events": events,
        "records": records,
        "settings": json.loads(read(WEB / "defaults.json")),
        "worker": "\n".join((module, read(WEB / "engine-bridge.js"), read(WEB / "replay.js"), read(WEB / "worker.js"))),
        "waitWorker": "\n".join(read(WEB / name) for name in ("presentation-polish.js", "wait-optimizer.js")),
    }
    embedded = json.dumps(data, separators=(",", ":"), ensure_ascii=True).replace("<", "\\u003c")
    lower = app.lower()
    if "</script" in lower or "</style" in css.lower():
        raise ValueError("Unescaped closing tag in inline source")
    html = read(WEB / "index.html")
    for marker, value in {
        "INLINE_STYLE": f"<style>\n{css}\n</style>",
        "INLINE_DATA": f'<script id="embedded-data" type="application/json">{embedded}</script>',
        "INLINE_APP": f"<script>\n{app}\n</script>",
    }.items():
        placeholder = f"<!-- {marker} -->"
        if html.count(placeholder) != 1:
            raise ValueError(f"Expected one {placeholder}")
        html = html.replace(placeholder, value)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(html, encoding="utf-8")
    print(f"{output.resolve()} ({output.stat().st_size:,} bytes)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--emsdk", type=Path, help="Path to an activated Emscripten SDK")
    parser.add_argument("--jobs", type=int, default=1)
    args = parser.parse_args()
    if args.jobs < 1:
        parser.error("--jobs must be positive")
    module = build_wasm(ROOT / "build/wasm", args.emsdk, args.jobs)
    package(module, ROOT / "index.html")


if __name__ == "__main__":
    main()
