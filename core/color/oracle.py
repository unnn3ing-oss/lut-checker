#!/usr/bin/env python3
"""Writes committed reference JSON under core/color/reference/ from OpenColorIO 2.6.0.

Run with an interpreter that has opencolorio==2.6.0 and numpy, for example:
  python3 -m venv /tmp/ocio-venv
  /tmp/ocio-venv/bin/pip install opencolorio==2.6.0 numpy
  /tmp/ocio-venv/bin/python core/color/oracle.py

OCIO is the oracle for color-space conversions (input transforms, matrices, ACEScct, ACES 2.0 view).
The grade steps (exposure, white balance, CDL) are not OCIO transforms; they are applied here in numpy
from their parameters, with the white-balance matrix computed by an independent Python implementation
of the same formulas as core/color/grade.js. Those steps are therefore cross-checks, not OCIO output.
"""
import json
import pathlib
import tempfile

import numpy as np
import PyOpenColorIO as ocio

HERE = pathlib.Path(__file__).resolve().parent
REF = HERE / 'reference'
REF.mkdir(exist_ok=True)

STUDIO = ocio.Config.CreateFromBuiltinConfig('studio-config-v5.0.0_aces-v2.1_ocio-v2.6')
CG = ocio.Config.CreateFromBuiltinConfig('cg-config-v5.0.0_aces-v2.1_ocio-v2.6')
VIEW = 'ACES 2.0 - SDR 100 nits (Rec.709)'
DISPLAY = 'sRGB - Display'

RNG = np.random.default_rng(20261222)


def cpu(cfg, src, dst):
    return cfg.getProcessor(src, dst).getDefaultCPUProcessor()


def run(processor, values):
    a = np.array(values, dtype=np.float32).reshape(-1, 3)
    processor.applyRGB(a)
    return a.astype(np.float64)


def write(name, obj):
    (REF / name).write_text(json.dumps(obj, separators=(',', ':')) + '\n')
    print('wrote', name)


# ---------- color-space matrices (linear, probed by basis vectors) ----------
def probe_matrix(cfg, src, dst):
    basis = np.eye(3)
    out = run(cpu(cfg, src, dst), basis)  # rows are images of e_r, e_g, e_b
    return out.T.tolist()  # column j = image of e_j


def matrices():
    return {
        'linear_sgamut3cine_to_acescg': probe_matrix(STUDIO, 'Linear S-Gamut3.Cine', 'ACEScg'),
        'linear_sgamut3_to_acescg': probe_matrix(STUDIO, 'Linear S-Gamut3', 'ACEScg'),
        'linear_rec709_to_acescg': probe_matrix(CG, 'Linear Rec.709 (sRGB)', 'ACEScg'),
        'acescg_to_linear_rec709': probe_matrix(CG, 'ACEScg', 'Linear Rec.709 (sRGB)'),
    }


# ---------- transfer functions via OCIO ----------
def transfers():
    codes = np.arange(1024) / 1023.0
    slog3 = {}
    for name, space in [('cine', 'S-Log3 S-Gamut3.Cine'), ('s3', 'S-Log3 S-Gamut3')]:
        slog3[name] = run(cpu(STUDIO, space, 'ACEScg'), np.repeat(codes[:, None], 3, axis=1))[:, 0].tolist()
    x = np.concatenate([np.linspace(0, 0.02, 41), 0.18 * 2 ** np.linspace(-8, 6, 57), np.linspace(0, 8, 41)])
    cct = run(cpu(CG, 'ACEScg', 'ACEScct'), np.repeat(x[:, None], 3, axis=1))[:, 0].tolist()
    gamma24 = run(cpu(CG, 'Gamma 2.4 Encoded Rec.709', 'Linear Rec.709 (sRGB)'),
                  np.repeat(codes[:, None], 3, axis=1))[:, 0].tolist()
    return {
        'slog3_codes_10bit': codes.tolist(),
        'slog3_to_acescg_cine': slog3['cine'],
        'slog3_to_acescg_s3': slog3['s3'],
        'acescg_samples': x.tolist(),
        'acescg_to_acescct': cct,
        'bt1886_decode_codes': codes.tolist(),
        'bt1886_decode_linear709': gamma24,
    }


# ---------- full chain (grade in numpy from parameters) ----------
def kim_planck_xy(T):
    """Planckian locus approximation (Kim et al. 2002), valid 1667 K .. 25000 K."""
    if T <= 4000:
        x = -0.2661239e9 / T**3 - 0.2343589e6 / T**2 + 0.8776956e3 / T + 0.179910
    else:
        x = -3.0258469e9 / T**3 + 2.1070379e6 / T**2 + 0.2226347e3 / T + 0.240390
    if T <= 2222:
        y = -1.1063814 * x**3 - 1.34811020 * x**2 + 2.18555832 * x - 0.20219683
    elif T <= 4000:
        y = -0.9549476 * x**3 - 1.37418593 * x**2 + 2.09137015 * x - 0.16748867
    else:
        y = 3.0817580 * x**3 - 5.87338670 * x**2 + 3.75112997 * x - 0.37001483
    return x, y


def planck_duv_xy(T, duv):
    """Offset the Planckian point perpendicular in CIE 1960 uv by duv (positive = above the locus)."""
    x, y = kim_planck_xy(T)
    u = 4 * x / (-2 * x + 12 * y + 3)
    v = 6 * y / (-2 * x + 12 * y + 3)
    # numerical tangent of the locus in uv (toward higher T)
    x2, y2 = kim_planck_xy(T * 1.001)
    u2 = 4 * x2 / (-2 * x2 + 12 * y2 + 3)
    v2 = 6 * y2 / (-2 * x2 + 12 * y2 + 3)
    du, dv = u2 - u, v2 - v
    n = np.hypot(du, dv)
    # positive duv moves up in v (above the locus, greener)
    nu, nv = dv / n, -du / n
    u, v = u + duv * nu, v + duv * nv
    d = 2 * u - 8 * v + 4
    return 3 * u / d, 2 * v / d


BRAD = np.array([[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]])


def xy_to_xyz(x, y):
    return np.array([x / y, 1.0, (1 - x - y) / y])


CAT02 = np.array([[0.7328, 0.4296, -0.1624], [-0.7036, 1.6975, 0.0061], [0.0030, 0.0136, 0.9834]])


def cat02(src_xy, dst_xy):
    s = CAT02 @ xy_to_xyz(*src_xy)
    d = CAT02 @ xy_to_xyz(*dst_xy)
    return np.linalg.inv(CAT02) @ np.diag(d / s) @ CAT02


def bradford(src_xy, dst_xy):
    s = BRAD @ xy_to_xyz(*src_xy)
    d = BRAD @ xy_to_xyz(*dst_xy)
    return np.linalg.inv(BRAD) @ np.diag(d / s) @ BRAD


AP1_WHITE = (0.32168, 0.33767)
AP1_PRIMARIES = np.array([[0.713, 0.293], [0.165, 0.830], [0.128, 0.044]])


def rgb_to_xyz(prims, white):
    P = np.column_stack([xy_to_xyz(*p) for p in prims])
    S = np.linalg.solve(P, xy_to_xyz(*white))
    return P * S


def wb_matrix_acescg(as_shot_k, target_k, tint):
    """White balance in ACEScg (CAT02). Source white = planckian(target_k, duv 0.0005*tint),
    destination white = planckian(as_shot_k, duv 0). Equal K and zero tint is exactly the identity."""
    if target_k == as_shot_k and tint == 0:
        return np.eye(3)
    src = planck_duv_xy(target_k, 0.0005 * tint)
    dst = planck_duv_xy(as_shot_k, 0.0)
    ap1 = rgb_to_xyz(AP1_PRIMARIES, AP1_WHITE)
    return np.linalg.inv(ap1) @ cat02(src, dst) @ ap1


def cdl_nclamp(x, slope, offset, power, sat):
    base = x * slope + offset
    sop = np.where(base > 0, np.power(np.maximum(base, 0), power), base)
    luma = 0.2126 * sop[..., 0] + 0.7152 * sop[..., 1] + 0.0722 * sop[..., 2]
    return luma[..., None] + sat * (sop - luma[..., None])


def view_acescg_to_display(acescg):
    p = CG.getProcessor(ocio.DisplayViewTransform(src='ACEScg', display=DISPLAY, view=VIEW)).getDefaultCPUProcessor()
    return run(p, acescg)


def chain():
    codes = RNG.integers(0, 1024, size=(400, 3))
    grade = {'exposure_stops': 0.5, 'asShotK': 5500.0, 'targetK': 6200.0, 'tint': -15.0,
             'cdl': {'slope': [1.05, 0.98, 1.0], 'offset': [0.01, 0.0, -0.005], 'power': [0.95, 1.0, 1.02], 'sat': 0.9}}
    W = wb_matrix_acescg(grade['asShotK'], grade['targetK'], grade['tint'])
    cdl = grade['cdl']
    out = {'grade': grade, 'cases': []}
    for name, space in [('cine', 'S-Log3 S-Gamut3.Cine'), ('s3', 'S-Log3 S-Gamut3')]:
        x = codes / 1023.0
        aces = run(cpu(STUDIO, space, 'ACEScg'), x)
        aces = (aces @ W.T) * 2 ** grade['exposure_stops']
        cct = run(cpu(CG, 'ACEScg', 'ACEScct'), aces)
        sop = cdl_nclamp(cct, np.array(cdl['slope']), np.array(cdl['offset']), np.array(cdl['power']), cdl['sat'])
        graded = run(cpu(CG, 'ACEScct', 'ACEScg'), sop)
        display = view_acescg_to_display(graded)
        out['cases'].append({'input': space, 'codes': codes.tolist(), 'acescg_after_grade': graded.tolist(),
                             'display_aces2_sdr': display.tolist()})
    # Rec.709 display-referred (8-bit full range codes); no tone mapping, inverse BT.1886 on output
    codes8 = RNG.integers(0, 256, size=(400, 3))
    lin = run(cpu(CG, 'Gamma 2.4 Encoded Rec.709', 'ACEScg'), codes8 / 255.0)
    lin = (lin @ W.T) * 2 ** grade['exposure_stops']
    cct = run(cpu(CG, 'ACEScg', 'ACEScct'), lin)
    sop = cdl_nclamp(cct, np.array(cdl['slope']), np.array(cdl['offset']), np.array(cdl['power']), cdl['sat'])
    graded = run(cpu(CG, 'ACEScct', 'ACEScg'), sop)
    back = run(cpu(CG, 'ACEScg', 'Gamma 2.4 Encoded Rec.709'), graded)
    out['cases'].append({'input': 'Rec.709 Gamma 2.4', 'codes': codes8.tolist(), 'display': back.tolist()})
    out['wb_matrix'] = W.tolist()
    return out


# ---------- tetrahedral LUT: OCIO FileTransform with INTERP_TETRAHEDRAL ----------
def lut_case():
    n = 17
    lines = ['TITLE "core test 17"', f'LUT_3D_SIZE {n}']
    f = lambda r, g, b: np.stack([0.5 * r + 0.3 * g * g + 0.1 * b,
                                  0.8 * np.sqrt(np.abs(g - 0.2 * r)) + 0.05 * b,
                                  0.6 * b * b + 0.2 * r * g], -1)
    g = np.linspace(0, 1, n)
    for b in g:
        for gg in g:
            for r in g:
                lines.append(' '.join(f'{v:.9f}' for v in f(r, gg, b)))
    cube = '\n'.join(lines) + '\n'
    pts = RNG.uniform(0, 1, size=(500, 3))
    with tempfile.TemporaryDirectory() as d:
        path = pathlib.Path(d) / 'core17.cube'
        path.write_text(cube)
        t = ocio.FileTransform(src=str(path), interpolation=ocio.INTERP_TETRAHEDRAL)
        proc = CG.getProcessor(t).getDefaultCPUProcessor()
        ref = run(proc, pts)
    return {'cube': cube, 'points': pts.tolist(), 'ocio_tetrahedral': ref.tolist()}


def cdl_case():
    """OCIO CDLTransform with the NoClamp forward style, applied to ACEScct values (negatives included)."""
    vals = RNG.uniform(-0.3, 1.4, size=(400, 3))
    sets = [
        {'slope': [1.05, 0.98, 1.0], 'offset': [0.01, 0.0, -0.005], 'power': [0.95, 1.0, 1.02], 'sat': 0.9},
        {'slope': [0.8, 1.3, 1.1], 'offset': [-0.05, 0.02, 0.03], 'power': [1.3, 0.7, 1.0], 'sat': 1.4},
    ]
    out = []
    for p in sets:
        t = ocio.CDLTransform()
        t.setSlope(p['slope']); t.setOffset(p['offset']); t.setPower(p['power']); t.setSat(p['sat'])
        t.setStyle(ocio.CDL_NO_CLAMP)
        out.append({'params': p, 'input': vals.tolist(), 'ocio': run(CG.getProcessor(t).getDefaultCPUProcessor(), vals).tolist()})
    return out


def bake_slog3_display(n=65):
    """65-point bake of OCIO S-Log3 S-Gamut3.Cine -> sRGB display (ACES 2.0 SDR view), input E' in 0..1."""
    t = ocio.DisplayViewTransform(src='S-Log3 S-Gamut3.Cine', display=DISPLAY, view=VIEW)
    proc = STUDIO.getProcessor(t).getDefaultCPUProcessor()
    g = np.linspace(0, 1, n)
    grid = np.stack(np.meshgrid(g, g, g, indexing='xy'), -1).reshape(-1, 3)  # r fastest, then g, then b
    vals = run(proc, grid)
    lines = ['TITLE "OCIO S-Log3 S-Gamut3.Cine to sRGB ACES2 SDR"', f'LUT_3D_SIZE {n}']
    lines += [f'{a:.9f} {b:.9f} {c:.9f}' for a, b, c in vals]
    cube = '\n'.join(lines) + '\n'
    import gzip
    (REF / 'slog3-cine-display-65.cube.gz').write_bytes(gzip.compress(cube.encode(), 9))
    codes = RNG.integers(0, 1024, size=400)
    direct = run(proc, np.repeat((codes / 1023.0)[:, None], 3, axis=1))
    return {'cube_file': 'slog3-cine-display-65.cube.gz', 'size': n, 'codes_10bit_full': codes.tolist(),
            'ocio_direct_display': direct.tolist()}


if __name__ == '__main__':
    write('matrices.json', matrices())
    write('transfers.json', transfers())
    write('chain.json', chain())
    write('lut-tetrahedral.json', lut_case())
    write('cdl.json', cdl_case())
    write('bake-slog3-cine-display.json', bake_slog3_display())
