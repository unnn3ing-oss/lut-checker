import os, shutil
from pathlib import Path

def launch(p):
    """Launch Chromium: PATH `chromium`, $CHROMIUM_PATH, the preinstalled
    /opt/pw-browsers/chromium, else Playwright's own download."""
    exe = shutil.which('chromium') or os.environ.get('CHROMIUM_PATH')
    if not exe and Path('/opt/pw-browsers/chromium').is_file():
        exe = '/opt/pw-browsers/chromium'
    return p.chromium.launch(executable_path=exe) if exe else p.chromium.launch()
