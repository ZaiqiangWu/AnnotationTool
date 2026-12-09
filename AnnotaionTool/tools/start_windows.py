"""Run the annotation server from the portable Windows package."""

from contextlib import redirect_stderr, redirect_stdout
import ctypes
from pathlib import Path
from threading import Thread
import traceback
import webbrowser

from serve import create_server


TITLE = "Chart DensePose Annotation Tool"


def dialog(text, options):
    return ctypes.windll.user32.MessageBoxW(None, text, TITLE, options)


def run():
    web_dir = Path(__file__).resolve().parent / "web"
    with create_server(0, web_dir) as server:
        url = f"http://127.0.0.1:{server.server_port}/"
        print(f"Annotation tool running at {url}", flush=True)
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            # MB_RETRYCANCEL | MB_ICONINFORMATION. Retry reopens the browser.
            while True:
                try:
                    webbrowser.open(url)
                except (OSError, webbrowser.Error):
                    traceback.print_exc()
                choice = dialog(
                    f"Keep this window open while you annotate.\n\n{url}\n\n"
                    "Choose Retry to reopen the browser, or Cancel to quit.",
                    0x45,
                )
                if choice != 4:  # IDRETRY
                    break
        finally:
            server.shutdown()
            worker.join()


def main():
    save_dir = Path.home() / "DensePose Annotations"
    try:
        save_dir.mkdir(exist_ok=True)
        with (save_dir / "launcher.log").open("a", encoding="utf-8", buffering=1) as log:
            with redirect_stdout(log), redirect_stderr(log):
                try:
                    run()
                except Exception:
                    traceback.print_exc()
                    raise
    except Exception as error:
        dialog(f"Could not start the tool.\n{error}", 0x10)  # MB_ICONERROR


if __name__ == "__main__":
    main()
