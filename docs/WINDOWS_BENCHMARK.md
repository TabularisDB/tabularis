# Comparing two Windows desktop builds

Use this opt-in recipe for the native app, WebView2 and the PostgreSQL plugin.
For the faster Chromium comparison with mocked IPC, keep using
[benchmark-startup.mjs](../scripts/benchmark-startup.mjs). Neither the desktop
run nor a timing threshold belongs in normal CI.

## Prepare one disposable desktop

**SQLly takes over the keyboard, mouse and clipboard.** Use a fresh, private
Windows 11 x64 login on a dedicated machine. No RDP, personal connections,
clipboard sync, other Tabularis instances or shared Docker projects. Use a
1920x1080 primary display, 100% display and text scaling, a fixed refresh rate
and the same power plan. Install WebView2, Windows English OCR or Tesseract,
Docker with Compose, Git, Python 3.11+, Node.js and PowerShell 7.3+.

Start at the Tabularis checkout in a clean PowerShell session. The following
example uses the [0.37.0](https://github.com/TabularisDB/tabularis/releases/tag/v0.37.0)
and [0.38.0](https://github.com/TabularisDB/tabularis/releases/tag/v0.38.0)
portable releases. For other releases update the version, **commit** (not tag
object) and ZIP digest together.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$repo = $PWD.Path
$lab = Join-Path $env:USERPROFILE 'TabBench'
New-Item -ItemType Directory $lab | Out-Null  # must not already exist
function Get-Build($version, $commit, $sha256) {
    $zip = "tabularis_${version}_x64-portable.zip"
    $url = "https://github.com/TabularisDB/tabularis/releases/download/v$version/$zip"
    Invoke-WebRequest $url -OutFile "$lab\$zip"
    if ((Get-FileHash "$lab\$zip").Hash -ne $sha256) { throw "Wrong digest: $zip" }
    Expand-Archive "$lab\$zip" "$lab\$version"
    "tabularis=$lab\$version|v$version@$commit"
}
$a = Get-Build '0.37.0' '4d8121126d1aeadce12ad5f4125ecae1dbbfe2d1' 'c32d1cd4effe4f554b94461369bc82ed1e2f2c907f7d0c3d849a102591efe595'
$b = Get-Build '0.38.0' '7f73c3057e0d98188b9efaa311143839a96a27d1' '8a136da926ecfcaa693e24dd32e39b6f3b8566c6a9e33e9827ee3641fb85f439'
git clone https://github.com/sql-ly/sql-ide-benchmarks.git "$lab\sqlly"
Set-Location "$lab\sqlly"
$env:BENCH_COMMIT = '7c13349f504e9da158e3f3b409185aa161502a28'
git switch --detach $env:BENCH_COMMIT
python -m venv .venv
$py = "$PWD\.venv\Scripts\python.exe"
& $py -m pip install -r requirements.txt
$env:COMPOSE_PROJECT_NAME = "tabbench$PID"
& $py -m bench db up --engines postgres --max-tier 100k
& $py -m bench db verify --engines postgres --max-tier 100k
```

Use only the harness's synthetic data and throwaway login. PostgreSQL 17
listens on loopback port 55432; the recipe connects through the measurement
proxy on 15432. Don't point this at another database: the harness seeds tables
and resets `pg_stat_statements`.

## Calibrate and freeze the relaunch profile

The [pinned recipe](https://github.com/sql-ly/sql-ide-benchmarks/blob/7c13349f504e9da158e3f3b409185aa161502a28/tools/recipes/tabularis.yaml)
was checked on **0.36.0**, not these builds. Run each `pose` separately,
closing the app normally before the next command. Repeat with `$b`.

```powershell
$homeDir = "$PWD\.state\home\tabularis"
$env:TABULARIS_DATA_DIR = "$homeDir\AppData\Roaming\tabularis"
$env:WEBVIEW2_USER_DATA_FOLDER = "$homeDir\AppData\Local\WebView2"
$env:BENCH_LOCAL = $a
& $py -m bench pose tabularis --engine postgres --dedicated
& $py -m bench pose tabularis --engine postgres --full --dedicated
```

Confirm the Bench connection (300,230), editor (1000,200), results (1000,700),
500-row selector (1680,453) and All (1524,631). Check that All persists
after the next query. Save any coordinate corrections per build. Confirm the
PostgreSQL plugin is `1.0.0-rc.17` and all writes, including WebView2 and the
plugin, stay under `$homeDir`. Stop if they don't: installed plugins do **not**
follow `TABULARIS_DATA_DIR`; SQLly also redirects `APPDATA` and `LOCALAPPDATA`.

Run one last **default** pose on the **newer** build. Seeding from the older
release can open [What's New](../packages/web-ui/src/App.tsx) on B alone.
Close it normally after connecting, wait for its process tree to exit, then
archive that entire home once:

```powershell
$env:BENCH_LOCAL = $b
& $py -m bench pose tabularis --engine postgres --dedicated
& $py -c "import shutil; shutil.make_archive('.state/seed', 'zip', '.state/home/tabularis')"
$seed = (Get-FileHash .\.state\seed.zip).Hash.ToLowerInvariant()
```

SQLly normally seeds even S1, keeps downloaded drivers and warms S2 separately
for each build. In the **disposable SQLly clone only**, replace `data = t["fn"](s)`
in `bench\cli.py` (`run_tool`) with this block at the same indentation. It
sets up the profile before the launch timer and saves G3's actual CSV after
the copy timer. Never publish the profiles, archive or unreviewed clipboard.

```python
if t["id"] in ("S1", "S2"):
    s.home.rename(STATE / f"unused-{time.time_ns()}")
    if t["id"] == "S1":
        for name in ("Roaming", "Local/Temp", "LocalLow"):
            (s.home / "AppData" / name).mkdir(parents=True)
    else:
        shutil.unpack_archive(STATE / "seed.zip", s.home)
data = t["fn"](s)
if t["id"] == "G3":
    (out / f"copy-{rep}.csv").write_bytes(s.input.get_clipboard())
```

For visual timing, record the dedicated display with frame timestamps on
the Windows performance-counter clock. In `bench\session.py`, immediately
before `return out` in `Session.measure`, add `print(f"start_ns={t0}", flush=True)`.
This logs the actual launch or key-down origin on that same clock, not the
time the report was written. Keep the local `git diff` with the run.

## Collect and verify

After caching the plugin, run both builds without external network access,
keeping loopback available. An empty profile doesn't disable startup update
checks. First do a practice run with `--reps 1` and separate output names:
verify both releases reopen the restored snapshot at the same workspace
without version, migration or update prompts. Discard any trial with a prompt.

Use a new output name every time (`raw.jsonl` is appended to). Keep the
console log, raw files, recording and failures, including interrupted runs.
Don't bypass display/OCR checks. Use the calibrated coordinates for each build.

```powershell
function Measure-Build($build, $name) {
    if (Test-Path ".\results\$name") { throw "Choose a new output name" }
    if ((Get-FileHash .\.state\seed.zip).Hash -ne $seed) { throw 'Seed changed' }
    $env:BENCH_LOCAL = $build
    & $py -m bench run --tools tabularis --engine postgres --max-tier 100k `
        --tests S1,S2,Q2,F3,R5,G1,G2,G3,E2 --reps 3 --out $name --dedicated |
        Tee-Object "$lab\$name.log"
}
Measure-Build $a before
Measure-Build $b after
```

For each trial subtract `start_ns` from the first qualifying frame timestamp
in ns and divide by 1,000,000. Match the action to the test and repetition
in the log. A spinner or the previous `reset_marker` isn't a result. If the
clock, frame, action or outcome can't be confirmed, leave the check `null`.

| Test | Evidence to record |
| --- | --- |
| S1 / S2 | `window_ms` is only window detection. For `usable_ms` use the first frame with the interactive welcome or workspace controls enabled, not a splash. Verify the control responds during calibration. S1 has no app files; S2 uses the same `$seed` every time. Neither implies a cold OS cache. |
| Q2 | `SELECT * FROM rows_5k;` at the default limit. Record first readable fixture cells (`visible_ms`) and verify 500 rows on the page, not 500 simultaneously in the viewport. The [pagination query](../src-tauri/src/drivers/common/query.rs) can request one extra row to detect another page. |
| F3 | `SELECT * FROM rows_100k;` after choosing All and settling **in setup**. Time first readable cells as above. Require 100,000 returned and 100,000 grid rows accessible; confirm the end with G2. |
| R5 / E2 | Verify the syntax error for `SELEC * FRM rows_100;` is actually shown. For the 1 MB paste, check the editor contains the beginning and end of `bench.datagen.big_script(1_000_000)`, not just a paste animation. |
| G1 / G2 | Record the first visible row **positions** before and after scrolling the 100k grid. Check Ctrl+End reaches position 100,000. Don't infer positions from IDs in unordered SQL or from changing pixels. |
| G3 | With All, CSV, comma, headers and `null` for NULL, verify all 5,000 copied rows as below. A byte count or 4,999 newlines alone isn't proof. |

From the harness directory, run this for each build. It compares all fields,
allowing for row order, decimal and timestamp formatting and PostgreSQL's
NULL notes. Mark only matching copies as verified.

```powershell
@'
import csv, io, sys
from collections import Counter
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from bench.datagen import COLUMNS, row

def fields(r):
    if len(r) != len(COLUMNS):
        raise ValueError("wrong column count")
    r[8:10] = map(Decimal, r[8:10])
    r[11] = datetime.fromisoformat(r[11])
    if r[12] == "null":
        r[12] = ""
    return tuple(r)

expected = Counter(map(fields, csv.reader(map(row, range(1, 5001)))))
def matches_fixture(data):
    rows = csv.reader(io.StringIO(data.decode("utf-8-sig")), strict=True)
    return next(rows, None) == COLUMNS and Counter(map(fields, rows)) == expected

for path in Path(sys.argv[1]).glob("copy-*.csv"):
    print(path.name, matches_fixture(path.read_bytes()))
'@ | & $py - .\results\before
```

`rows_served` comes from PostgreSQL counters; `wire_mb` is server-to-client
traffic in decimal MB. SQLly's `first_rows_ms` is a pixel-change heuristic,
not `visible_ms`. `final_ms` for queries is the later of the last substantial
paint and last response, subject to screen, network and CPU settling checks.
`mem_peak_mb` is the maximum **combined private MiB** sampled about every
250 ms. Confirm the app, WebView2 children and active driver appear in the
process tree; short spikes between samples may be missed.

## Compare offline

Keep SQLly's `environment.json` and `raw.jsonl` unchanged. Add `checks.json`
beside them in each result directory. This **synthetic** example shows one
entry; supply one per `rep` starting at 1, including failed attempts. Replace
the sample S2 hash with `$seed`. Use the same recording setup and enter the
slower observed frame interval across both recordings as `frame_ms`.

```json
{
  "plugin": "1.0.0-rc.17",
  "webview2": "145.0.0.0",
  "settings": "Offline, English, light, 500/All, CSV with headers, comma, null",
  "frame_ms": 10,
  "reps": [{
    "S1": {"profile": "empty", "usable_ms": 750},
    "S2": {"profile": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "usable_ms": 420},
    "Q2": {"displayed": 500, "visible_ms": 60},
    "F3": {"accessible": 100000, "visible_ms": 160},
    "G1": {"from": 1, "to": 80}, "G2": {"last": 100000},
    "G3": true, "R5": true, "E2": true
  }]
}
```

```powershell
node --test "$repo\scripts\compare-windows-benchmarks.test.mjs"
node "$repo\scripts\compare-windows-benchmarks.mjs" .\results\before .\results\after
```

The [comparator](../scripts/compare-windows-benchmarks.mjs) reports rejected
attempts, requires three valid samples per scenario per build and refuses
different environments, settings, seeds or page fetch counts. Repeat into new
directories with more repetitions if needed. The recorder and harness can
see the same event a tick apart. Deltas within the slower screen or recording
interval are inconclusive, with a 50 ms minimum for `window_ms` because SQLly
polls for windows. Larger deltas alone don't prove a trend.

**Example excerpt from synthetic tests, not Windows measurements:**

| Scenario / metric | Before, median (min-max) | After, median (min-max) | After - before |
| --- | ---: | ---: | ---: |
| Q2 rows_served | 501 (501-501), n=3 | 501 (501-501), n=4 | 0 |
| Q2 displayed | 500 (500-500), n=3 | 500 (500-500), n=4 | 0 |
| Q2 visible_ms | 60 (60-60), n=3 | 60 (60-60), n=4 | 0 (inconclusive, 10 ms) |
| Q2 final_ms | 100 (80-130), n=3 | 85 (70-100), n=4 | -15 |

Attach the Markdown with sanitized raw samples and failures. Include the
release commits and digests, harness revision and local changes, PostgreSQL,
plugin and WebView2 versions, CPU, cores, RAM, GPU/driver, OS, resolution,
scaling, refresh, recording interval, app settings and run order. Strip paths,
usernames, connection details, screenshots and raw error text before sharing.

Once results are saved, run `& $py -m bench db down --wipe-data` in the same
session and clone. This removes the disposable Compose project's volumes.
Close the shell and discard the private workspace, profiles, clipboard and
recordings. For a fresh comparison repeat setup on the same host.
