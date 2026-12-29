"""A model's weight and balance, as a body folder for the kit, and its walking score.

  python -m sprout.shape build NUMBERS.json    body/NUMBERS/, only if the kit accepts it; never overwrites.
                                               NUMBERS is a body name: lowercase letters, digits, dashes, not stock
  python -m sprout.shape score NUMBERS.json    a modeled walking score; body/ is not touched

The numbers file (sprout/numbers/kit-stock.json is stock's). Grams, millimetres, g*mm^2. Axes as in
body/stock/body.xml: +x camera end, +y the robot's right, +z out of the screen.

  phone_g        the phone's weight
  battery_mm     centre of the battery pack
  backplate_mm   centre of the backplate's collision box; the kit can't remove it
  parts          what the case and electronics weigh; [] keeps stock's tray, backplate and electronics.
                 Otherwise list every one of them, the board and wiring too, each with:
    name           a label
    weight_g
    balance_mm     its balance point
    inertia_gmm2   turning resistance about that point: [Ixx, Iyy, Izz, Ixy, Ixz, Iyz], the tensor's own
                   entries (Ixy = -sum m*x*y)
    hull_mm        [x, y, z] points of its outline, or [] for a part inside the case; the simulator collides
                   the hull of every part's points together

The kit can't add a part, so the electronics box, which doesn't collide and training never varies, carries all
of them: it is sized, placed and turned to have their weight, balance point and turning resistance, and the
tray and backplate weigh nothing.
"""
import argparse
import contextlib
import io
import os
import sys
import tempfile
import xml.etree.ElementTree as ET

import mujoco
import numpy as np

from .kit import ROOT, canon, env
import gb  # noqa: E402  (after .kit, which has checked its hash)

# The rhythms tried: multiples of the stock tempo, stride and stance.
GRID = ((0.8, 1.0, 1.2), (0.8, 1.0, 1.2), (0.8, 1.0, 1.1))
PICK = range(9700000, 9700016)      # seeds the rhythm is picked on
REPORT = range(9800000, 9800050)    # fresh seeds it is reported on


def _text(values, unit=1.0):
    return ' '.join('%.12g' % (v / unit) for v in values)


def fit_box(parts):
    """One solid box with the parts' total weight, balance point and turning resistance, as geom attributes."""
    weights = np.array([p['weight_g'] for p in parts], float)
    points = np.array([p['balance_mm'] for p in parts], float)
    if not (weights > 0).all():
        raise ValueError('every part needs a weight_g above 0')
    total = weights.sum()
    centre = weights @ points / total
    tensor = np.zeros((3, 3))
    for p, weight, d in zip(parts, weights, points - centre):
        xx, yy, zz, xy, xz, yz = p['inertia_gmm2']
        tensor += np.array([[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]]) + weight * (d @ d * np.eye(3) - np.outer(d, d))
    moments, axes = np.linalg.eigh(tensor)
    spare = moments.sum() - 2 * moments     # Iy + Iz - Ix and so on: 2/3 m a^2 for a box of half-size a
    if spare.min() <= 0:
        raise ValueError('no real box has this turning resistance: its moments are %s g*mm^2, and each must be '
                         'less than the other two together' % _text(moments))
    axes[:, 2] = np.cross(axes[:, 0], axes[:, 1])     # eigh may return a mirrored set, which no turn can give
    quat = np.zeros(4)
    mujoco.mju_mat2Quat(quat, axes.flatten())
    return {'size': _text(np.sqrt(1.5 * spare / total), 1000), 'pos': _text(centre, 1000),
            'quat': _text(quat), 'mass': _text([total], 1000)}


def make(numbers, folder):
    """Write body.xml, body.json and seeds.json of a new body into folder, which is named after it."""
    name = os.path.basename(folder)
    root = ET.parse(os.path.join(gb.STOCK_DIR, 'body.xml')).getroot()    # drops comments: they describe stock
    geom = {g.get('name'): g for g in root.iter('geom')}
    geom['phone'].set('mass', _text([numbers['phone_g']], 1000))
    geom['batteries'].set('pos', _text(numbers['battery_mm'], 1000))
    geom['backplate'].set('pos', _text(numbers['backplate_mm'], 1000))
    parts = numbers['parts']
    if parts:
        for attr, value in fit_box(parts).items():
            geom['electronics'].set(attr, value)
        geom['tray'].set('mass', '0')
        geom['backplate'].set('mass', '0')
        hull = [v for p in parts for point in p['hull_mm'] for v in point]
        root.find('.//mesh[@name="tray_hull"]').set('vertex', _text(hull, 1000))
    os.makedirs(folder)
    ET.ElementTree(root).write(os.path.join(folder, 'body.xml'), encoding='utf-8')

    body = canon.load(os.path.join(gb.STOCK_DIR, 'body.json'))
    seeds = canon.load(os.path.join(gb.STOCK_DIR, 'seeds.json'))
    body['id'] = seeds['body_id'] = '%s-%s' % (body['id'], name)
    body['name'] = name
    gb.write_json(os.path.join(folder, 'body.json'), body)
    gb.write_json(os.path.join(folder, 'seeds.json'), seeds)
    gb.stamp_body(folder)


def gate(folder):
    """Raise unless the kit would accept this body folder and nothing overrides its parts' weights."""
    if ET.parse(os.path.join(folder, 'body.xml')).find('.//inertial') is not None:
        raise ValueError('body.xml has an <inertial> line, which would override the parts\' weights')
    stock = env.load_body(gb.STOCK_DIR)
    said = io.StringIO()
    report = gb.Report()
    with contextlib.redirect_stdout(said):
        gb.check_other_body(report, folder, stock, mujoco.MjModel.from_xml_string(stock['xml']))
    if report.fails:
        raise ValueError(said.getvalue().strip())


def build(path, bodies=gb.BODY_DIR):
    """The numbers file's body as bodies/<file name>. Made aside, so a refused body leaves nothing there."""
    name = os.path.splitext(os.path.basename(path))[0]
    dest = os.path.join(bodies, name)
    if not gb.NAME_RE.match(name) or name == 'stock':
        raise ValueError('the file name must be 1 to 32 lowercase letters, digits or dashes, starting with a letter '
                         'or digit, not "stock": %s' % name)
    if os.path.exists(dest):
        raise ValueError('body/%s already exists; remove it or rename the numbers file' % name)
    # Beside body/, on its filesystem, so one rename publishes the whole folder or none of it.
    with tempfile.TemporaryDirectory(dir=os.path.dirname(os.path.abspath(bodies))) as tmp:
        folder = os.path.join(tmp, name)
        make(canon.load(path), folder)
        gate(folder)
        os.rename(folder, dest)
    return dest


def rows(body, rhythm, seeds):
    """One 10 s episode per seed of a rhythm alone, on the kit's bench floor."""
    sim = env.GrowBotEnv('walk_fwd', body=body, profile='bench', dr=True, seed=0,
                         config={'rhythm': rhythm, 'res_deg': 1, 'actual_hz': 25})
    return [env.run_episode(sim, seed=s) for s in seeds]


def score(path, pick=PICK, report=REPORT, grid=GRID):
    """Print the modeled walk of a numbers file's body beside stock's, and return the reported episodes."""
    stock = env.load_body(gb.STOCK_DIR)
    stock_rhythm = stock['seeds']['forward']
    tried = [(t, s, h) for t in grid[0] for s in grid[1] for h in grid[2]]

    def scaled(multiples):
        return gb.scaled_seed(stock_rhythm, *multiples, 1.0)

    def best(body):
        def rank(multiples):
            s = gb.summary(rows(body, scaled(multiples), pick))
            return -s['falls'], s['mean']
        return max(tried, key=rank)

    with tempfile.TemporaryDirectory() as tmp:
        new = env.load_body(build(path, tmp))
        # Both bodies get the same search, so a picked score doesn't credit the shape with what tuning gives.
        picks = {'stock_picked': best(stock), 'picked': best(new)}
        result = {'stock': rows(stock, stock_rhythm, report),
                  'built': rows(new, stock_rhythm, report),
                  'stock_picked': rows(stock, scaled(picks['stock_picked']), report),
                  'picked': rows(new, scaled(picks['picked']), report)}

    name = os.path.basename(path)
    print('turning resistance is an estimate (a print isn\'t evenly solid); plus = screen-forward')
    print('each body\'s rhythm is picked from %d on %d seeds; scores are on %d fresh seeds'
          % (len(tried), len(pick), len(report)))
    for key, label, other in (('stock', 'stock body, stock rhythm', None), ('built', 'new body, stock rhythm', 'stock'),
                              ('stock_picked', 'stock body, picked rhythm', None),
                              ('picked', 'new body, picked rhythm', 'stock_picked')):
        cm = [r['forward_cm'] for r in result[key]]
        s = gb.summary(result[key])
        more = ''
        if other:
            d = gb.paired(result[key], result[other])
            more += ', new minus stock %+.1f cm (95%% CI %+.1f to %+.1f)' % (d['mean'], d['lo'], d['hi'])
        if key in picks:
            more += '  (tempo x%g, stride x%g, stance x%g)' % picks[key]
        print('modeled  %s  %-25s bench floor: mean %+.1f (median %+.1f) cm/10 s (range %+.1f to %+.1f), '
              '%d of %d fell, drift %.1f cm, turn %.0f deg%s'
              % (name, label, s['mean'], s['median'], min(cm), max(cm), s['falls'], s['n'], s['drift'], s['turn'],
                 more))
    return result


def main():
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    p.add_argument('action', choices=('build', 'score'))
    p.add_argument('numbers')
    a = p.parse_args()
    try:
        if a.action == 'build':
            print('made %s' % os.path.relpath(build(a.numbers), ROOT))
        else:
            score(a.numbers)
    except KeyError as e:
        sys.exit('refused: the numbers file is missing %s' % e)
    except (OSError, ValueError) as e:
        sys.exit('refused: %s' % e)


if __name__ == '__main__':
    main()
