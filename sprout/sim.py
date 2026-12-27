"""The loop for any number of joints.

The episode setup, the random draws and the tick follow Brit's train/env.py (PolyForm Noncommercial 1.0.0,
LICENSE at the repo root) line for line, so that a seed gives the same episode. The order of the draws matters.

mode 'normal' stops on the walk's tip rule, on the gravity the walk sees.
mode 'compare' (for tests; no file can set it) starts from 0 and ends on the kit's one-tick fall rule.
"""
import math

import mujoco
import numpy as np

from . import rules
from .kit import env

KIT_TICKS_PER_S = 25


class Sim:
    def __init__(self, body, walk, profile='bench', dr=True, mode='normal', trims=None, start=None):
        if mode not in ('normal', 'compare'):
            raise ValueError('unknown mode ' + mode)
        self.body, self.walk, self.mode, self.dr = body, walk, mode, dr
        self.prof = dict(env.PROFILES[profile])
        if self.prof['rates'] and body.ticks_per_s != KIT_TICKS_PER_S:
            raise ValueError("the training mix's tick rates are the kit's, for %d ticks a second" % KIT_TICKS_PER_S)
        self.trims = {n: float((trims or {}).get(n, 0)) for n in body.names}
        if mode == 'compare':
            start = dict.fromkeys(body.names, 0.0)
        self.start = {j['id']: float(start[j['id']] if start else j['stand']) for j in body.joints}
        spec = mujoco.MjSpec.from_string(body.xml)
        m = spec.compile()
        self.qadr, self.act, self.dofs = [], [], []
        for name in self._sim_joints(m):
            jid = m.joint(name).id
            self.qadr.append(int(m.jnt_qposadr[jid]))
            self.dofs.append(int(m.jnt_dofadr[jid]))
            self.act.append(next(a for a in range(m.nu) if m.actuator_trntype[a] == mujoco.mjtTrn.mjTRN_JOINT
                                 and m.actuator_trnid[a][0] == jid))
        # every shape on a jointed body is a foot, as in the kit
        self.feet = [mujoco.mj_id2name(m, mujoco.mjtObj.mjOBJ_GEOM, g) for name in self._sim_joints(m)
                     for g in range(m.ngeom) if m.geom_bodyid[g] == m.jnt_bodyid[m.joint(name).id]]
        self.base0 = dict(phone_x=float(spec.geom(env.PHONE).pos[0]), phone_m=float(spec.geom(env.PHONE).mass),
                          batt_x=float(spec.geom(env.BATTERY).pos[0]), batt_m=float(spec.geom(env.BATTERY).mass),
                          feet=[float(spec.geom(n).size[0]) for n in self.feet])

    def _sim_joints(self, m):
        """Model joint names in `out` order."""
        return [j['sim_joint'] for j in self.body.joints]

    # ---------- random knobs ----------
    def _u(self, k):
        lo, hi = self.prof[k]
        v = self.rng.uniform(lo, hi) if self.dr else 0.5 * (lo + hi)
        self.params[k] = float(v)
        return v

    def _build(self):
        P, b0 = self.prof, self.base0
        dm = self._u('battery_cells_g') + self._u('battery_holder_g')
        dphone = self._u('phone_g')
        pdx, bdx = self._u('phone_dx_mm') / 1000, self._u('battery_dx_mm') / 1000
        if not self.dr:
            pdx = bdx = 0.0
        spec = mujoco.MjSpec.from_string(self.body.xml)
        g = spec.geom(env.BATTERY)
        g.pos[0], g.mass = round(b0['batt_x'] + bdx, env.GRID), round(b0['batt_m'] + dm / 1000, env.GRID)
        g = spec.geom(env.PHONE)
        g.pos[0], g.mass = round(b0['phone_x'] + pdx, env.GRID), round(b0['phone_m'] + dphone / 1000, env.GRID)
        if P['foot_half_mm']:
            dfoot = self._u('foot_half_mm') / 1000
            for n, size0 in zip(self.feet, b0['feet']):
                spec.geom(n).size[0] = round(size0 + dfoot, env.GRID)
        spec.add_sensor(name='gyro', type=mujoco.mjtSensor.mjSENS_GYRO, objtype=mujoco.mjtObj.mjOBJ_SITE,
                        objname=env.IMU)
        spec.add_sensor(name='acc', type=mujoco.mjtSensor.mjSENS_ACCELEROMETER, objtype=mujoco.mjtObj.mjOBJ_SITE,
                        objname=env.IMU)
        m = spec.compile()
        mu, tor = self._u('friction'), self._u('torsion')
        m.geom_friction[:, 0] = mu
        m.geom_friction[:, 1] = tor
        kp, f = self._u('kp'), self._u('force')
        for i in self.act:
            asym = self._u('leg_force_asym')
            a = m.actuator(i)
            a.gainprm[0], a.biasprm[1], a.biasprm[2] = kp, -kp, -env.KV
            a.forcerange[:] = [-f * asym, f * asym]
        if P['rolling']:
            m.geom_friction[:, 2] = self._u('rolling')
            damp = self._u('joint_damping')
            for dof in self.dofs:
                m.dof_damping[dof] = damp
        self.m, self.d = m, mujoco.MjData(m)
        self.slew = math.radians(self._u('slew_dps'))
        self.trim_err = [math.radians(self._u('trim_err_deg')) for _ in self.act] if self.dr \
            else [0.0] * len(self.act)
        self.act_delay = int(round(self._u('act_delay_s') * self.actual_hz))
        self.obs_delay = int(round(self._u('obs_delay_s') * self.actual_hz))
        tilt = self.rng.normal(0, self.prof['imu_tilt_rad'], 3) if self.dr else np.zeros(3)
        self.imu_R = env._rot(tilt)
        self.base = m.body(env.BASE).id

    def _surface(self, seed):
        profile = self.prof['surface']
        if profile == 'original':
            return
        rng = np.random.default_rng((int(seed) if seed is not None else int(self.rng.integers(2 ** 31))) ^ 930672)
        if profile == 'mixed':
            profile = rng.choice(['original', 'grippy', 'compliant'], p=[.4, .3, .3])
        self.params['surface_profile'] = str(profile)
        if profile == 'original':
            return
        ranges = {'grippy': [(1.2, 3.), (.02, .12), (.005, .005), (.99, .99)],
                  'compliant': [(1.2, 3.), (.02, .12), (.015, .04), (.7, .95)]}
        mu, tor, tau, imp = [rng.uniform(*r) for r in ranges[profile]]
        fl = self.m.geom(env.FLOOR)
        fl.priority[0] = 1
        fl.friction[:2] = [mu, tor]
        fl.solref[:] = [tau, 1.]
        fl.solimp[:] = [imp, imp, .01, .5, 2.]

    # ---------- the run ----------
    def reset(self, seed):
        self.rng = np.random.default_rng(seed)
        self.params = {}
        self.actual_hz = float(self.body.ticks_per_s)
        if self.prof['rates']:
            rate_seed = int(seed or self.rng.integers(2 ** 31)) ^ 9503   # as the kit does, seed 0 included
            self.actual_hz = float(np.random.default_rng(rate_seed).choice(list(self.prof['rates'])))
        self._build()
        self._surface(seed)
        self.params['actual_hz'] = self.actual_hz
        m, d = self.m, self.d
        yaw = self.rng.uniform(-math.pi, math.pi)
        a = math.radians(env.START_TILT_DEG if not self.prof['start_tilt_deg'] else
                         (self.rng.uniform(*self.prof['start_tilt_deg']) if self.dr
                          else sum(self.prof['start_tilt_deg']) / 2))
        d.qpos[3:7] = env._qmul(np.array([math.cos(yaw / 2), 0, 0, math.sin(yaw / 2)]),
                                np.array([math.cos(a / 2), 0, math.sin(a / 2), 0]))
        d.qpos[2] = 0.14
        first = [rules.servo(j, self.start[j['id']], self.trims[j['id']]) for j in self.body.joints]
        self.q_int = self._targets(first)
        self._apply(self.q_int)
        for _ in range(int(1.5 / m.opt.timestep)):
            mujoco.mj_step(m, d)
        self.t, self.physics_steps, self.ticks_done = 0.0, 0, 0
        self.stride = self.rng.uniform(0, 1) * 0   # always 0; the draw keeps the kit's random order
        self.queue = [list(first)] * (self.act_delay + 1)
        self.sensed = [self._sense()] * (self.obs_delay + 1)
        self.prev = [0.0] * len(self.walk.order)
        self.frames = None
        self.tip = rules.Tip(self.walk.tip)
        self.fell = False
        R = d.xmat[self.base].reshape(3, 3)
        self.start_pos = d.xpos[self.base].copy()
        self.heading = self._flat(R)

    def _flat(self, R):
        """The body's forward axis laid on the floor; its x or y axis if that one points straight up."""
        axis = 'xyz'.index(self.body.forward[1])
        sign = -1.0 if self.body.forward[0] == '-' else 1.0
        h = sign * R[:, axis]
        h[2] = 0
        if np.linalg.norm(h) < 1e-5:
            h = R[:, 0 if axis else 1].copy()
            h[2] = 0
        return h / np.linalg.norm(h)

    def forward_cm(self):
        return float(100 * (self.d.xpos[self.base] - self.start_pos) @ self.heading)

    def _targets(self, servos):
        """Servo numbers (in `out` order) -> sim joint radians."""
        return [j['sign'] * math.radians(s - j['neutral'] - self.trims[j['id']])
                for j, s in zip(self.body.joints, servos)]

    def _apply(self, q):
        for k, a in enumerate(self.act):
            self.d.ctrl[a] = q[k] + self.trim_err[k]

    def _sense(self):
        g = self.imu_R @ self.d.sensor('gyro').data
        acc = self.imu_R @ self.d.sensor('acc').data
        if self.dr:
            g = g + self.rng.normal(0, self.prof['gyro_noise'], 3)
            acc = acc + self.rng.normal(0, self.prof['acc_noise'], 3)
        return [float(v) for v in g], [float(v) for v in acc]

    def _net(self, gyro, gravity):
        """Raw outputs, one for each joint in the network's order. Without a network there are none."""
        if not self.walk.layers:
            return []
        f = rules.frame(gyro, gravity, self.prev, self.stride)
        self.frames = [f] * self.walk.ticks if self.frames is None else self.frames[1:] + [f]
        return [float(v) for v in env.mlp(self.walk.layers, [v for fr in reversed(self.frames) for v in fr])]

    def _deliver(self, servos):
        """This tick's command goes in; the one the servos get comes out. A lost packet repeats the last."""
        if not (self.dr and self.rng.random() < self.prof['drop_prob']):
            self.queue.append(servos)
        else:
            self.queue.append(self.queue[-1])
        return self.queue.pop(0)

    def tick(self):
        """One control tick. Returns the replay's row, or the stop that replaced it."""
        n = self.ticks_done + 1
        ms = round(self.physics_steps * self.m.opt.timestep * 1000)
        gyro, gravity = self.sensed[0]
        if self.mode == 'normal':
            lean = rules.leans(gravity)
            if self.tip.feed(ms, lean):
                return dict(tick=n, stop='tipped', z=lean[0], y=lean[1])
        out = self._net(gyro, gravity)
        self.stride += (1 / self.body.ticks_per_s) * self.walk.strides_per_s
        f = rules.fade(self.ticks_done, self.body.ticks_per_s)
        by_name = dict(zip(self.walk.order, out))
        net = {name: by_name.get(name, 0.0) for name in self.body.names}
        angle = {name: rules.angle(self.walk.joints[name], self.stride, f, net[name], self.start[name])
                 for name in self.body.names}
        servos = [rules.servo(j, angle[j['id']], self.trims[j['id']]) for j in self.body.joints]

        self.ticks_done = n
        target_steps = round(n / self.actual_hz / self.m.opt.timestep)
        nsub = target_steps - self.physics_steps
        self.physics_steps = target_steps
        self.applied = self._deliver(servos)
        target = self._targets(self.applied)
        step = self.slew * self.m.opt.timestep
        for _ in range(nsub):   # the servo's own setpoint moves at its top speed
            for k in range(len(self.act)):
                self.q_int[k] += max(-step, min(step, target[k] - self.q_int[k]))
            self._apply(self.q_int)
            mujoco.mj_step(self.m, self.d)
        self.t += nsub * self.m.opt.timestep
        tilt = math.degrees(math.acos(max(-1, min(1, self.d.xmat[self.base].reshape(3, 3)[2, 2]))))
        self.fell = self.mode == 'compare' and (tilt < 15 or tilt > 115)
        self.prev = out
        self.sensed = self.sensed[1:] + [self._sense()]
        return dict(tick=n, ms=ms, age_ms=round(1000 * self.obs_delay / self.actual_hz), gyro=gyro,
                    gravity=gravity, lift=None, net=net, angle=angle, servo=servos)

    def done(self):
        return self.fell or self.t >= env.EP_SECONDS - 1e-8

    def run(self, seed):
        """(rows, stop or None) for one episode."""
        self.reset(seed)
        rows = []
        while not self.done():
            row = self.tick()
            if 'stop' in row:
                return rows, row
            rows.append(row)
        return rows, None
