# Idle Apocalypse Event Planner

The active solver uses C++ MCTS selection with annealed suffix evaluation for every search batch. Native research and WASM share this coordinator. Retained alternatives do not schedule search; LP presentation and bounded proof checks run in separate workers.

Find an upgrade order for any of the six tower events. Start a search, let it
improve the plan, then open your selected plan to follow it in the browser,
copy it as a formatted table or aligned plain text, print it, or save it as a PDF.

## Run

Download or clone the repository, then open [index.html](index.html) in a
browser. The page works offline and includes its event data, interface, and
solver in that single file.

## Build

Install Python 3, CMake 3.20 or newer, Ninja, and an activated Emscripten SDK.
Then run this from the repository root.

```sh
python build.py
```

The build compiles the C++ engine to WebAssembly in `build/wasm/` and regenerates
`index.html`. Use `python build.py --emsdk PATH` if `emcmake` is outside your PATH.

## How it works

| Source | Role |
| --- | --- |
| [event_info/](event_info/) | Costs, production rates, and goals for the six events |
| [cpp/src/](cpp/src/) | Simulates purchases and production, then improves upgrade orders |
| [cpp/session/](cpp/session/) | Manages the search tree and tracks the best plans |
| [web/](web/) | Collects your event state, runs the solver in a worker, and shows the purchase timeline |
| [build.py](build.py) | Builds WebAssembly and embeds it with the browser files and event data |

Each node in the search tree fixes an opening sequence. The solver tries to
improve the rest of the order, simulating each upgrade as soon as it is
affordable. A separate worker can look for purchase delays that improve a
plan's finish.
