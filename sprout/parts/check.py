"""Is a part ready to print? It asks five things of the part's files (README.md beside this file).

    python -B -m sprout.parts.check LIST.json NAME... --out DIR

LIST.json says what the files should hold, and each NAME is a part to be printed. The answer is printed and written
to DIR/LIST.answer.txt. On "ready to print" each named part's STL, made from the solid that was checked, is in
DIR/LIST.print/. Exit code: 0 ready to print, 1 don't print, 2 not checked, 3 not checked because the check
crashed or failed, or its answer couldn't be saved.
"""
import argparse
import contextlib
import multiprocessing
import signal
import sys
import time
import traceback
from pathlib import Path

LIMIT = 300  # seconds
NOT_LOOKED_AT = "not looked at: wall thickness, overhangs, strength"


def look(send, listing, names, made, limit):
    signal.setitimer(signal.ITIMER_REAL, limit + 5)  # it ends by itself if its parent is killed and can't stop it
    try:
        # Imported in the child, so that a CadQuery that won't load is a crash and not an old answer left in place.
        from . import measure

        measure.check(listing, names, made, lambda kind, text: send.send((kind, text)))
        send.send(("done", None))
    except Exception as error:
        traceback.print_exc()
        send.send(("crash", f"{type(error).__name__}: {error}"))


def hear(receive, child, limit, found):
    """Add what the child finds to `found`, and say whether it crashed."""
    end = time.monotonic() + limit
    while receive.poll(end - time.monotonic()):
        try:
            kind, text = receive.recv()
        except EOFError:
            child.join()
            kind, text = "crash", f"its process ended with code {child.exitcode}"
        if kind == "done":
            return False
        if kind == "crash":
            found["unknown"].append(f"the check crashed: {text}")
            return True
        found[kind].append(text)
    found["unknown"].append(f"still running after {limit:g} s, so it was stopped")
    return False


def write_up(listing, names, found, failed):
    """The exit code and the answer. `failed`: the check crashed, or the command failed or couldn't save."""
    noes, unknowns, notes = found["no"], found["unknown"], found["note"]
    if noes:
        verdict, code = "don't print", 1
    elif unknowns or failed:
        verdict, code = "not checked", 3 if failed else 2
    else:
        verdict, code = "ready to print", 0
    stls = found["stl"] if code == 0 else []
    lines = [verdict, f"size list: {listing}", f"parts named: {', '.join(names)}",
             *(f"STL to print: {stl} sha256 {sha}" for stl, sha in stls),
             *(f"no: {no}" for no in noes), *(f"could not check: {unknown}" for unknown in unknowns),
             *notes, NOT_LOOKED_AT]
    return code, "\n".join(lines) + "\n"


def remove_stls(folder):
    """Every STL in `folder`, finished or not. One that can't be removed doesn't keep the others."""
    failed = None
    for stl in folder.glob("*.stl*"):
        try:
            stl.unlink()
        except OSError as error:
            failed = error
    if failed:
        raise failed


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("list", type=Path, help="the part's list, a JSON file")
    parser.add_argument("names", nargs="*", metavar="NAME", help="a part to be printed")
    parser.add_argument("--out", type=Path, required=True, help="the folder for the answer and the STLs")
    parser.add_argument("--limit", type=float, default=LIMIT, help=f"seconds before it gives up (default {LIMIT})")
    args = parser.parse_args(argv)
    listing = args.list.resolve()
    answer = args.out / f"{listing.stem}.answer.txt"
    unfinished = answer.with_name(f"{answer.name}.part")  # saved under this name, then renamed
    made = args.out / f"{listing.stem}.print"  # a list's STLs have a folder of their own
    found = {"no": [], "unknown": [], "note": [], "stl": []}
    try:
        args.out.mkdir(parents=True, exist_ok=True)
        answer.unlink(missing_ok=True)
        unfinished.unlink(missing_ok=True)
        made.mkdir(exist_ok=True)
        remove_stls(made)

        # The files are read in a process of their own: a reader that loops or takes Python down must still be answered.
        # It is spawned, not forked: a fork of a process that has used CadQuery waits forever on OpenCASCADE's threads.
        spawn = multiprocessing.get_context("spawn")
        receive, send = spawn.Pipe(duplex=False)
        child = spawn.Process(target=look, args=(send, listing, args.names, made, args.limit))
        child.start()
        try:
            send.close()
            failed = hear(receive, child, args.limit, found)
        finally:
            child.kill()
            child.join()
    except Exception as error:
        traceback.print_exc()
        found["unknown"].append(f"the command failed: {type(error).__name__}: {error}")
        failed = True

    code, text = write_up(listing, args.names, found, failed)
    try:
        unfinished.write_text(text)
        if code == 0:
            for stl, _ in found["stl"]:
                Path(f"{stl}.part").replace(stl)
        unfinished.replace(answer)
    except Exception as error:
        found["unknown"].append(f"this answer couldn't be saved: {error}; any file at {answer} is from an older run")
        code, text = write_up(listing, args.names, found, True)
        with contextlib.suppress(OSError):
            unfinished.unlink()
    if code:
        with contextlib.suppress(OSError):
            remove_stls(made)
    print(text, end="")
    return code


def command(argv=None):
    """main, with a short answer for a fault outside all that it handles."""
    try:
        return main(argv)
    except Exception:  # left to Python it would exit 1, which means "don't print"
        traceback.print_exc()
        print(f"not checked: the check crashed\n{NOT_LOOKED_AT}")
        return 3


if __name__ == "__main__":
    sys.exit(command())
