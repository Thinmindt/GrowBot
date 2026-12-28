# Modeling environment

[CadQuery](https://cadquery.readthedocs.io) builds solid parts in Python. This folder installs it for an agent
that models Sprout's parts, in a Python environment of its own beside the training one, and checks that it works:
the agent can build a part, measure it, and see whether two parts fit. It changes nothing in the training kit.

| File | What it is |
|---|---|
| [requirements.txt](requirements.txt) | CadQuery and every package it needs, each pinned to one version and one file hash |
| [install.sh](install.sh) | builds the environment in a throwaway container |
| [check.py](check.py) | models two parts, checks their sizes, fit and files; `CALLS` lists the CadQuery calls it covers |
| [test_check.py](test_check.py) | shows that the check fails on a wrong part, a wrong file or a CadQuery call that does nothing |

## Install

It needs Docker and an image with Python 3.11, `python3-venv` and `libGL.so.1` (Debian's `libgl1`). Give it a folder
that doesn't exist yet (after a failed install, delete it first); the environment takes about 1.8 GB. Run it from a Linux checkout: git on Windows may write
these files with line endings that bash refuses (`set: pipefail: invalid option name`).

```bash
bash modeling/install.sh IMAGE NEW_FOLDER
```

A package's own code never runs on the host: pip runs in the container, accepts only ready-built wheels, and refuses a file whose hash
isn't in `requirements.txt`. The hashes show you got the same files as last time, not that the files are safe.
Mount the folder read-only at `/workspace/extra/modeling`; that is what keeps the agent from changing it.

**Open only STEP and STL files you or someone you trust made.** The readers in CadQuery's geometry kernel have
known flaws with no fix listed (read 2026-12-28).

## Check

Run both from this repository's root, inside a container that has the folder mounted, never on the host: after installing, and again after any
version change.

```bash
/workspace/extra/modeling/bin/python modeling/check.py --out DIR
/workspace/extra/modeling/bin/python -m unittest discover modeling
```

The first prints what it measured beside what it wanted, and writes `bar.step`, `bar.stl` and `bar-and-block.svg` to
`DIR`, a folder that exists. The parts' sizes and volumes were worked out by hand; the STEP and STL volumes are compared
with the bar's own. Its exit code is 0 when the parts fit, 3 when they overlap (try
`--tight`), and 1 when a figure is off or CadQuery itself broke. The 0.2 mm gap is only a test value.

## Change a version

In the same image, ask pip what it would install (it downloads, but installs nothing), and write the pins again:

```bash
python3 -m venv /tmp/v
/tmp/v/bin/python -m pip install --dry-run --only-binary :all: --report /tmp/report.json cadquery==2.8.0
python3 -c '
import json
for i in json.load(open("/tmp/report.json"))["install"]:
    m, a = i["metadata"], i["download_info"]["archive_info"]
    print(m["name"] + "==" + m["version"], "--hash=" + a["hash"].replace("=", ":"))
'
```

Then install into a new folder and run the check. If pip finds no wheel for a package, stop there; don't build one from source.

## Licenses

CadQuery is Apache-2.0. Its geometry kernel, OCCT, is LGPL 2.1 with an exception; the `cadquery-ocp` package that
carries it names only Apache-2.0. CasADi is LGPL 3 or later. NLopt's package says MIT, but its compiled library is
LGPL 2.1 or later. None of these packages is copied into this repository.
