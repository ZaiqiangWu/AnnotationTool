#!/usr/bin/env python3
"""Exercise the on-demand SMPL reference endpoint with isolated local files."""

from concurrent.futures import ThreadPoolExecutor
import io
import json
from pathlib import Path
import shutil
import sys
import tarfile
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

TOOL_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(TOOL_DIR / "tools"))

import serve


class StartupTests(unittest.TestCase):
    def setUp(self):
        stack = TemporaryDirectory()
        self.addCleanup(stack.cleanup)
        root = Path(stack.name)
        self.tool = root / "AnnotaionTool"
        self.local = self.tool / "local"
        self.local.mkdir(parents=True)
        self.obj = root / "assets" / "SMPL" / "smpl.obj"
        self.server = serve.create_server(0, self.tool)
        self.runner = Thread(target=self.server.serve_forever)
        self.runner.start()
        self.addCleanup(self.stop_server)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def stop_server(self):
        self.server.shutdown()
        self.runner.join()
        self.server.server_close()

    def request(self, path="/local/smpl-mesh.js"):
        with urlopen(self.url + path, timeout=15) as response:
            return response.read().decode("utf-8")

    def test_reuse_json_and_script_without_generator(self):
        current = {"format": "densepose-mesh-v1", "name": "cached mesh"}
        (self.local / "smpl-mesh.json").write_text(json.dumps(current))
        with patch.object(serve, "generate_reference", side_effect=AssertionError("Unexpected regeneration")):
            first = self.request()
            script = self.local / "smpl-mesh.js"
            modified = script.stat().st_mtime_ns
            self.assertIn("cached mesh", first)
            self.assertEqual(self.request(), first)
            self.assertEqual(script.stat().st_mtime_ns, modified)

    def test_missing_obj_reports_failure_to_page(self):
        self.assertIn("DENSEPOSE_LOCAL_MESH_ERROR", self.request())
        self.assertFalse((self.local / "smpl-mesh.js").exists())
        with self.assertRaises(HTTPError) as missing:
            self.request("/local/densepose-project.json")
        self.assertEqual(missing.exception.code, 404)

    def test_lan_server_serves_assets_and_rejects_progress_writes(self):
        (self.tool / "index.html").write_text("<title>Annotation Tool</title>")
        with serve.create_server(0, self.tool, host="0.0.0.0") as server:
            self.assertEqual(server.server_address[0], "0.0.0.0")
            runner = Thread(target=server.serve_forever)
            runner.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}"
                request = Request(url, headers={"Host": f"annotation.lan:{server.server_port}"})
                with urlopen(request, timeout=15) as response:
                    self.assertIn(b"Annotation Tool", response.read())
                with self.assertRaises(HTTPError) as removed:
                    urlopen(url + "/api/progress-location", timeout=15)
                self.assertEqual(removed.exception.code, 404)
                target = self.tool.parent / "pictures.json"
                request = Request(url + "/api/progress", data=json.dumps({
                    "path": str(target), "overwrite": True,
                    "project": {"format": "densepose-project-v2", "images": []}
                }).encode(), headers={"Origin": url, "Content-Type": "application/json"})
                with self.assertRaises(HTTPError) as rejected:
                    urlopen(request, timeout=15)
                self.assertEqual(rejected.exception.code, 405)
                self.assertFalse(target.exists())
            finally:
                server.shutdown()
                runner.join()

    def test_generate_once_when_two_pages_request_missing_pack(self):
        atlas = TOOL_DIR / "local" / "UV_Processed.mat"
        if not atlas.is_file():
            self.skipTest("Official UV_Processed.mat is needed to exercise the real generator.")
        self.obj.parent.mkdir(parents=True)
        shutil.copyfile(TOOL_DIR.parent / "assets" / "SMPL" / "smpl.obj", self.obj)
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w") as bundle:
            bundle.add(atlas, arcname="UV_Processed.mat")
        archive.seek(0)
        with patch.object(serve, "urlopen", return_value=archive) as download:
            with ThreadPoolExecutor(max_workers=2) as jobs:
                first, second = jobs.map(lambda _: self.request(), range(2))
        self.assertEqual(download.call_count, 1)
        self.assertEqual(first, second)
        self.assertTrue(first.startswith("const DENSEPOSE_LOCAL_MESH = "))
        pack = json.loads((self.local / "smpl-mesh.json").read_text())
        self.assertEqual(len(pack["vertices"]) // 3, 6890)
        self.assertEqual(set(pack["chart"]), set(range(25)))
        self.assertEqual((self.local / "UV_Processed.mat").read_bytes(), atlas.read_bytes())


if __name__ == "__main__":
    unittest.main()
