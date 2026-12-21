"""P0 acceptance (color-grading-spec.json): P0-1 workspace, P0-2 controls."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import os, sys
from launch import launch

PAGE = (Path(__file__).resolve().parent.parent / 'studio' / 'p0-preview.html').as_uri()
OUT = Path(os.environ.get('P0_SHOTS', '/tmp/p0-shots')); OUT.mkdir(parents=True, exist_ok=True)
# controls table copied from the spec: [min, default, max, step]
SPEC = {'exposureEV': (-5, 0, 5, .01), 'temperatureRelative': (-100, 0, 100, 1), 'tintRelative': (-100, 0, 100, 1),
        'contrastFactor': (0, 1, 2, .01), 'saturationFactor': (0, 1, 2, .01), 'nodeMix': (0, 1, 1, .01)}

def rect(page, sel):
    return page.evaluate("s=>{const e=document.querySelector(s);if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,vis:r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'}}", sel)

def check_layout(page, w, h, media_visible):
    for sel in ['#topbar', '#media', '#viewer', '#side', '#scopes', '#tool-primary', '#toolbar', '#lens']:
        assert rect(page, sel) is not None, sel
    assert rect(page, '#media')['vis'] == media_visible, ('media', media_visible)
    assert rect(page, '#scopes')['vis'] and rect(page, '#tool-primary')['vis']
    a, b = rect(page, '#scopes'), rect(page, '#tool-primary')
    assert a['y'] + a['h'] <= b['y'] + 1 or b['y'] + b['h'] <= a['y'] + 1, 'scopes and tool overlap'
    for r in (a, b):
        assert r['x'] >= 0 and r['y'] >= 0 and r['x'] + r['w'] <= w + 1 and r['y'] + r['h'] <= h + 1, ('outside viewport', r)
    v = rect(page, '#viewer'); area = v['w'] * v['h']
    for sel in ['#media', '#side', '#toolbar', '#lens', '#topbar']:
        r = rect(page, sel)
        assert r['vis'] is False or r['w'] * r['h'] < area, ('viewer must be largest', sel)
    doc = page.evaluate("[document.documentElement.scrollWidth,document.documentElement.scrollHeight]")
    assert doc[0] <= w and doc[1] <= h, ('page scrolls', doc)
    clipped = page.evaluate("""()=>[...document.querySelectorAll('button,label,h2,h3,span,option,summary,.badge')].filter(e=>{
      const r=e.getBoundingClientRect();if(!r.width||!r.height)return false;return e.scrollWidth>e.clientWidth+1}).map(e=>e.textContent.trim().slice(0,20))""")
    assert not clipped, ('clipped text', clipped)

with sync_playwright() as p:
    browser = launch(p)
    for (w, h, media) in [(1440, 900, True), (1280, 800, False)]:
        page = browser.new_page(viewport={'width': w, 'height': h})
        errors = []; page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
        page.goto(PAGE)
        check_layout(page, w, h, media)
        page.screenshot(path=str(OUT / f'p0-{w}x{h}.png'))
        assert not errors, errors
        print('layout ok', w, h)
        page.close()

    page = browser.new_page(viewport={'width': 1440, 'height': 900}); page.goto(PAGE)
    # control ranges come from the spec
    for name, (mn, df, mx, st) in SPEC.items():
        s = page.locator(f'[role=slider][data-param={name}]')
        assert s.count() == 1, name
        assert [float(s.get_attribute(k)) for k in ('aria-valuemin', 'data-default', 'aria-valuemax', 'data-step')] == [mn, df, mx, st], name
        assert float(s.get_attribute('aria-valuenow')) == df
    # default thumb position = (default-min)/(max-min)
    for name, (mn, df, mx, st) in SPEC.items():
        left = page.evaluate("n=>parseFloat(document.querySelector(`[data-param=${n}] .thumb`).style.left)", name)
        assert abs(left - (df - mn) / (mx - mn) * 100) < .01, (name, left)
    # every scope tab draws something
    for sc in ['hist', 'wave', 'parade', 'vec']:
        page.click(f'[data-scope={sc}]')
        lit = page.evaluate("()=>{const c=document.getElementById('scope-canvas'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let i=0;i<d.length;i+=4)if(d[i]>40||d[i+1]>40||d[i+2]>40)n++;return n}")
        assert lit > 200, (sc, lit)
    page.click('[data-scope=hist]')
    ev = page.locator('[role=slider][data-param=exposureEV]'); evn = page.locator('input[data-num=exposureEV]')
    # typing a value; shortcuts must not intercept
    zoom0 = page.inner_text('#zoomlabel')
    evn.click(); evn.fill(''); page.keyboard.type('1'); page.keyboard.press('Enter')
    assert float(evn.input_value()) == 1 and page.inner_text('#zoomlabel') == zoom0
    evn.fill('9'); page.keyboard.press('Enter'); assert float(evn.input_value()) == 5, 'clamped to max'
    # double click resets
    ev.dblclick(); assert float(ev.get_attribute('aria-valuenow')) == 0 and float(evn.input_value()) == 0
    # keyboard step and Shift fine-drag
    ev.focus(); page.keyboard.press('ArrowRight'); assert abs(float(ev.get_attribute('aria-valuenow')) - .01) < 1e-9
    ev.dblclick()
    box = ev.bounding_box(); cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    def drag(shift):
        ev.dblclick(); page.mouse.move(cx, cy); page.mouse.down()
        if shift: page.keyboard.down('Shift')
        page.mouse.move(cx + 60, cy, steps=6); page.mouse.up()
        if shift: page.keyboard.up('Shift')
        return float(ev.get_attribute('aria-valuenow'))
    coarse, fine = drag(False), drag(True)
    assert coarse > 0.5 and 5 <= coarse / max(fine, 1e-9) <= 20, (coarse, fine)
    ev.dblclick()
    # preview responds (sample data)
    before = page.evaluate("()=>{const c=document.getElementById('view-canvas');return Array.from(c.getContext('2d').getImageData(c.width>>1,c.height>>1,1,1).data)}")
    evn.fill('1'); page.keyboard.press('Enter')
    after = page.evaluate("()=>{const c=document.getElementById('view-canvas');return Array.from(c.getContext('2d').getImageData(c.width>>1,c.height>>1,1,1).data)}")
    assert sum(after[:3]) > sum(before[:3]), (before, after)
    evn.fill('0'); page.keyboard.press('Enter')
    # keyboard reachability of every enabled control
    page.evaluate("()=>{window.__seen=new Set();document.addEventListener('focusin',e=>window.__seen.add(e.target))}")
    need = page.evaluate_handle("""()=>[...document.querySelectorAll('button,input,select,[role=slider],[role=tab],[tabindex="0"]')].filter(e=>{
      if(e.disabled||e.getAttribute('aria-disabled')==='true'||e.tabIndex<0&&e.getAttribute('role')!=='tab')return false
      const r=e.getBoundingClientRect();return r.width>0&&r.height>0})""")
    page.mouse.click(2, 2)
    for _ in range(200): page.keyboard.press('Tab')
    missing = page.evaluate("n=>n.filter(e=>!window.__seen.has(e)).map(e=>e.id||e.getAttribute('aria-label')||e.textContent.trim().slice(0,16))", need)
    assert not missing, ('not keyboard reachable', missing)
    # unfinished tools / sample data are labelled
    wip = page.evaluate("()=>[...document.querySelectorAll('[data-wip]')].map(e=>(e.textContent+e.getAttribute('aria-label')+e.title))")
    assert wip and all(('未完成' in t or '示意' in t) for t in wip), wip
    assert page.locator('[data-wip]').count() >= 6
    # selected / disabled states carry text or icon
    assert '使用中' in page.inner_text('#tool-select') or '✓' in page.inner_text('#tool-select')
    page.click('[data-tab=nodes]'); page.click('#node-enable'); assert '停用' in page.inner_text('#node-state')
    page.click('#node-enable'); assert '啟用' in page.inner_text('#node-state'); page.click('[data-tab=primary]')
    # panels: resize, hide, restore
    w0 = rect(page, '#media')['w']
    h = page.locator('.resizer[data-for=media]').bounding_box()
    page.mouse.move(h['x'] + h['width'] / 2, h['y'] + 100); page.mouse.down(); page.mouse.move(h['x'] + 60, h['y'] + 100, steps=5); page.mouse.up()
    assert rect(page, '#media')['w'] > w0 + 30
    page.click('[data-toggle=media]'); assert rect(page, '#media')['vis'] is False
    page.click('[data-toggle=media]'); assert rect(page, '#media')['vis'] is True
    print('controls ok')
    browser.close()
print('P0 UI checks passed')
