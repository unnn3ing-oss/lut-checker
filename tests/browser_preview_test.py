from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from PIL import Image
import tempfile, time, re, base64, io
from launch import launch

HTML = (Path(__file__).resolve().parent.parent / 'index.html').read_text()
LONG = 90000

def px(page, cid, x=None, y=None):
    return page.evaluate("""([id,x,y])=>{const c=document.getElementById(id),t=c.getContext('2d');
      return Array.from(t.getImageData(x??c.width>>1,y??c.height>>1,1,1).data)}""", [cid, x, y])

def size(page, cid):
    return page.evaluate("id=>{const c=document.getElementById(id);return [c.width,c.height]}", cid)

with sync_playwright() as p, tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    solid = tmp / 'solid.png'; Image.new('RGB', (64, 48), (200, 100, 50)).save(solid)
    exif = tmp / 'exif.jpg'
    im = Image.new('RGB', (300, 200), (90, 90, 90)); ex = im.getexif(); ex[0x0112] = 6; im.save(exif, exif=ex)
    big = tmp / 'big.jpg'; Image.new('RGB', (4000, 3000), (120, 80, 40)).save(big, quality=60)
    alpha = tmp / 'alpha.png'; Image.new('RGBA', (32, 32), (200, 100, 50, 0)).save(alpha)
    fake = tmp / 'fake.jpg'; fake.write_text('not an image')
    semi = tmp / 'semi.png'; Image.new('RGBA', (64, 48), (200, 100, 50, 128)).save(semi)
    badlut = tmp / 'bad.cube'; badlut.write_text('LUT_3D_SIZE 65\n-1 0 0\n' + '0 0 0\n' * (65**3 - 1))

    ramp = tmp / 'ramp.png'
    r = Image.new('RGB', (256, 16)); r.putdata([(0, 0, x) for y in range(16) for x in range(256)]); r.save(ramp)
    def identity(n, name):
        f = tmp / name
        lines = [f'LUT_3D_SIZE {n}'] + [f'{r/(n-1)} {g/(n-1)} {b/(n-1)}' for b in range(n) for g in range(n) for r in range(n)]
        f.write_text('\n'.join(lines) + '\n'); return f
    id65, id33 = identity(65, 'id65.cube'), identity(33, 'id33.cube')

    browser = launch(p)
    page = browser.new_page()
    bad_requests, console_errors = [], []
    page.on('request', lambda r: bad_requests.append(r.url) if not r.url.startswith(('blob:', 'data:', 'about:')) else None)
    page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
    page.set_content(HTML)
    status = page.locator('#status')

    def demo_ready():
        page.click('#demo')
        expect(status).to_contain_text('537793', timeout=20000)

    # gate: no preview before domain confirmation
    demo_ready()
    expect(page.locator('#pv')).to_be_visible()
    expect(page.locator('#pickphoto')).to_be_disabled()
    page.check('#domain')
    expect(page.locator('#pickphoto')).to_be_enabled()

    # colour: solid PNG against independent expectation (curve is r^2, g, sqrt(b))
    page.set_input_files('#photo', solid)
    expect(page.locator('#view')).to_be_visible(timeout=20000)
    assert px(page, 'cv-orig') == [200, 100, 50, 255], px(page, 'cv-orig')
    got = px(page, 'cv-lut')
    for g, w in zip(got, [157, 100, 113, 255]):
        assert abs(g - w) <= 1, got
    print('colour ok', got)
    body = page.inner_text('body')
    assert '預覽非成片：已轉為 sRGB 顯示，未驗證內嵌色域描述檔、γ 假設與其他軟體的插值差異。' in body
    assert '肉眼無差' not in body

    # wipe slider drives clip-path
    page.fill('#wipe', '30')
    assert '30%' in page.evaluate("document.getElementById('cv-lut').style.clipPath")

    # uncheck domain -> preview cleared
    page.uncheck('#domain')
    expect(page.locator('#view')).to_be_hidden()
    expect(page.locator('#pickphoto')).to_be_disabled()
    page.check('#domain')

    # EXIF orientation 6 -> portrait
    page.set_input_files('#photo', exif)
    expect(page.locator('#view')).to_be_visible(timeout=20000)
    assert size(page, 'cv-orig') == [200, 300], size(page, 'cv-orig')
    print('exif ok')

    # large image downscaled to long edge 2048
    page.set_input_files('#photo', big)
    expect(page.locator('#view')).to_be_visible(timeout=60000)
    assert size(page, 'cv-orig') == [2048, 1536], size(page, 'cv-orig')
    print('large ok')

    # transparency preserved
    page.set_input_files('#photo', alpha)
    expect(page.locator('#view')).to_be_visible(timeout=20000)
    assert px(page, 'cv-lut')[3] == 0
    print('alpha ok')

    # non-image file
    page.set_input_files('#photo', fake)
    expect(page.locator('#pvmsg')).to_contain_text('無法讀取照片', timeout=20000)
    expect(page.locator('#view')).to_be_hidden()

    # review fix: aborting a running preview must not leave a Cancel button that wipes LUT results
    DELAY = "()=>{window.__W=window.Worker;window.Worker=class extends window.__W{set onmessage(f){super.onmessage=e=>setTimeout(()=>f(e),1500)}}}"
    demo_ready()
    page.evaluate(DELAY)
    page.check('#domain'); page.set_input_files('#photo', solid)
    expect(page.locator('#stop')).to_be_visible()
    page.uncheck('#domain')
    expect(page.locator('#stop')).to_be_hidden()
    assert page.locator('#links a').count() == 2
    page.check('#domain'); page.set_input_files('#photo', solid)
    expect(page.locator('#stop')).to_be_visible()
    page.set_input_files('#photo', fake)
    expect(page.locator('#pvmsg')).to_contain_text('無法讀取照片', timeout=20000)
    expect(page.locator('#stop')).to_be_hidden()
    assert page.locator('#links a').count() == 2
    page.evaluate("()=>{window.Worker=window.__W}")
    print('abort ok')

    # review fix: semi-transparent PNG must show only the graded layer right of the divider
    page.set_input_files('#photo', semi)
    expect(page.locator('#view')).to_be_visible(timeout=20000)
    shot = Image.open(io.BytesIO(page.locator('#stage').screenshot())).convert('RGB')
    got = shot.getpixel((shot.width * 3 // 4, shot.height // 2))
    want = tuple(round(c * 128 / 255 + b * (1 - 128 / 255)) for c, b in zip((157, 100, 113), (26, 34, 38)))
    assert all(abs(g - w) <= 4 for g, w in zip(got, want)), (got, want)
    print('semi-transparent ok', got)

    # review fix: dropping a photo keeps LUT results and loads the photo
    demo_ready(); page.check('#domain')
    buf = io.BytesIO(); Image.new('RGB', (64, 48), (200, 100, 50)).save(buf, 'PNG')
    dt = page.evaluate_handle("b64=>{const d=new DataTransfer();const a=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));d.items.add(new File([a],'drop.png',{type:'image/png'}));return d}", base64.b64encode(buf.getvalue()).decode())
    page.dispatch_event('body', 'drop', {'dataTransfer': dt})
    expect(page.locator('#view')).to_be_visible(timeout=20000)
    assert page.locator('#links a').count() == 2
    expect(status).to_contain_text('537793')
    print('drop ok')

    # stale result must not resurrect after a new LUT is run
    page.set_input_files('#photo', big)
    page.click('#demo')
    expect(status).to_contain_text('537793', timeout=20000)
    time.sleep(4)
    expect(page.locator('#view')).to_be_hidden()
    assert not page.is_checked('#domain')
    expect(page.locator('#pickphoto')).to_be_disabled()
    print('stale ok')

    # out-of-range LUT: no preview offered
    page.set_input_files('#file', badlut)
    expect(status).to_contain_text('超域', timeout=20000)
    expect(page.locator('#pv')).to_be_hidden()
    print('out-of-range ok')

    # 65 <-> 33 comparison on a blue ramp (demo curve is sqrt on blue)
    def load_ramp():
        page.check('#domain')
        page.set_input_files('#photo', ramp)
        expect(page.locator('#view')).to_be_visible(timeout=20000)
    demo_ready(); load_ramp()
    expect(page.locator('input[name=which]')).to_have_count(2)
    expect(page.locator('#cmp')).to_be_visible()
    stat = page.inner_text('#pvstat')
    m = re.search(r'65 點 vs 33 點（本張預覽）：最大差 (\d+) 碼值\s+P99 (\d+)\s+差 ≥1 碼值的像素 ([\d.]+)%', stat)
    assert m and int(m.group(1)) >= 1 and float(m.group(3)) > 0, stat
    got65 = px(page, 'cv-lut', 1, 0)
    assert abs(got65[2] - 8) <= 1 and got65[:2] == [0, 0], got65
    page.check('input[name=which][value="33"]')
    expect(page.locator('#cv-33')).to_be_visible(); expect(page.locator('#cv-lut')).to_be_hidden()
    got33 = px(page, 'cv-33', 1, 0)
    assert abs(got33[2] - 6) <= 1 and got33[:2] == [0, 0], got33
    page.check('input[name=which][value="lut"]')
    expect(page.locator('#cv-lut')).to_be_visible(); expect(page.locator('#cv-33')).to_be_hidden()
    print('compare ok', stat)

    page.set_input_files('#file', id65)
    expect(status).to_contain_text('537793', timeout=30000)
    load_ramp()
    stat = page.inner_text('#pvstat')
    assert '最大差 0 碼值' in stat and '差 ≥1 碼值的像素 0.0%' in stat, stat
    print('identity 65 ok')

    page.set_input_files('#file', id33)
    expect(status).to_contain_text('33 點', timeout=20000)
    load_ramp()
    expect(page.locator('#cmp')).to_be_hidden(); expect(page.locator('#cv-33')).to_be_hidden()
    assert page.inner_text('#pvstat').strip() == ''
    print('33-point ok')

    assert not bad_requests, bad_requests
    assert not console_errors, console_errors
    print('Preview checks passed')
    browser.close()
