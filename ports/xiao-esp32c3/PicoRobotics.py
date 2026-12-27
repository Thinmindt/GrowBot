"""
PicoRobotics.py  --  GrowBot servo driver for the Seeed XIAO ESP32C3.

Same name and same two calls as firmware/PicoRobotics.py, so relay_chip.py runs unchanged on top:
    board = KitronikPicoRobotics()
    board.servoWrite(port, deg)        # port 1 = LEFT, port 3 = RIGHT; deg 0..180
    board.release(port)                # no pulses: the servo goes limp

Two servos wired straight to the board, no servo chip. The Pico's driver looks for one on GPIO 8 and 9,
which the ESP32-C3 reads at boot to choose its boot mode, so this driver never touches them.
"""
from machine import Pin, PWM

# D3 = GPIO 5 and D10 = GPIO 10 in Seeed's pin table. D0-D2 stay free for analog readings, D4/D5 for I2C.
GPIO_PINS = {1: 5, 3: 10}

_FREQ = 50
_MIN_US, _MAX_US = 500, 2500
_PERIOD_US = 1_000_000 // _FREQ


def _duty(deg):
    deg = max(0, min(180, deg))
    us = _MIN_US + (_MAX_US - _MIN_US) * deg / 180
    return int(us / _PERIOD_US * 65535)


class KitronikPicoRobotics:
    def __init__(self):
        # Frequency and zero duty go in at creation: a bare PWM(pin) starts at 5 kHz, half on.
        self.pwm = {port: PWM(Pin(gpio), freq=_FREQ, duty_u16=0) for port, gpio in GPIO_PINS.items()}

    def servoWrite(self, port, deg):
        self.pwm[port].duty_u16(_duty(deg))

    def release(self, port):
        self.pwm[port].duty_u16(0)
