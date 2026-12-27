"""Bench start file: logs why the board started and its free memory, then runs the robot's firmware.

For testing only. Copy it as main.py, with the firmware beside it as relay_chip.py (README.md).
"mp" is MicroPython's own heap, read every 5 seconds. It counts garbage not collected yet as used, so it
falls and jumps back; the peaks show the real room. "chip" is the heap the Wi-Fi and the secure connection
use; its low is kept by the chip, so it includes dips between two lines.
"""
import esp32, gc, machine

print("boot: cause", machine.reset_cause())
_mp_low = gc.mem_free()


def _log(_timer):
    global _mp_low
    mp = gc.mem_free()
    _mp_low = min(_mp_low, mp)
    regions = esp32.idf_heap_info(esp32.HEAP_DATA)     # (total, free, largest free block, lowest free) each
    print("mem: mp %d low %d | chip %d low %d" % (mp, _mp_low, sum(r[1] for r in regions), sum(r[3] for r in regions)))


machine.Timer(0, period=5000, callback=_log)
import relay_chip
