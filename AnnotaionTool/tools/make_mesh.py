#!/usr/bin/env python3
"""Build a 3D reference pack from a standard SMPL OBJ and the official DensePose atlas."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

OFFICIAL_ATLAS = "facebookresearch/DensePose/UV_Processed.mat"
OFFICIAL_SHA256 = "ef109a96e57ddadd67b567ac591ec0bfe728c8a567f29927fc85500eb3cd374b"


# Left and right are the model's anatomical sides.
PARTS = [
    ("全身", range(1, 25)),
    ("头部", (23, 24)),
    ("躯干", (1, 2)),
    ("左手臂", (15, 17, 19, 21)),
    ("右手臂", (16, 18, 20, 22)),
    ("左手", (4,)),
    ("右手", (3,)),
    ("左腿", (8, 10, 12, 14)),
    ("右腿", (7, 9, 11, 13)),
    ("左脚", (5,)),
    ("右脚", (6,)),
]


def read_obj(path):
    import numpy as np

    vertices, faces = [], []
    with path.open() as file:
        for line in file:
            fields = line.split()
            if fields[:1] == ["v"]:
                vertices.append([float(value) for value in fields[1:4]])
            elif fields[:1] == ["f"]:
                if len(fields) != 4:
                    raise ValueError("The SMPL OBJ must have triangular faces.")
                faces.append([int(value.split("/")[0]) - 1 for value in fields[1:]])
    xyz = np.asarray(vertices, dtype=np.float64)
    tri = np.asarray(faces, dtype=np.int64)
    if (xyz.shape != (6890, 3) or tri.shape != (13776, 3) or
            not np.isfinite(xyz).all() or tri.min() < 0 or tri.max() >= len(xyz)):
        raise ValueError("Expected a standard SMPL OBJ with 6890 vertices and 13776 faces.")
    return xyz, tri


def verify_atlas(data):
    digest = hashlib.sha256(data).hexdigest()
    if digest != OFFICIAL_SHA256:
        raise ValueError(f"Expected the official release's UV_Processed.mat (SHA-256 {OFFICIAL_SHA256}).")


def load_atlas(path, mesh_faces):
    import numpy as np
    from scipy.io import loadmat

    verify_atlas(path.read_bytes())
    data = loadmat(path)
    faces = data["All_Faces"].astype(np.int64) - 1
    mapping = data["All_vertices"].ravel().astype(np.int64) - 1
    chart = data["All_FaceIndices"].ravel()
    uv = np.column_stack((data["All_U_norm"].ravel(), data["All_V_norm"].ravel()))
    # The official atlas covers 13774 of the standard SMPL mesh's 13776 faces.
    def topology(rows):
        return Counter(map(tuple, np.sort(rows, axis=1)))

    uncovered = topology(mesh_faces)
    for triangle, count in topology(mapping[faces]).items():
        if uncovered[triangle] < count:
            raise ValueError("SMPL face topology disagrees with the official atlas vertex mapping.")
        uncovered[triangle] -= count
    if set(chart) != set(range(1, 25)) or not np.all((uv >= 0) & (uv <= 1)):
        raise ValueError("Unexpected official atlas chart range or UV coordinates.")
    remaining = np.asarray(list(uncovered.elements()), dtype=np.int64)
    mesh_triangles = np.concatenate((mapping[faces], remaining))
    chart_ids = np.pad(chart, (0, len(remaining)))
    face_uv = np.pad(uv[faces], ((0, len(remaining)), (0, 0), (0, 0)))
    return mesh_triangles, chart_ids, face_uv


def write_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as temporary:
        pending = Path(temporary.name)
        try:
            temporary.write(data)
            temporary.close()
            pending.replace(path)
        finally:
            pending.unlink(missing_ok=True)


def write_autoload(path, pack):
    source = json.dumps(pack, ensure_ascii=False, separators=(",", ":"))
    write_atomic(path, ("const DENSEPOSE_LOCAL_MESH = " + source + ";\n").encode("utf-8"))


def generate_reference(obj, atlas, output, autoload=None):
    import numpy as np

    vertices, faces = read_obj(obj)
    triangles, chart, uv = load_atlas(atlas, faces)
    pack = {
        "format": "densepose-mesh-v1", "kind": "official", "name": "SMPL 3D · 官方 DensePose Chart",
        "atlas": {"source": OFFICIAL_ATLAS, "sha256": OFFICIAL_SHA256},
        "vertices": vertices.astype(np.float32).ravel().tolist(),
        "triangles": triangles.ravel().tolist(),
        "chart": chart.tolist(),
        "uv": uv.ravel().tolist(),
        "parts": [{"name": name, "charts": list(ids)} for name, ids in PARTS],
    }
    write_atomic(output, json.dumps(pack, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    if autoload:
        write_autoload(autoload, pack)
    print(f"{len(vertices)} vertices, {len(triangles)} faces, 24 official charts; {output}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--obj", required=True, type=Path)
    parser.add_argument("--atlas", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--autoload", type=Path, help="Optional local JavaScript copy for file:// startup.")
    args = parser.parse_args()
    generate_reference(args.obj, args.atlas, args.output, args.autoload)


if __name__ == "__main__":
    main()
