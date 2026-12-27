"""On-board check for the XIAO ESP32C3:  mpremote run check.py   (nothing is saved on the board)

Fails if MicroPython isn't the pinned version for this chip, or if it lacks a built-in name that
relay_chip.py, act_engine.py or this folder's PicoRobotics.py uses.
"""
import binascii, json, machine, network, os, select, socket, ssl, sys, time

NAMES = """
binascii.b2a_base64 binascii.hexlify json.dumps json.loads os.urandom
machine.PWM.duty_u16 machine.PWRON_RESET machine.Pin machine.WDT.feed
machine.reset machine.reset_cause machine.unique_id
network.STA_IF network.WLAN.PM_NONE network.WLAN.active network.WLAN.config network.WLAN.connect
network.WLAN.disconnect network.WLAN.ifconfig network.WLAN.isconnected network.WLAN.scan network.WLAN.status
select.POLLERR select.POLLHUP select.POLLIN select.poll().poll select.poll().register
socket.getaddrinfo socket.socket.close socket.socket.connect socket.socket.settimeout ssl.wrap_socket
time.sleep_ms time.ticks_diff time.ticks_ms
"""

problems = []
if sys.implementation.version[:3] != (1, 28, 0):
    problems.append("MicroPython is %s, not 1.28.0" % (sys.implementation.version,))
if "ESP32C3" not in sys.implementation._machine:
    problems.append("board is " + sys.implementation._machine)
for name in NAMES.split():
    try:
        eval(name)
    except AttributeError:
        problems.append("missing " + name)

# The driver relies on both of these taking effect at creation, or a servo could move at boot.
pwm = machine.PWM(machine.Pin(5), freq=50, duty_u16=0)
time.sleep_ms(40)          # two frames: read sooner, the duty can still be the old one
if (pwm.freq(), pwm.duty_u16()) != (50, 0):
    problems.append("PWM starts at %s Hz, duty %s" % (pwm.freq(), pwm.duty_u16()))
pwm.deinit()

if problems:
    raise RuntimeError("check FAILED: " + "; ".join(problems))
print("check PASS: MicroPython 1.28.0 on", sys.implementation._machine)
