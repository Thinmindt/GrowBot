"""The page's arithmetic: waves, fade, angles, servo numbers and the tip stop. No simulator here."""
import math

from .kit import env

FADE_S = 0.7
SPEED = {'smooth': 3.0, 'sine': math.pi}   # peak slope per unit swing, per stride


def wave(kind, q, duty):
    """-1..1 at q strides. smooth: train/env.py's stroke. sine: app/normal-spin.js."""
    q = env.frac(q)
    if kind == 'smooth':
        if q < duty:
            return -1 + 2 * env.smooth(q / duty)
        return 1 - 2 * env.smooth((q - duty) / (1 - duty))
    x = 0.5 * q / duty if q < duty else 0.5 + 0.5 * (q - duty) / (1 - duty)
    return math.sin(2 * math.pi * x)


def fade(ticks_done, ticks_per_s):
    return env.smooth(ticks_done / (FADE_S * ticks_per_s))


def angle(joint_walk, stride, f, net, start):
    """Degrees from neutral. stride is after this tick's step, net the raw output (-1..1)."""
    j = joint_walk
    target = j['middle'] + j['swing'] * wave(j['wave'], stride + j['offset'], j['duty'])
    return start * (1 - f) + target * f + j['correct'] * net


def servo(joint, angle_deg, trim):
    v = env.round_half_up(joint['neutral'] + trim + joint['sign'] * angle_deg * joint['gain'])
    return min(joint['max'], max(joint['min'], v))


def frame(gyro, gravity, prev, stride):
    """One network frame; stride is before this tick's step."""
    ph = 2 * math.pi * env.frac(stride)
    c = lambda v: max(-3.0, min(3.0, v))  # noqa: E731
    return ([c(gyro[0] / 5), c(gyro[1] / 5), c(gyro[2] / 5),
             gravity[0] / 9.81, gravity[1] / 9.81, gravity[2] / 9.81]
            + [float(v) for v in prev] + [math.sin(ph), math.cos(ph)])


def leans(gravity):
    """(z, y): degrees between the body's screen and side axes and straight up, or None without gravity."""
    mag = math.sqrt(sum(v * v for v in gravity))
    if mag < 0.01:
        return None
    return tuple(math.degrees(math.acos(max(-1.0, min(1.0, gravity[i] / mag)))) for i in (2, 1))


class Tip:
    """The walk file's tip stop: outside a band for TICKS ticks in a row, once AFTER_MS past the first tick."""
    TICKS = 5
    AFTER_MS = 1000

    def __init__(self, bands):
        self.bands, self.first_ms, self.count = bands, None, 0

    def feed(self, ms, lean):
        """lean = (z, y) or None. True when the stop fires."""
        if self.first_ms is None:
            self.first_ms = ms
        if ms - self.first_ms <= self.AFTER_MS:
            return False
        out = lean is not None and self.outside(lean)
        self.count = self.count + 1 if out else 0
        return self.count >= self.TICKS

    def outside(self, lean):
        return any(not self.bands[k][0] <= v <= self.bands[k][1] for k, v in zip(('z', 'y'), lean))
