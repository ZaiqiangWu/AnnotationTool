"""Build a desktop package for the current Windows or macOS host."""

import argparse
import importlib.util
from pathlib import Path
import subprocess
import sys

from serve import MESH_URL, STATIC_FILES, TOOL_DIR, ensure_autoload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    if sys.platform not in {"darwin", "win32"}:
        parser.error("Run this builder on Windows or macOS.")
    if importlib.util.find_spec("PyInstaller") is None:
        parser.error("Install PyInstaller in this Python environment with python -m pip install pyinstaller.")
    if importlib.util.find_spec("_tkinter") is None:
        parser.error("The build environment must include Python with Tk support.")

    local = TOOL_DIR / "local"
    build = local / "desktop"
    obj = TOOL_DIR.parent / "assets" / "SMPL" / "smpl.obj"
    try:
        reference = ensure_autoload(local, obj)
    except ImportError as error:
        parser.error(f"Install NumPy and SciPy to generate the SMPL reference. {error}")

    command = [
        sys.executable, "-m", "PyInstaller", "--noconfirm", "--windowed",
        "--name", "DensePose Annotation Tool",
        "--distpath", str(build / "dist"), "--workpath", str(build / "work"),
        "--specpath", str(build),
        "--exclude-module", "numpy", "--exclude-module", "scipy",
    ]
    if sys.platform == "darwin":
        command.extend(["--osx-bundle-identifier", "org.highresdensepose.annotator"])
    else:
        command.append("--onefile")

    # Preserve the relative paths used by the local HTTP server.
    assets = [(TOOL_DIR / route.lstrip("/"), route) for route in STATIC_FILES]
    assets.append((reference, MESH_URL))
    for source, route in assets:
        destination = (Path("web") / route.lstrip("/")).parent.as_posix()
        command.extend(["--add-data", f"{source}:{destination}"])
    command.append(str(Path(__file__).with_name("desktop.py")))

    subprocess.run(command, check=True)
    print(f"Desktop package built in {build / 'dist'}")


if __name__ == "__main__":
    main()
