from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from PIL import Image
import tempfile, time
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
    badlut = tmp / 'bad.cube'; badlut.write_text('LUT_3D_SIZE 65\n-1 0 0\n' + '0 0 0\n' * (65**3 - 1))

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

    assert not bad_requests, bad_requests
    assert not console_errors, console_errors
    print('Preview checks passed')
    browser.close()
