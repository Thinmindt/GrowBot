# GrowBot on the Seeed XIAO ESP32C3

A smaller board for the same two-servo robot: 21 × 17.8 mm, with a battery charger built in. The program is
[`firmware/relay_chip.py`](../../firmware/relay_chip.py), the same file the Pico runs. Only the servo driver is this
folder's own.

**Tested on the bare board only.** It has not driven a servo yet, so keep the legs off the first time you connect them.

| file | what it does |
|---|---|
| `PicoRobotics.py` | The servo driver: left on D3 (GPIO 5), right on D10 (GPIO 10). Use it instead of `firmware/PicoRobotics.py`. |
| `check.py` | Run it once after flashing. It fails if MicroPython isn't 1.28.0 for the ESP32-C3 or lacks something the firmware calls. |
| `bench_main.py` | For testing only: logs why the board started and its free memory, then runs the firmware. |

## Wire it

- **Antenna first.** The board has none of its own; clip on the one it came with, and keep it off metal, which
  weakens the signal.
- **Servo signals:** left on D3, right on D10. Put a 10k resistor from each signal wire to ground, so the wire stays
  low while the board restarts or is being flashed.
- **Servo power** comes from its own supply, never from a pin of the board. Join the grounds.
- **Keep the USB-C reachable.** This port has no setup network, so a new Wi-Fi goes in over the cable.

## Install

You need Python 3 and a USB data cable. In this folder:

1. Install the tools and find the board's port (`COM5`, `/dev/ttyACM0`), then use it wherever `PORT` stands below:
   ```
   pip install esptool mpremote
   mpremote connect list
   ```
2. Download MicroPython **1.28.0** for the ESP32-C3,
   [`ESP32_GENERIC_C3-20260406-v1.28.0.bin`](https://micropython.org/resources/firmware/ESP32_GENERIC_C3-20260406-v1.28.0.bin),
   and compare its SHA-256 (`sha256sum`, or `Get-FileHash` in PowerShell):
   ```
   c749c22b6fe00cb8211a3b227ed6c0ce9babb518fd8f5a661f7496eb878fa895
   ```
3. Flash it. If the board isn't found, hold its BOOT button while you plug it in.
   ```
   esptool --chip esp32c3 --port PORT erase-flash
   esptool --chip esp32c3 --port PORT write-flash 0 ESP32_GENERIC_C3-20260406-v1.28.0.bin
   ```
4. Check it. The last line must say `check PASS`.
   ```
   mpremote connect PORT run check.py
   ```
5. Make a random pairing code. Whoever knows the code can drive the robot, and without one the firmware would use the
   end of the chip's id, which on this chip is its Wi-Fi address.
   ```
   python -I -c "import secrets, string; print('gb-' + ''.join(secrets.choice(string.ascii_lowercase + string.digits) for _ in range(12)))"
   ```
6. Write `secrets.py` in this folder (git ignores it). The board joins 2.4 GHz networks only; list every one it should
   know, such as home and the phone's hotspot.
   ```python
   PAIRING_CODE = "gb-..."
   WIFI_NETWORKS = [
       ("home-wifi-name", "home-password"),
       ("my-phone-hotspot", "hotspot-password"),
   ]
   ```
7. Copy the files and start it. Once the robot has been online, it restarts by itself about 8 seconds after `mpremote`
   stops it, so keep this on one line; if a copy is cut off, run it again.
   ```
   mpremote connect PORT cp PicoRobotics.py secrets.py ../../firmware/act_engine.py : + cp ../../firmware/relay_chip.py :main.py + reset
   ```
8. Check that it took your settings. This starts the firmware and shows its log:
   ```
   mpremote connect PORT exec "import main"
   ```
   It must show your own code after `PAIRING CODE:`, then `WIFI_OK`. Another code means `PAIRING_CODE` is missing or
   misspelled in `secrets.py`; `WIFI_FAIL` means a wrong name or password, or a network out of range. Close the log with
   Ctrl-C, then run `mpremote connect PORT reset`.
9. Pair the phone with your code ([BUILD.md](../../BUILD.md) step 4).

## What a restart does

The legs stretch when the board reports a power-on (cause 1). The causes were read on a board with MicroPython 1.28.0:

| restart | cause | stretch |
|---|---|---|
| power-on | 1 | yes |
| reset button | 1 | yes: the chip can't tell it from a power-on |
| the firmware restarts itself | 2 | no |
| watchdog | 3 | no |
| soft reset (Ctrl-D) | 5 | no |
| restart by `esptool` | 0 | no |

A dip in the board's power also counts as a power-on (read in MicroPython's source, not measured). If the legs stretch
over and over, unplug the servos and check the supply.

## Change its Wi-Fi

Edit `secrets.py`, plug the board in, run this, then do step 8 again:

```
mpremote connect PORT cp secrets.py : + reset
```

If `mpremote` hangs, run `esptool --chip esp32c3 --port PORT chip-id` and try again. Anything the computer sends while
the board is restarting blocks its USB input, and that command clears it.

## Test it on the bench

Copy the firmware under its own name and the test file as `main.py`, then watch the log:

```
mpremote connect PORT cp ../../firmware/relay_chip.py : + cp bench_main.py :main.py + reset
mpremote connect PORT repl
```

The log shows your Wi-Fi's name and the pairing code, so take both out before you share it. To go back, do step 7 again.
