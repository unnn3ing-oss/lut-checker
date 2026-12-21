from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import tempfile,shutil,json
from launch import launch
with sync_playwright() as p,tempfile.TemporaryDirectory() as tmp:
    browser=launch(p)
    page=browser.new_page()
    page.set_content((Path(__file__).resolve().parent.parent/'index.html').read_text())
    status=page.locator('#status')
    page.click('#demo')
    expect(status).to_contain_text('537793',timeout=6000)
    for i in range(2):
        with page.expect_download() as event:
            page.locator('#links a').nth(i).click()
        download=event.value
        dest=Path(tmp)/download.suggested_filename
        download.save_as(dest)
        if i==0:
            result=dest
            assert len(dest.read_text().splitlines())==33**3+1
        else:
            report=json.loads(dest.read_text())
            assert report['stats']['count']==537793
            assert report['version']=='0.2.0',report['version']
            assert '0.2.0' in page.inner_text('header')
    page.set_input_files('#file',result)
    expect(status).to_contain_text('33 點 · 35937')
    expect(page.locator('#links a')).to_have_count(0)
    src=Path(tmp)/'test.cube'
    src.write_text('LUT_3D_SIZE 65\n'+'0 0 0\n'*65**3)
    page.set_input_files('#file',src)
    expect(status).to_contain_text('537793',timeout=15000)
    page.click('#demo')
    page.click('#stop')
    expect(status).to_have_text('已取消')
    src.write_text('LUT_3D_SIZE 65\n0 0 0')
    page.set_input_files('#file',src)
    expect(status).to_contain_text('資料不完整')
    print('Browser checks passed')
    browser.close()
