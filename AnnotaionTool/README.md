# Chart DensePose 标注工具

从仓库根目录用现有 Conda 环境启动。这里沿用根目录 README 中的 `highresdp` 环境名。

```bash
conda activate highresdp
python -B AnnotaionTool/tools/serve.py
```

本机在浏览器手动打开 `http://127.0.0.1:8765/`。局域网内的其他电脑使用 `http://服务端局域网IP:8765/`。如果只允许本机访问，启动时加 `--host 127.0.0.1`。网页加载时优先使用 `local/smpl-mesh.js`。如果只有 `local/smpl-mesh.json`，启动器会用它生成自动加载文件。两份都缺少时，启动器会用仓库的 SMPL 网格和官方图集生成参考包。若本地还没有图集，首次生成会联网下载并校验 `UV_Processed.mat`。生成需要环境中的 NumPy 和 SciPy，缺少时运行 `conda install numpy scipy`。

运行 `./start_annotation_webui.sh`，或在 Python 启动命令后加 `--https`，即可开启 HTTPS。首次启动会用 OpenSSL 自动生成自签名证书，之后会复用。浏览器可能会提示信任证书。若已有受信任的证书，可以传入 `--certfile cert.pem --keyfile key.pem`。使用 Chrome 或 Edge 可以直接保存到客户端的同一个文件。普通局域网 HTTP 通过下载保存进度。图片和进度 JSON 都在客户端浏览器处理。也可以直接打开 `AnnotaionTool/index.html`，使用磁盘上已生成的参考包并通过下载保存 JSON。3D 参考使用 WebGL。

## 标注步骤

1. 正式 SMPL 模型会自动加载。没有可用参考包时，页面会加载「仅供测试」的合成人体。
2. 点「打开图片文件夹」，选择包含原图的目录。支持本地文件夹选择器的浏览器会请求只读访问。其他浏览器使用兼容选择器，可能显示「上传」字样，图片数据仍只在浏览器本地读取。工具会把该目录第一层的 PNG、JPEG 和 WebP 加入当前项目，跳过子目录和文件名以 `.` 开头的图片。点左侧列表切换图片。每张图片保存一个人物框。
3. 点「框选人体」，在原图内拖出人体框，松手后自动进入微调。从框内拖动可移动整框，拖动四条边或四个角可调整大小。方向键每次移动 1 个原图像素，Shift＋方向键每次移动 10 个像素。框始终在图内，宽高至少为 1 像素。点框右下角的「确定」保存并退出框选。点「取消」或按 Esc 清掉本次草稿，继续框选。两栏都可滚轮缩放，右键、中键或按住 Shift 拖动平移。触屏可使用缩放按钮及「适应」。
4. 点左栏的「标注掩码」，展开画笔、橡皮擦和多边形工具。在左图绘制人体掩码。「显示掩码叠加」控制预览，图片列表会显示哪些图缺掩码。
   - 在左栏选择「画笔」或「橡皮擦」，在原图上拖动。滑块控制以原图像素计的笔刷直径。
   - 选择「多边形描边」，沿轮廓逐点点选。至少添加三个顶点后，点击起点、按 Enter 或点「闭合多边形」应用。「填充前景」可增加掩码，「擦除区域」可扣除整块区域。Esc 取消当前描边，撤销可移除最后一个顶点或已经提交的一次编辑。
   - 两种模式都可以从空白绘制或修改项目里已有的掩码。保存进度时会记录已经应用的编辑结果。
5. 确认人体框后，点左栏的「标注对应点」，再点框内的角色像素和右栏 3D 模型的对应表面。右栏左键拖动或单指拖动旋转，滚轮缩放，右键或 Shift 拖动平移。「聚焦」可放大部位，「视角」可切换正面、背面和左右侧。调视角时可保留待配对的左栏像素，点击背景后也可继续点选。头发、宽松裙摆和遮挡处可跳过 IUV 点，掩码独立保存。
6. 点击编号或画布上的点可选中该点。「移动原图点」和「修改参考点」分别修改两端。「删除点」删除已选点。「撤销」或 Ctrl/Cmd+Z 撤销当前图片最近一次点、框或掩码修改。Esc 取消进行中的操作。重画框后，越界点会在列表中标出。
   - 页面上方实时显示标注完成度。图片具备已确认的人体框、掩码和至少一个对应点时计为已标注，完成度为已标注图片占当前图片总数的比例。
7. 点 **Save Progress as JSON**。支持直接写入文件的浏览器会在首次保存时让你选定客户端文件，并在当前页面后续保存时更新它。其他情况下浏览器会下载 JSON。按钮前的 `*` 表示有尚未保存的标注。加载时先打开原图文件夹，再点 **Load Progress from JSON**。工具会核对文件名、尺寸和内容，全部匹配后才加载标注。加载进度后，下一次直接保存会重新选择文件。JSON 用 `file_name` 关联原图，并保存二值掩码、人体框、对应点、参考包和当前 3D 视角。

## 手动生成正式参考包

仓库里的 `assets/SMPL/smpl.obj` 提供 SMPL 几何。另需官方 DensePose 发布包中的 `UV_Processed.mat`，其中保存 chart 编号、每个 chart 内的 UV 和到 SMPL 顶点的映射。训练加载验证还会用同一发布包中的 `UV_symmetry_transforms.mat`。授权受限的 SMPL 文件和生成的真实参考包放在本地，`AnnotaionTool/local/` 已被 Git 忽略。[官方图集下载脚本](https://github.com/facebookresearch/DensePose/blob/main/DensePoseData/get_densepose_uv.sh)

从仓库根目录运行。先激活已有的 Conda 环境，例如根目录 README 使用的 `highresdp`。如果该环境还缺 NumPy 或 SciPy，激活后运行 `conda install numpy scipy`。

```bash
conda activate highresdp
mkdir -p AnnotaionTool/local
curl -fL https://dl.fbaipublicfiles.com/densepose/densepose_uv_data.tar.gz \
  -o AnnotaionTool/local/densepose_uv_data.tar.gz
tar -xf AnnotaionTool/local/densepose_uv_data.tar.gz -C AnnotaionTool/local \
  UV_Processed.mat UV_symmetry_transforms.mat

python -B AnnotaionTool/tools/make_mesh.py \
  --obj assets/SMPL/smpl.obj \
  --atlas AnnotaionTool/local/UV_Processed.mat \
  --output AnnotaionTool/local/smpl-mesh.json \
  --autoload AnnotaionTool/local/smpl-mesh.js
```

生成器校验官方 `UV_Processed.mat` 的 SHA-256，将图集的 13,774 个三角面通过 `All_vertices` 映射回 SMPL 并逐面检查拓扑。它保留 `All_FaceIndices` 和逐面角点的 `All_U_norm` / `All_V_norm`。如果更换 OBJ，请使用具有标准顶点顺序、+Y 朝上、+Z 朝前的 SMPL 网格。[官方渲染教程](https://github.com/facebookresearch/pytorch3d/blob/main/docs/tutorials/render_densepose.ipynb) · [仓库中的 chart 对照说明](../libs/detectron2/projects/DensePose/doc/DENSEPOSE_IUV.md)

### 3D 参考包格式

`densepose-mesh-v1` 是自包含 JSON。顶层含 `format`、`name`、`kind`（`official` 或 `synthetic`）及下面的网格字段。正式资源还包含以下 `atlas` 对象。

```json
{
  "source": "facebookresearch/DensePose/UV_Processed.mat",
  "sha256": "ef109a96e57ddadd67b567ac591ec0bfe728c8a567f29927fc85500eb3cd374b"
}
```

| 字段 | 内容 |
| --- | --- |
| `vertices` | 扁平的 XYZ 顶点数组。 |
| `triangles` | 每面三个从零开始的顶点索引。 |
| `chart` | 每面一个 chart ID。1–24 为可标注的部位，0 为只参与遮挡的面。 |
| `uv` | 每面六个浮点数，依三角面的角点顺序存储 `u0,v0,u1,v1,u2,v2`。 |
| `parts` | 各项含 `name` 与 `charts`，供相机按部位聚焦。 |

GPU 渲染和拾取采用相同的正交投影。单击时选择光线命中的最前方三角面，只在该面内按重心坐标插值 UV。项目保存面索引和重心坐标，标记会随模型旋转，被其他表面挡住时隐藏。核对外部资产时，可在官方图集中抽取一个三角面，检查角点 UV 和 chart，再对该面内的点复算插值。全身使用完整的标准 SMPL T-pose。

点击参考图上方的聚焦按钮可直接切换部位。按钮在同一行，窄屏可横向滑动。左手臂、右手臂、左手、右手、左腿、右腿、左脚和右脚均可单独取景，左右以模型自身为准。旧 3D 项目若保存时选中了合并的手臂或腿部视图，重新打开时会以全身取景显示已有标注。

当前版本支持 3D 项目。已保存的旧二维项目需使用相应的旧版工具打开。

## DensePose-COCO 格式与加载验证

`bbox` 是原图坐标下的像素矩形 `[x0, y0, width, height]`。项目保存整像素坐标，导出时按当前框计算 `dp_x = 256 * (x_img - x0) / width` 和 `dp_y = 256 * (y_img - y0) / height`，保留小数。`dp_I`、`dp_U`、`dp_V` 与其一一对应。

`dp_masks` 使用单个 `{"size":[256,256],"counts":"…"}` 压缩 COCO RLE 对象。程序在 bbox 内用输出像素中心进行最近邻取样，再按 COCO 的列优先顺序编码。`area` 是裁框内原尺寸掩码的前景像素数。仓库的 DensePose COCO 加载器保留 `dp_masks`，`DensePoseDataRelative` 将单个 RLE 里的前景解为 1。R-50/R-101 s1x 配置都采用 `NUM_COARSE_SEGM_CHANNELS=2`、`COARSE_SEGM_TRAINED_BY_MASKS=False`，由 DensePose coarse loss 消费 bbox 内的掩码。沿用这两个默认值即可。训练导出的掩码字段为 `dp_masks`。

使用仓库版 DensePose 加载器注册该数据集。下例中的 `cfg` 是已加载目标 YAML 的 Detectron2 配置，训练前将图像目录和 JSON 路径替换为实际位置。自有验证集可用同样方式单独注册。

```python
from detectron2.data import DatasetCatalog, MetadataCatalog
from densepose.data.datasets.coco import load_coco_json

name = "vtuber_densepose_train"
DatasetCatalog.register(name, lambda: load_coco_json("densepose-coco.json", "images", name))
MetadataCatalog.get(name).set(
    densepose_transform_src="AnnotaionTool/local/UV_symmetry_transforms.mat"
)
cfg.DATASETS.TRAIN = (name,)
cfg.DATASETS.TEST = ()
```

## 复现验证

可用以下命令检查本地启动器的自动生成、缓存复用和错误返回。已有官方图集时，测试会在临时目录中运行一次真实生成。

```bash
python -B AnnotaionTool/tests/verify_startup.py
```

在仓库根目录运行。浏览器检查使用 Node.js 和 Chrome，`CHROME_BIN` 可指定二进制路径。生成的数据保存在 Git 忽略的本地目录，只用于验证。

```bash
node AnnotaionTool/tests/browser.mjs
```

此检查会在 Chrome 中验证打开图片文件夹、掩码绘制、框选及微调、缩放和平移后拾取、越界检查、修改和撤销、进度恢复。正式参考包可用时，还会验证真实 SMPL 的 WebGL 渲染、旋转、拾取、遮挡和视角恢复。测试脚本会生成供下方加载验证使用的 COCO JSON。运行本地启动器后，可用 `ANNOTATION_URL=http://127.0.0.1:8765/ node AnnotaionTool/tests/browser.mjs` 验证首次选文件和后续保存到同一文件。

在已安装仓库版 Detectron2 和根目录 `requirements.txt` 的 Python 环境中运行：

```bash
python -B AnnotaionTool/tests/verify_detectron.py \
  AnnotaionTool/local/browser-test/densepose-coco.json \
  AnnotaionTool/local/browser-test/verification-images AnnotaionTool/local/UV_symmetry_transforms.mat \
  --mask verification-character.png=AnnotaionTool/local/browser-test/verification-mask-edited.png

python -B AnnotaionTool/tests/verify_detectron.py \
  AnnotaionTool/local/browser-test/densepose-INSPECTION-DO-NOT-TRAIN.json \
  AnnotaionTool/examples AnnotaionTool/local/UV_symmetry_transforms.mat \
  --mask example-character.png=AnnotaionTool/local/browser-test/inspection-mask.png
```

验证脚本逐像素比较 pycocotools 解码掩码和原 PNG 的独立裁框取样。正式 JSON 会再通过两份目标配置的训练加载器、mapper、水平翻转和二值粗分割 loss 的 CPU 梯度检查。此验证覆盖数据到 loss 的路径，完整 GPU 训练和实际 VTuber 图片的标注质量需要用自己的素材验证。
