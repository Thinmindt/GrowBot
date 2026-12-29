"""Is a part ready to print? It asks five things of the part's files (README.md beside this file).

    python -B -m sprout.parts.check LIST.json NAME... --out DIR

LIST.json says what the files should hold, and each NAME is a part to be printed. The answer is printed and written
to DIR/LIST.answer.txt. Exit code: 0 ready to print, 1 don't print, 2 not checked, 3 not checked because the check
crashed.
"""
import argparse
import multiprocessing
import sys
from pathlib import Path

LIMIT = 300  # seconds
NOT_LOOKED_AT = "not looked at: wall thickness, overhangs, strength"


def look(send, listing, names):
    # Imported in the child, so that a CadQuery that won't load is a crash and not an old answer left in place.
    from . import measure

    send.send(measure.check(listing, names))


def write_up(listing, names, noes, unknowns, notes):
    """The exit code and the answer."""
    verdict, code = ("don't print", 1) if noes else ("not checked", 2) if unknowns else ("ready to print", 0)
    lines = [verdict, f"size list: {listing}", f"parts named: {', '.join(names)}",
             *(f"no: {no}" for no in noes), *(f"could not check: {unknown}" for unknown in unknowns),
             *notes, NOT_LOOKED_AT]
    return code, "\n".join(lines) + "\n"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("list", type=Path, help="the part's list, a JSON file")
    parser.add_argument("names", nargs="*", metavar="NAME", help="a part to be printed")
    parser.add_argument("--out", type=Path, required=True, help="the folder for the answer")
    parser.add_argument("--limit", type=float, default=LIMIT, help=f"seconds before it gives up (default {LIMIT})")
    args = parser.parse_args(argv)
    listing = args.list.resolve()
    args.out.mkdir(parents=True, exist_ok=True)
    answer = args.out / f"{listing.stem}.answer.txt"
    answer.unlink(missing_ok=True)

    # The files are read in a process of their own: a reader that loops or takes Python down must still be answered.
    # It is spawned, not forked: a fork of a process that has used CadQuery waits forever on OpenCASCADE's threads.
    spawn = multiprocessing.get_context("spawn")
    receive, send = spawn.Pipe(duplex=False)
    child = spawn.Process(target=look, args=(send, listing, args.names))
    child.start()
    send.close()
    crashed = False
    findings = [], [f"still running after {args.limit:g} s, so it was stopped"], []
    if receive.poll(args.limit):
        try:
            findings = receive.recv()
        except EOFError:
            crashed, findings = True, ([], ["the check crashed; its error is printed above"], [])
    child.kill()
    child.join()

    code, text = write_up(listing, args.names, *findings)
    answer.write_text(text)
    print(text, end="")
    return 3 if crashed else code


if __name__ == "__main__":
    sys.exit(main())
