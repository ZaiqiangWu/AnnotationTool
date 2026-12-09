#!/usr/bin/env python3
"""Verify a browser export against vendored DensePose, on CPU."""

import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
DETECTRON = ROOT / "libs" / "detectron2"
DENSEPOSE = DETECTRON / "projects" / "DensePose"
sys.path[:0] = [str(DETECTRON), str(DENSEPOSE)]

import numpy as np
from PIL import Image
from pycocotools import mask as cocomask
import torch

from detectron2.config import get_cfg
from detectron2.data import DatasetCatalog, MetadataCatalog, transforms
from densepose import add_densepose_config
from densepose.data.build import build_detection_train_loader, combine_detection_dataset_dicts
from densepose.data.dataset_mapper import DatasetMapper
from densepose.data.datasets.coco import load_coco_json
from densepose.modeling.losses.registry import DENSEPOSE_LOSS_REGISTRY
from densepose.structures.chart import DensePoseChartPredictorOutput


def expected_mask(path, box, width, height):
    x0, y0, w, h = box
    rgba = np.asarray(Image.open(path).convert("RGBA"))
    assert rgba.shape[:2] == (height, width), "Source mask dimensions differ from COCO image."
    binary = rgba[:, :, 3] == 255 if (rgba[:, :, 3] == 0).any() else rgba[:, :, 0] > 0
    # Sample the center of each destination pixel using integer arithmetic.
    y = y0 + (np.arange(1, 512, 2) * h) // 512
    x = x0 + (np.arange(1, 512, 2) * w) // 512
    return binary[np.ix_(y, x)], int(binary[y0:y0+h, x0:x0+w].sum())


def check_masks(coco, masks):
    records = {item["id"]: item for item in coco["images"]}
    assert records and len(records) == len(coco["annotations"])
    assert coco["categories"] == [{"id": 1, "name": "person"}]
    areas = {}
    for ann in coco["annotations"]:
        item = records[ann["image_id"]]
        rle = ann["dp_masks"]
        actual = cocomask.decode(rle)
        assert isinstance(rle["counts"], str) and actual.shape == (256, 256)
        assert set(np.unique(actual)) <= {0, 1} and actual.any()
        if item["file_name"] in masks:
            expected, area = expected_mask(masks[item["file_name"]], ann["bbox"], item["width"], item["height"])
            np.testing.assert_array_equal(actual, expected, err_msg=item["file_name"])
            assert ann["area"] == area
        arrays = [ann[key] for key in ("dp_x", "dp_y", "dp_I", "dp_U", "dp_V")]
        assert len(set(map(len, arrays))) == 1 and arrays[0]
        assert all(0 <= value < 256 for values in arrays[:2] for value in values)
        assert all(isinstance(i, int) and 1 <= i <= 24 for i in arrays[2])
        assert all(0 <= value <= 1 for values in arrays[3:] for value in values)
        areas[item["file_name"]] = int(actual.sum())
    print("pycocotools decoded foreground pixels:", areas)


def check_training(path, images, uv_transform):
    name = "annotation_export_validation"
    DatasetCatalog.register(name, lambda: load_coco_json(str(path), str(images), name))
    MetadataCatalog.get(name).set(densepose_transform_src=str(uv_transform))
    records = combine_detection_dataset_dicts([name])
    for depth in (50, 101):
        cfg = get_cfg()
        add_densepose_config(cfg)
        cfg.merge_from_file(str(DENSEPOSE / "configs" / f"densepose_rcnn_R_{depth}_FPN_s1x.yaml"))
        assert cfg.MODEL.DENSEPOSE_ON and not cfg.MODEL.MASK_ON
        head = cfg.MODEL.ROI_DENSEPOSE_HEAD
        assert head.NUM_COARSE_SEGM_CHANNELS == 2 and not head.COARSE_SEGM_TRAINED_BY_MASKS
        cfg.DATASETS.TRAIN = (name,)
        cfg.DATASETS.TEST = ()
        cfg.DATALOADER.NUM_WORKERS = 0
        cfg.DATALOADER.ASPECT_RATIO_GROUPING = False
        cfg.SOLVER.IMS_PER_BATCH = 1

        loader = build_detection_train_loader(cfg)
        augmented = next(iter(loader))[0]["instances"]
        assert len(augmented) == 1 and augmented.has("gt_densepose")

        mapper = DatasetMapper(cfg, is_train=True)
        mapper.augmentation = []
        loss_fn = DENSEPOSE_LOSS_REGISTRY.get(head.LOSS_NAME)(cfg)
        for record in records:
            ann, = record["annotations"]
            instances = mapper(record)["instances"]
            assert instances.gt_classes.tolist() == [0]
            data = instances.gt_densepose[0]
            for attr, key in (("x", "dp_x"), ("y", "dp_y"), ("i", "dp_I"), ("u", "dp_U"), ("v", "dp_V")):
                torch.testing.assert_close(getattr(data, attr), torch.as_tensor(ann[key]))
            mask = cocomask.decode(ann["dp_masks"])
            np.testing.assert_array_equal(data.segm.numpy(), mask)

            flipper = DatasetMapper(cfg, is_train=True)
            flipper.augmentation = [transforms.HFlipTransform(record["width"])]
            flipped = flipper(record)["instances"].gt_densepose[0]
            np.testing.assert_array_equal(flipped.segm.numpy(), mask[:, ::-1])

            instances.proposal_boxes = instances.gt_boxes
            size = head.HEATMAP_SIZE
            outputs = DensePoseChartPredictorOutput(
                coarse_segm=torch.zeros((1, 2, size, size), requires_grad=True),
                fine_segm=torch.zeros((1, 25, size, size)),
                u=torch.zeros((1, 25, size, size)),
                v=torch.zeros((1, 25, size, size)),
            )
            losses = loss_fn([instances], outputs)
            assert all(torch.isfinite(value).item() for value in losses.values())
            coarse = losses["loss_densepose_S"]
            assert coarse.item() > 0
            coarse.backward()
            gradient = outputs.coarse_segm.grad[0, 1]
            # Negative gradients increase foreground logits, positive ones increase background.
            assert (gradient < 0).any()
            if not mask.all():
                assert (gradient > 0).any()
        print(f"R-{depth}: dataset loader, mapper, horizontal flip and binary coarse-loss gradient passed.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("json", type=Path)
    parser.add_argument("images", type=Path)
    parser.add_argument("uv_transform", type=Path, help="Official UV_symmetry_transforms.mat")
    parser.add_argument("--mask", action="append", default=[], metavar="IMAGE_NAME=MASK.png")
    args = parser.parse_args()
    paths = dict(option.split("=", 1) for option in args.mask)
    coco = json.loads(args.json.read_text())
    if coco.get("format") == "densepose-inspection-v1":
        check_masks(coco["coco"], paths)
        print("Inspection file: skipped training ingestion.")
    else:
        check_masks(coco, paths)
        check_training(args.json.resolve(), args.images.resolve(), args.uv_transform.resolve())


if __name__ == "__main__":
    main()
