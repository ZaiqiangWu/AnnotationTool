"""Assemble a self-extracting Windows x64 application on macOS."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

from make_mesh import write_atomic
from serve import MESH_URL, STATIC_FILES, TOOL_DIR, ensure_autoload


SEVEN_ZIP = "https://github.com/ip7z/7zip/releases/download/26.06/"
PYTHON = "https://www.python.org/ftp/python/3.13.17/"
DOWNLOADS = {
    "7z2606-mac.tar.xz": (SEVEN_ZIP, "b6f17920b4240940461dac8ef4009891881ac44d2a5ead625ede2ec8472185dd"),
    "lzma2606.7z": (SEVEN_ZIP, "1d9da340870b12712e9068be178a4436fbad785486b62aed6e2aa88ea1e3bb65"),
    "python-3.13.17-embed-amd64.zip": (PYTHON, "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38"),
}


def fetch(cache, name):
    base_url, checksum = DOWNLOADS[name]
    path = cache / name
    if path.is_file() and sha256(path.read_bytes()).hexdigest() == checksum:
        return path
    print(f"Downloading {name}...", flush=True)
    with urlopen(base_url + name, timeout=60) as response:
        data = response.read(25 * 1024 * 1024)
    if sha256(data).hexdigest() != checksum:
        raise ValueError(f"Checksum mismatch for {name}.")
    write_atomic(path, data)
    return path


def package(build, staging, reference):
    cache = build / "windows-tools"
    with tarfile.open(fetch(cache, "7z2606-mac.tar.xz")) as archive:
        seven_zip = staging / "7zz"
        with archive.extractfile("7zz") as source, seven_zip.open("wb") as output:
            shutil.copyfileobj(source, output)
        seven_zip.chmod(0o755)
    sdk = fetch(cache, "lzma2606.7z")
    sfx = subprocess.check_output([seven_zip, "x", "-so", sdk, "bin/7zSD.sfx"])

    payload = staging / "payload"
    with ZipFile(fetch(cache, "python-3.13.17-embed-amd64.zip")) as archive:
        archive.extractall(payload)
    for name in ("start_windows.py", "serve.py", "make_mesh.py"):
        shutil.copyfile(TOOL_DIR / "tools" / name, payload / name)
    assets = [(TOOL_DIR / route.lstrip("/"), route) for route in STATIC_FILES]
    assets.append((reference, MESH_URL))
    for source, route in assets:
        destination = payload / "web" / route.lstrip("/")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)

    archive = staging / "app.7z"
    subprocess.run([seven_zip, "a", "-t7z", "-m0=LZMA2", archive, "."], cwd=payload, check=True)
    run = json.dumps(r'"%%T\pythonw.exe" -B "%%T\start_windows.py"')
    config = (';!@Install@!UTF-8!\r\nTitle="Chart DensePose Annotation Tool"\r\n'
              f'Directory=""\r\nRunProgram={run}\r\n;!@InstallEnd@!\r\n').encode("utf-8")
    executable = build / "dist" / "DensePose-Annotation-Tool-Windows-x64.exe"
    candidate = staging / executable.name
    write_atomic(candidate, sfx + config + archive.read_bytes())
    subprocess.run([seven_zip, "t", candidate], check=True)
    executable.parent.mkdir(parents=True, exist_ok=True)
    candidate.replace(executable)
    return executable


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    if sys.platform != "darwin":
        parser.error("Run this builder on macOS. On Windows, use build_desktop.py.")
    local = TOOL_DIR / "local"
    build = local / "desktop"
    build.mkdir(parents=True, exist_ok=True)
    try:
        reference = ensure_autoload(local, TOOL_DIR.parent / "assets" / "SMPL" / "smpl.obj")
    except ImportError as error:
        parser.error(f"Install NumPy and SciPy to generate the SMPL reference. {error}")
    with TemporaryDirectory(prefix="windows-build-", dir=build) as temporary:
        executable = package(build, Path(temporary), reference)
    print(f"Windows package built at {executable}")


if __name__ == "__main__":
    main()
