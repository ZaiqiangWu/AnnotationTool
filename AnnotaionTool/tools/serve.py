#!/usr/bin/env python3
"""Serve the annotation tool on the local network and prepare its SMPL reference."""

import argparse
from hashlib import sha256
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import socket
import ssl
import subprocess
import tarfile
from tempfile import TemporaryDirectory
from threading import Lock
from urllib.request import urlopen

from make_mesh import generate_reference, verify_atlas, write_atomic, write_autoload

TOOL_DIR = Path(__file__).resolve().parents[1]
ATLAS_URL = "https://dl.fbaipublicfiles.com/densepose/densepose_uv_data.tar.gz"
ATLAS_NAME = "UV_Processed.mat"
MESH_URL = "/local/smpl-mesh.js"
JAVASCRIPT = "text/javascript; charset=utf-8"
STATIC_FILES = {
    "/index.html": "text/html; charset=utf-8",
    "/style.css": "text/css; charset=utf-8",
    "/core.js": JAVASCRIPT,
    "/mesh_view.js": JAVASCRIPT,
    "/app.js": JAVASCRIPT,
    "/examples/demo.js": JAVASCRIPT,
    "/examples/demo_mesh.js": JAVASCRIPT,
}


def download_atlas(path):
    archive_limit = 40 * 1024 * 1024
    with urlopen(ATLAS_URL, timeout=25) as response:
        archive_bytes = response.read(archive_limit + 1)
    if len(archive_bytes) > archive_limit:
        raise ValueError("The official atlas archive exceeds the expected size.")
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:*") as archive:
        member = archive.getmember(ATLAS_NAME)
        if not member.isfile() or member.size > 1024 * 1024:
            raise ValueError("The archive contains an invalid UV_Processed.mat file.")
        with archive.extractfile(member) as atlas:
            data = atlas.read()
    verify_atlas(data)
    write_atomic(path, data)


def ensure_autoload(local, obj):
    script = local / "smpl-mesh.js"
    if script.is_file():
        return script
    output = local / "smpl-mesh.json"
    if output.is_file():
        pack = json.loads(output.read_text(encoding="utf-8"))
        if not isinstance(pack, dict) or pack.get("format") != "densepose-mesh-v1":
            raise ValueError("The existing smpl-mesh.json has an invalid format.")
        write_autoload(script, pack)
        return script

    if not obj.is_file():
        raise FileNotFoundError(f"SMPL mesh not found at {obj}")
    atlas = local / ATLAS_NAME
    if not atlas.is_file():
        print("Downloading the official DensePose atlas...", flush=True)
        download_atlas(atlas)
    print("Generating the local SMPL reference package...", flush=True)
    generate_reference(obj, atlas, output, script)
    return script


def create_server(port, tool_dir=TOOL_DIR, *, host="127.0.0.1"):
    prepare_lock = Lock()
    local = tool_dir / "local"
    obj = tool_dir.parent / "assets" / "SMPL" / "smpl.obj"

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            route = self.path.split("?", 1)[0]
            if route == MESH_URL:
                try:
                    with prepare_lock:
                        data = ensure_autoload(local, obj).read_bytes()
                except (OSError, ValueError, KeyError, tarfile.TarError, ImportError, EOFError, HTTPException) as error:
                    print(f"Failed to prepare the 3D reference package: {error}", flush=True)
                    if isinstance(error, ImportError):
                        detail = "Run conda install numpy scipy in the Conda environment used to start the tool, then refresh the page."
                    else:
                        detail = str(error)
                    data = ("const DENSEPOSE_LOCAL_MESH_ERROR = " + json.dumps(detail) + ";\n").encode("utf-8")
                self.write_asset(JAVASCRIPT, data)
                return

            if route == "/":
                route = "/index.html"
            content_type = STATIC_FILES.get(route)
            if not content_type:
                self.send_error(404)
                return
            try:
                data = (tool_dir / route.removeprefix("/")).read_bytes()
            except OSError:
                self.send_error(404)
                return
            self.write_asset(content_type, data)

        def do_POST(self):
            self.send_error(405, "Save annotation progress in the browser.")

        def write_asset(self, content_type, data, status=200):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
            self.end_headers()
            self.wfile.write(data)

    return ThreadingHTTPServer((host, port), Handler)


def lan_address():
    try:
        # A UDP connect selects an interface without sending packets.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
            route.connect(("192.0.2.1", 9))
            address = route.getsockname()[0]
    except OSError:
        return None
    return None if address.startswith("127.") else address


def self_signed_certificate(directory, address, hostname):
    names = ["DNS:localhost", "IP:127.0.0.1"]
    if address != "127.0.0.1":
        names.append(f"IP:{address}")
    if hostname not in {"0.0.0.0", "localhost", address}:
        names.append(f"DNS:{hostname}")
    san = ",".join(names)
    cache_key = sha256(san.encode()).hexdigest()[:16]
    bundle = directory / f"self-signed-{cache_key}.pem"
    try:
        if not bundle.is_file() or subprocess.run(
            ["openssl", "x509", "-in", str(bundle), "-noout", "-checkend", "0"],
            capture_output=True,
        ).returncode != 0:
            print("Generating a self-signed HTTPS certificate...", flush=True)
            with TemporaryDirectory() as temporary:
                cert = Path(temporary) / "cert.pem"
                key = Path(temporary) / "key.pem"
                subprocess.run([
                    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256",
                    "-keyout", str(key), "-out", str(cert), "-days", "365",
                    "-subj", "/CN=Chart DensePose Annotation Tool",
                    "-addext", "subjectAltName=" + san,
                    "-addext", "basicConstraints=critical,CA:FALSE",
                    "-addext", "extendedKeyUsage=serverAuth",
                ], check=True, capture_output=True, text=True)
                # Keep the private key and its matching certificate together in one atomic write.
                write_atomic(bundle, cert.read_bytes() + key.read_bytes())
    except FileNotFoundError as error:
        if error.filename != "openssl":
            raise
        raise OSError("OpenSSL is required for automatic HTTPS certificates.") from error
    except subprocess.CalledProcessError as error:
        raise OSError(f"Could not generate the HTTPS certificate: {error.stderr.strip()}") from error
    return bundle


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765, help="Local port (default: 8765).")
    parser.add_argument("--host", default="0.0.0.0", help="Bind address (default: all IPv4 interfaces).")
    parser.add_argument("--https", action="store_true", help="Serve HTTPS with an automatically generated certificate.")
    parser.add_argument("--certfile", help="PEM TLS certificate for HTTPS.")
    parser.add_argument("--keyfile", help="PEM TLS private key for HTTPS.")
    parser.add_argument("--no-browser", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if bool(args.certfile) != bool(args.keyfile):
        parser.error("--certfile and --keyfile must be supplied together.")
    try:
        with create_server(args.port, host=args.host) as server:
            address = "127.0.0.1" if args.host == "0.0.0.0" else args.host
            lan = lan_address() if args.host == "0.0.0.0" else None
            cert = args.certfile
            if args.https and not cert:
                cert_address = lan or ("127.0.0.1" if args.host == "0.0.0.0" else server.server_address[0])
                cert = self_signed_certificate(TOOL_DIR / "local" / "https", cert_address, args.host)
            if cert:
                tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                tls.load_cert_chain(cert, args.keyfile)
                server.socket = tls.wrap_socket(server.socket, server_side=True)
            protocol = "https" if cert else "http"
            print(f"Annotation tool running at {protocol}://{address}:{server.server_port}/", flush=True)
            if args.host == "0.0.0.0":
                print(f"From another computer, open {protocol}://{lan or '<server-LAN-IP>'}:{server.server_port}/", flush=True)
            if args.https and not args.certfile:
                print("Using a self-signed certificate. Browsers may ask you to trust it.", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except OSError as error:
        parser.exit(1, f"Failed to start the local annotation tool: {error}\n")


if __name__ == "__main__":
    main()
