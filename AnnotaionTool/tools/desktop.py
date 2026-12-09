"""Launch the packaged annotation tool in the default browser."""

from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from threading import Thread
import tkinter as tk
from tkinter import messagebox, ttk
import traceback
import webbrowser

from serve import create_server


def run(window):
    web_dir = Path(__file__).resolve().parent / "web"
    with create_server(0, web_dir) as server:
        url = f"http://127.0.0.1:{server.server_port}/"
        print(f"Annotation tool running at {url}", flush=True)

        def open_browser():
            try:
                opened = webbrowser.open(url)
            except (OSError, webbrowser.Error):
                opened = False
            if not opened:
                messagebox.showinfo("Open Annotation Tool", f"Open this address in your browser:\n{url}")

        panel = ttk.Frame(window, padding=16)
        panel.grid(sticky="nsew")
        ttk.Label(panel, text="Keep this window open while you annotate.").grid(
            row=0, column=0, columnspan=2, sticky="w")
        address = tk.StringVar(value=url)
        ttk.Entry(panel, textvariable=address, state="readonly", width=34).grid(
            row=1, column=0, columnspan=2, sticky="ew", pady=(8, 12))
        ttk.Button(panel, text="Open in Browser", command=open_browser).grid(row=2, column=0, sticky="w")
        ttk.Button(panel, text="Quit", command=window.quit).grid(row=2, column=1, sticky="e")
        window.protocol("WM_DELETE_WINDOW", window.quit)

        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            window.deiconify()
            window.after_idle(open_browser)
            window.mainloop()
        finally:
            server.shutdown()
            worker.join()


def main():
    window = tk.Tk()
    window.withdraw()
    window.title("Chart DensePose Annotation Tool")
    window.resizable(False, False)
    save_dir = Path.home() / "DensePose Annotations"
    try:
        save_dir.mkdir(exist_ok=True)
        with (save_dir / "launcher.log").open("a", encoding="utf-8", buffering=1) as log:
            with redirect_stdout(log), redirect_stderr(log):
                try:
                    run(window)
                except Exception:
                    traceback.print_exc()
                    raise
    except Exception as error:
        messagebox.showerror("Chart DensePose Annotation Tool", f"Could not start the tool.\n{error}")
    finally:
        window.destroy()


if __name__ == "__main__":
    main()
