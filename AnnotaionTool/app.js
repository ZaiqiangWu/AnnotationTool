"use strict";

const core = DensePoseCore;
const $ = id => document.getElementById(id);
const setText = (id, value) => { $(id).textContent = value; };
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const edgeButtons = [...$("box-edges").querySelectorAll("button")];
const brushModes = new Set(["mask-brush", "mask-erase"]);
const maskModes = [...brushModes, "mask-polygon", "mask-grayscale"];
const maskColor = [255, 0, 0];
// Reference packs and progress files store these original names as identifiers.
const focusLabels = new Map([
  ["全身", "Full Body"], ["头部", "Head"], ["躯干", "Torso"],
  ["左手臂", "Left Arm"], ["左手", "Left Hand"], ["左腿", "Left Leg"], ["左脚", "Left Foot"],
  ["右手臂", "Right Arm"], ["右手", "Right Hand"], ["右腿", "Right Leg"], ["右脚", "Right Foot"]
]);
const focusOrder = new Map(Array.from(focusLabels.keys(), (name, index) => [name, index]));
const angleLabels = new Map([
  ["正面", "Front"], ["背面", "Back"], ["模型左侧", "Model Left"],
  ["模型右侧", "Model Right"], ["自由视角", "Free View"]
]);
const packLabels = new Map([
  ["合成 3D 人体", "Synthetic 3D Body"],
  ["SMPL 3D · 官方 DensePose Chart", "SMPL 3D · Official DensePose Charts"]
]);
const media = new Map();
const history = new Map();
const overlays = new WeakMap();
let state = null;
let selected = null;
let mode = "idle";
let lastMaskTool = "mask-brush";
let boxEdge = "";
let boxDraft = null;
let pending = null;
let maskStroke = null;
let polygon = [];
let imageFolderName = "";
let progressFile = null;
let savedAnnotations = new Map();
let busy = false;

function message(text, error = false) {
  setText("message", text);
  $("message").classList.toggle("error", error);
}

function setSavedAnnotations(images) {
  savedAnnotations = new Map(images.map(({ file_name, name, bbox, mask, points }) =>
    [file_name ?? name, { bbox, mask, points }]));
}

function hasUnsavedAnnotations() {
  return state.images.some(image => {
    const saved = savedAnnotations.get(image.name);
    if (!saved) return Boolean(image.bbox || image.mask || image.points.length);
    return image.mask !== saved.mask ||
      (image.bbox !== saved.bbox && JSON.stringify(image.bbox) !== JSON.stringify(saved.bbox)) ||
      (image.points !== saved.points && JSON.stringify(image.points) !== JSON.stringify(saved.points));
  });
}

class TargetViewport {
  constructor() {
    this.canvas = $("target");
    this.context = this.canvas.getContext("2d");
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.drag = null;
    this.image = null;
    this.canvas.addEventListener("contextmenu", event => event.preventDefault());
    this.canvas.addEventListener("wheel", event => {
      if (!this.image) return;
      event.preventDefault();
      const at = this.screen(event);
      if (event.ctrlKey && brushModes.has(mode)) {
        this.hover = at;
        $("mask-size").stepUp(-Math.sign(event.deltaY));
        updateMaskSize();
        return;
      }
      this.changeZoom(Math.exp(-Math.max(-300, Math.min(300, event.deltaY)) / 400), at);
    }, { passive: false });
    this.canvas.addEventListener("pointerdown", event => this.start(event));
    this.canvas.addEventListener("pointermove", event => this.move(event));
    this.canvas.addEventListener("pointerleave", () => {
      this.hover = null;
      if (maskModes.includes(mode)) this.draw();
    });
    this.canvas.addEventListener("pointerup", event => this.end(event));
    this.canvas.addEventListener("pointercancel", event => this.interruptDrag(event.pointerId));
    this.canvas.addEventListener("lostpointercapture", event => this.interruptDrag(event.pointerId));
    window.addEventListener("blur", () => {
      if (brushModes.has(this.drag?.kind)) this.interruptDrag(this.drag.id);
    });
    new ResizeObserver(() => this.draw()).observe(this.canvas);
    $("target-in").onclick = () => this.changeZoom(1.3);
    $("target-out").onclick = () => this.changeZoom(1 / 1.3);
    $("target-fit").onclick = () => this.reset();
    this.zoomOutput = $("target-zoom");
  }

  setImage(image) {
    if (image === this.image) return;
    this.image = image;
    this.reset();
  }

  reset() {
    if (brushModes.has(this.drag?.kind)) this.interruptDrag(this.drag.id);
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.drag = null;
    this.canvas.classList.remove("dragging");
    this.draw();
  }

  transform() {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (!this.image) return { scale: 1, x: 0, y: 0 };
    const { naturalWidth: iw, naturalHeight: ih } = this.image;
    const scale = Math.max(0.001, Math.min((w - 20) / iw, (h - 20) / ih)) * this.zoom;
    return { scale, x: (w - iw * scale) / 2 + this.pan.x,
      y: (h - ih * scale) / 2 + this.pan.y };
  }

  screen(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  source(point) {
    const { x, y, scale } = this.transform();
    return core.pixel((point.x - x) / scale, (point.y - y) / scale);
  }

  project(x, y) {
    const transform = this.transform();
    return { x: transform.x + x * transform.scale, y: transform.y + y * transform.scale };
  }

  changeZoom(factor, anchor = { x: this.canvas.clientWidth / 2, y: this.canvas.clientHeight / 2 }) {
    if (!this.image) return;
    const old = this.transform();
    this.zoom = Math.max(0.25, Math.min(32, this.zoom * factor));
    const next = this.transform();
    this.pan.x += anchor.x - next.x - (anchor.x - old.x) * next.scale / old.scale;
    this.pan.y += anchor.y - next.y - (anchor.y - old.y) * next.scale / old.scale;
    this.draw();
  }

  start(event) {
    if (!this.image || busy || this.drag || ![0, 1, 2].includes(event.button)) return;
    event.preventDefault();
    const at = this.screen(event);
    const point = this.source(at);
    const pan = Boolean(event.button || event.shiftKey);
    const adjusting = !pan && mode === "move-box";
    const edge = adjusting ? this.edgeAt(at) : "";
    const canAdjustBox = mode === "box" ||
      (adjusting && (edge || core.inside(point.x, point.y, boxDraft)));
    const kind = pan ? "pan" : canAdjustBox ? mode : "click";
    const drawing = !pan && brushModes.has(mode);
    this.drag = { id: event.pointerId, kind: drawing ? mode : kind, start: at, at, edge };
    this.canvas.setPointerCapture(event.pointerId);
    this.canvas.classList.toggle("dragging", kind === "pan");
    if (kind === "move-box") selectBoxEdge(edge);
    if (drawing) startMaskStroke(point);
  }

  move(event) {
    const at = this.screen(event);
    this.hover = at;
    if (!this.drag && mode === "move-box") {
      const edge = this.edgeAt(at);
      if (edge.includes("-")) this.canvas.dataset.resizeCursor =
        edge === "top-left" || edge === "bottom-right" ? "diagonal-down" : "diagonal-up";
      else this.canvas.dataset.resizeCursor = edge === "left" || edge === "right" ? "horizontal" :
        edge ? "vertical" : "";
    }
    if (this.drag?.id !== event.pointerId) {
      if (maskModes.includes(mode)) this.draw();
      return;
    }
    if (this.drag.kind === "pan") {
      this.pan.x += at.x - this.drag.at.x;
      this.pan.y += at.y - this.drag.at.y;
    }
    this.drag.at = at;
    if (brushModes.has(this.drag.kind)) extendMaskStroke(this.source(at));
    this.draw();
  }

  end(event) {
    if (this.drag?.id !== event.pointerId) return;
    const { kind, start, edge } = this.drag;
    const end = this.screen(event);
    this.drag = null;
    this.canvas.classList.remove("dragging");
    const moved = Math.hypot(start.x - end.x, start.y - end.y);
    if (mode === kind && kind === "box" && moved >= 2) drawBox(this.source(start), this.source(end));
    if (mode === kind && kind === "move-box") {
      const a = this.source(start);
      const b = this.source(end);
      nudgeBox(edge, b.x - a.x, b.y - a.y);
    }
    if (kind === "click" && moved < 5) clickTarget(this.source(end), end);
    if (brushModes.has(kind)) {
      extendMaskStroke(this.source(end));
      finishMaskStroke();
    }
    this.draw();
  }

  interruptDrag(pointerId) {
    if (!this.drag || this.drag.id !== pointerId) return;
    const { kind } = this.drag;
    this.drag = null;
    this.canvas.classList.remove("dragging");
    if (brushModes.has(kind)) finishMaskStroke();
    this.draw();
  }

  draw() {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(w * dpr)) this.canvas.width = Math.round(w * dpr);
    if (this.canvas.height !== Math.round(h * dpr)) this.canvas.height = Math.round(h * dpr);
    const ctx = this.context;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this.zoomOutput.value = Math.round(this.zoom * 100) + "%";
    if (!this.image) return;
    const { x, y, scale } = this.transform();
    ctx.imageSmoothingEnabled = scale < 1;
    ctx.drawImage(this.image, x, y, this.image.naturalWidth * scale, this.image.naturalHeight * scale);
    paintTarget(this, ctx);
  }

  rectangle(ctx, box, preview = false) {
    const at = this.project(box[0], box[1]);
    const scale = this.transform().scale;
    ctx.strokeStyle = preview ? "#ffcb83" : "#a9eded";
    ctx.lineWidth = 2;
    ctx.setLineDash(preview ? [5, 4] : []);
    ctx.strokeRect(at.x, at.y, box[2] * scale, box[3] * scale);
    ctx.setLineDash([]);
  }

  boxEdges(box) {
    const { x: left, y: top } = this.project(box[0], box[1]);
    const { x: right, y: bottom } = this.project(box[0] + box[2], box[1] + box[3]);
    return [
      { edge: "left", x0: left, x1: left, y0: top, y1: bottom },
      { edge: "right", x0: right, x1: right, y0: top, y1: bottom },
      { edge: "top", x0: left, x1: right, y0: top, y1: top },
      { edge: "bottom", x0: left, x1: right, y0: bottom, y1: bottom }
    ];
  }

  edgeAt(point) {
    let hit = "";
    let closest = 9;
    for (const { edge, x, y } of this.boxCorners(boxDraft)) {
      const distance = Math.hypot(point.x - x, point.y - y);
      if (distance < closest || (distance === closest && edge === boxEdge)) {
        hit = edge;
        closest = distance;
      }
    }
    if (hit) return hit;
    for (const { edge, x0, x1, y0, y1 } of this.boxEdges(boxDraft)) {
      const distance = Math.hypot(point.x - clamp(point.x, x0, x1), point.y - clamp(point.y, y0, y1));
      if (distance < closest || (distance === closest && edge === boxEdge)) {
        hit = edge;
        closest = distance;
      }
    }
    return hit;
  }

  boxCorners([x, y, w, h]) {
    return [
      { edge: "top-left", ...this.project(x, y) },
      { edge: "top-right", ...this.project(x + w, y) },
      { edge: "bottom-left", ...this.project(x, y + h) },
      { edge: "bottom-right", ...this.project(x + w, y + h) }
    ];
  }

  edgeHandles(ctx, box) {
    for (const { edge, x0, x1, y0, y1 } of this.boxEdges(box)) {
      const active = edge === boxEdge;
      ctx.lineWidth = 2;
      ctx.fillStyle = active ? "#ffcb83" : "#a9eded";
      if (active) {
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.strokeStyle = ctx.fillStyle;
        ctx.stroke();
      }
      const x = (x0 + x1) / 2 - 5;
      const y = (y0 + y1) / 2 - 5;
      ctx.fillRect(x, y, 10, 10);
      ctx.strokeStyle = "#182332";
      ctx.strokeRect(x, y, 10, 10);
    }
    for (const { edge, x, y } of this.boxCorners(box)) {
      ctx.fillStyle = edge === boxEdge ? "#ffcb83" : "#a9eded";
      ctx.fillRect(x - 5, y - 5, 10, 10);
      ctx.strokeRect(x - 5, y - 5, 10, 10);
    }
  }

  placeBoxActions([x, y, w, h]) {
    const actions = $("box-actions");
    const at = this.project(x + w, y + h);
    const width = actions.offsetWidth, height = actions.offsetHeight;
    const margin = 6, gap = 9;
    const maxY = this.canvas.clientHeight - height - margin;
    const yBelow = at.y + gap;
    actions.style.left = clamp(at.x - width, margin, this.canvas.clientWidth - width - margin) + "px";
    actions.style.top = clamp(yBelow <= maxY ? yBelow : at.y - height - gap, margin, maxY) + "px";
  }

  marker(ctx, x, y, label, color) {
    const at = this.project(x + 0.5, y + 0.5);
    ctx.font = "bold 11px monospace";
    const radius = Math.max(9, ctx.measureText(label).width / 2 + 3);
    ctx.beginPath();
    ctx.arc(at.x, at.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = "#182332";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#101922";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, at.x, at.y + 0.5);
  }

  hit(points, at) {
    return points.slice().reverse().find(p => {
      const center = this.project(p.x + 0.5, p.y + 0.5);
      return Math.hypot(at.x - center.x, at.y - center.y) <= 10;
    });
  }
}

const current = () => state?.images[state.active];
const selectedPoint = () => current()?.points.find(point => point.id === selected);
const isPointMode = () => mode === "point" || mode === "edit-target" || mode === "edit-ref";

function clearMode(next = "idle") {
  mode = next;
  boxEdge = "";
  boxDraft = null;
  pending = null;
  maskStroke = null;
  polygon = [];
}

function renderBoxSelection() {
  $("box-edges").hidden = mode !== "move-box";
  $("box-actions").hidden = mode !== "move-box";
  for (const button of edgeButtons) {
    button.disabled = busy;
    button.setAttribute("aria-pressed", button.dataset.boxEdge === boxEdge);
  }
}

function selectBoxEdge(edge) {
  boxEdge = edge;
  renderBoxSelection();
  target.draw();
}

function overlayFor(item) {
  if (overlays.get(item)?.mask === item.mask) return overlays.get(item).canvas;
  const canvas = document.createElement("canvas");
  canvas.width = item.width;
  canvas.height = item.height;
  const ctx = canvas.getContext("2d");
  const rgba = ctx.createImageData(item.width, item.height);
  const bits = core.decodeBase64(item.mask, Math.ceil(item.width * item.height / 8));
  const [red, green, blue] = maskColor;
  for (let index = 0; index < item.width * item.height; index++) {
    if (core.maskContains(bits, index)) {
      const offset = index * 4;
      rgba.data[offset] = red;
      rgba.data[offset + 1] = green;
      rgba.data[offset + 2] = blue;
      rgba.data[offset + 3] = 255;
    }
  }
  ctx.putImageData(rgba, 0, 0);
  overlays.set(item, { mask: item.mask, canvas });
  return canvas;
}

function paintTarget(viewport, ctx) {
  const item = current();
  if (!item) return;
  const overlay = maskStroke?.item === item ? maskStroke.ctx.canvas : item.mask && overlayFor(item);
  if (overlay && $("show-mask").checked) {
    const { x, y, scale } = viewport.transform();
    ctx.globalAlpha = 0.36;
    ctx.drawImage(overlay, x, y, item.width * scale, item.height * scale);
    ctx.globalAlpha = 1;
  }
  const drag = viewport.drag;
  let box = mode === "move-box" ? boxDraft : item.bbox;
  if (drag?.kind === "move-box" && mode === "move-box") {
    const start = viewport.source(drag.start);
    const end = viewport.source(drag.at);
    box = adjustedBox(item, box, drag.edge, end.x - start.x, end.y - start.y);
    viewport.rectangle(ctx, box, true);
  } else if (box && mode !== "box") viewport.rectangle(ctx, box);
  if (box && mode === "move-box") {
    viewport.edgeHandles(ctx, box);
    viewport.placeBoxActions(box);
  }
  if (drag?.kind === "box" && mode === "box") viewport.rectangle(ctx,
    core.ordered(viewport.source(drag.start), viewport.source(drag.at)), true);
  for (const p of item.points) {
    const color = !core.inside(p.x, p.y, box) ? "#ff9c91" :
      p.id === selected ? "#fff0a2" : "#a9eded";
    viewport.marker(ctx, p.x, p.y, String(p.id), color);
  }
  if (pending) viewport.marker(ctx, pending.x, pending.y, "+", "#ffcb83");
  if (maskModes.includes(mode)) paintMaskGuide(viewport, ctx);
}

function editableMask(item) {
  const canvas = document.createElement("canvas");
  canvas.width = item.width;
  canvas.height = item.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (item.mask) ctx.drawImage(overlayFor(item), 0, 0);
  ctx.fillStyle = ctx.strokeStyle = `rgb(${maskColor.join(", ")})`;
  return ctx;
}

function commitMask(ctx) {
  const item = current();
  const mask = core.maskFromAlpha(ctx.getImageData(0, 0, item.width, item.height).data);
  if (mask === item.mask) return;
  editImage({ mask });
  render();
  message(mask ? "Mask updated." : "Mask cleared.");
}

function generateGrayscaleMask() {
  const item = current();
  const canvas = document.createElement("canvas");
  canvas.width = item.width;
  canvas.height = item.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(media.get(item.data), 0, 0);
  const pixels = ctx.getImageData(0, 0, item.width, item.height).data;
  const mask = core.maskFromGrayscale(pixels, $("mask-threshold").valueAsNumber,
    $("mask-threshold-direction").value === "above");
  if (mask !== item.mask) editImage({ mask });
  $("show-mask").checked = true;
  message(mask ? "Mask generated from image grayscale." : "No image pixels matched the threshold.");
}

function startMaskStroke(point) {
  const item = current();
  if (!core.inside(point.x, point.y, [0, 0, item.width, item.height])) return;
  if (mode === "mask-erase" && !item.mask) return;
  const ctx = editableMask(item);
  const diameter = $("mask-size").valueAsNumber;
  ctx.globalCompositeOperation = mode === "mask-erase" ? "destination-out" : "source-over";
  ctx.lineWidth = diameter;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(point.x + .5, point.y + .5, diameter / 2, 0, Math.PI * 2);
  ctx.fill();
  maskStroke = { item, ctx, last: point };
  target.draw();
}

function extendMaskStroke(point) {
  if (!maskStroke) return;
  const { last, ctx } = maskStroke;
  if (point.x === last.x && point.y === last.y) return;
  ctx.beginPath();
  ctx.moveTo(last.x + .5, last.y + .5);
  ctx.lineTo(point.x + .5, point.y + .5);
  ctx.stroke();
  maskStroke.last = point;
}

function finishMaskStroke() {
  const stroke = maskStroke;
  maskStroke = null;
  if (stroke && stroke.item === current()) commitMask(stroke.ctx);
}

function paintMaskGuide(viewport, ctx) {
  const at = viewport.hover;
  if (mode !== "mask-polygon") {
    if (!at) return;
    ctx.beginPath();
    ctx.arc(at.x, at.y, $("mask-size").valueAsNumber * viewport.transform().scale / 2, 0, Math.PI * 2);
    ctx.strokeStyle = mode === "mask-erase" ? "#ffcb83" : "#a9eded";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    return;
  }
  const vertices = polygon.map(point => viewport.project(point.x + .5, point.y + .5));
  if (!vertices.length) return;
  ctx.strokeStyle = "#ffcb83";
  ctx.fillStyle = "#ffcb83";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(vertices[0].x, vertices[0].y);
  for (const point of vertices.slice(1)) ctx.lineTo(point.x, point.y);
  ctx.stroke();
  if (at) {
    ctx.beginPath();
    ctx.moveTo(vertices.at(-1).x, vertices.at(-1).y);
    ctx.lineTo(at.x, at.y);
    ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  for (const [i, point] of vertices.entries()) {
    ctx.beginPath();
    ctx.arc(point.x, point.y, i ? 3 : 5, 0, Math.PI * 2);
    ctx.fill();
  }
}

function closeMaskPolygon() {
  if (mode !== "mask-polygon" || polygon.length < 3 || busy) return;
  const ctx = editableMask(current());
  if ($("mask-polygon-operation").value === "erase") ctx.globalCompositeOperation = "destination-out";
  ctx.beginPath();
  ctx.moveTo(polygon[0].x + .5, polygon[0].y + .5);
  for (const point of polygon.slice(1)) ctx.lineTo(point.x + .5, point.y + .5);
  ctx.closePath();
  ctx.fill("evenodd");
  polygon = [];
  commitMask(ctx);
  updateMaskControls();
  target.draw();
}

function editImage(change) {
  const item = current();
  if (!history.has(item)) history.set(item, []);
  history.get(item).push({ bbox: item.bbox, points: item.points, mask: item.mask });
  Object.assign(item, change);
}

function selectPoint(point) {
  selected = point.id;
  clearMode("point");
  render();
  message("Selected point #" + point.id + ".");
}

function drawBox(start, end) {
  const item = current();
  const bounds = [0, 0, item.width, item.height];
  if (!core.inside(start.x, start.y, bounds)) {
    message("Start drawing the box inside the image.", true);
    return;
  }
  const capped = { x: Math.min(item.width - 1, Math.max(0, end.x)),
    y: Math.min(item.height - 1, Math.max(0, end.y)) };
  boxDraft = core.ordered(start, capped);
  mode = "move-box";
  render();
  message("Drag the edges or corners to adjust the box, then click Confirm.");
}

function confirmBox() {
  if (!boxDraft || target.drag || busy) return;
  const item = current();
  editImage({ bbox: boxDraft });
  clearMode();
  render();
  message(core.outsidePoints(item).length ? "Bounding box updated. Review the points marked as outside the box." :
    "Bounding box confirmed. Choose an annotation mode in the sidebar.");
}

function cancelBox() {
  boxDraft = null;
  boxEdge = "";
  mode = "box";
  render();
  message("Box canceled. Drag to draw a new bounding box.");
}

function adjustedBox(item, [x, y, w, h], edge, dx, dy) {
  if (!edge) return [clamp(x + dx, 0, item.width - w), clamp(y + dy, 0, item.height - h), w, h];
  const right = x + w;
  const bottom = y + h;
  const sides = edge.split("-");
  const left = sides.includes("left") ? clamp(x + dx, 0, right - 1) : x;
  const top = sides.includes("top") ? clamp(y + dy, 0, bottom - 1) : y;
  const newRight = sides.includes("right") ? clamp(right + dx, x + 1, item.width) : right;
  const newBottom = sides.includes("bottom") ? clamp(bottom + dy, y + 1, item.height) : bottom;
  return [left, top, newRight - left, newBottom - top];
}

function nudgeBox(edge, dx, dy) {
  const bbox = adjustedBox(current(), boxDraft, edge, dx, dy);
  if (bbox.every((value, index) => value === boxDraft[index])) return;
  boxDraft = bbox;
  render();
}

function clickTarget(point, at) {
  const item = current();
  if (mode === "mask-polygon") {
    if (!core.inside(point.x, point.y, [0, 0, item.width, item.height])) return;
    if (polygon.length) {
      const first = target.project(polygon[0].x + .5, polygon[0].y + .5);
      if (polygon.length >= 3 && Math.hypot(at.x - first.x, at.y - first.y) <= 8) {
        closeMaskPolygon();
        return;
      }
      if (polygon.some(vertex => vertex.x === point.x && vertex.y === point.y)) return;
    }
    polygon.push(point);
    updateMaskControls();
    return;
  }
  if (mode === "box") return;
  if (mode === "move-box") {
    message("Drag inside the box to move it, or drag an edge or corner to resize it.");
    return;
  }
  if (!isPointMode()) return;
  if (mode === "edit-ref") {
    message("Select a new position on the 3D reference surface.", true);
    return;
  }
  if (mode !== "edit-target" && !pending) {
    const hit = target.hit(item.points, at);
    if (hit) {
      selectPoint(hit);
      return;
    }
  }
  if (!core.inside(point.x, point.y, item.bbox)) {
    message(item.bbox ? "Select a pixel inside the bounding box." : "Draw a bounding box first.", true);
    return;
  }
  if (mode === "edit-target") {
    editImage({ points: item.points.map(p => p.id === selected ? { ...p, ...point } : p) });
    clearMode("point");
    render();
    message("Updated the image position of point #" + selected + ".");
    return;
  }
  selected = null;
  pending = point;
  render();
  message("Image point selected. Click the corresponding surface on the 3D model.");
}

function pairReference(match, at) {
  if (busy || !isPointMode()) return;
  const item = current();
  if (!item || (!pending && mode !== "edit-ref")) {
    const hit = meshReference.hitMarker(at);
    if (hit) selectPoint(hit);
    else message("Select a pixel in the character image first.", true);
    return;
  }
  if (!match) {
    message("Click a visible part of the 3D body surface.", true);
    return;
  }
  if (mode === "edit-ref") {
    editImage({ points: item.points.map(p => p.id === selected ? { ...p, ...match } : p) });
    message("Updated the 3D surface position of point #" + selected + ".");
  } else {
    const id = item.points.reduce((max, p) => Math.max(max, p.id), 0) + 1;
    editImage({ points: [...item.points, { id, ...pending, ...match }] });
    selected = id;
    message("Added point #" + id + ".");
  }
  clearMode("point");
  render();
}

const target = new TargetViewport();
const meshReference = new MeshViewport($("mesh-reference"), $("mesh-drawing"), {
  pick: pairReference,
  points: () => (current()?.points ?? []).map(point => ({ point, selected: point.id === selected })),
  orbit: angle => { $("angle").value = angle; },
  status: text => message(text, true)
});
$("reference-in").onclick = () => meshReference.zoomBy(1.3);
$("reference-out").onclick = () => meshReference.zoomBy(1 / 1.3);
$("reference-fit").onclick = () => meshReference.fit();

function renderFocus(parts, active) {
  const group = $("parts");
  const names = parts.map(part => part.name).sort((a, b) =>
    (focusOrder.get(a) ?? focusOrder.size) - (focusOrder.get(b) ?? focusOrder.size));
  if (group.children.length !== names.length || names.some((name, i) => group.children[i].value !== name)) {
    group.replaceChildren(...names.map(name => {
      const button = document.createElement("button");
      button.type = "button";
      button.value = name;
      button.textContent = focusLabels.get(name) ?? name;
      return button;
    }));
  }
  for (const button of group.children) {
    button.disabled = busy;
    button.setAttribute("aria-pressed", button.value === active);
  }
}

function renderImages() {
  const total = state.images.length;
  const completed = state.images.filter(item => item.bbox && item.mask && item.points.length).length;
  const progress = $("annotation-progress");
  progress.max = total || 1;
  progress.value = completed;
  const percentage = total && completed === total ? 100 : Math.min(99, Math.round(progress.position * 100));
  setText("annotation-progress-label", "Completion: " + percentage + "%");
  setText("image-count", total);
  const list = $("image-list");
  const scrollTop = list.scrollTop;
  const previousSelection = list.querySelector('[aria-pressed="true"]')?.title;
  const rows = state.images.map((item, index) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.className = "image-choice";
    button.setAttribute("aria-pressed", index === state.active);
    button.disabled = busy;
    button.title = item.name;
    const thumb = document.createElement("img");
    thumb.src = item.data;
    thumb.alt = "";
    const caption = document.createElement("span");
    const name = document.createElement("strong");
    name.textContent = item.name;
    const counts = document.createElement("small");
    const pointCount = item.points.length;
    counts.textContent = pointCount + (pointCount === 1 ? " point" : " points") + " · " +
      (item.mask ? "Mask present" : "No mask");
    counts.title = counts.textContent;
    if (!item.mask) counts.className = "missing";
    caption.append(name, counts);
    button.append(thumb, caption);
    button.onclick = () => {
      if (state.active === index) return;
      state.active = index;
      selected = null;
      clearMode();
      render();
      message("Image changed. Choose an annotation mode in the sidebar.");
    };
    li.append(button);
    return li;
  });
  list.replaceChildren(...rows);
  list.scrollTop = scrollTop;
  const selectedRow = rows[state.active];
  if (selectedRow && current().name !== previousSelection) {
    const row = selectedRow.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    list.scrollTop += Math.min(0, row.top - viewport.top) + Math.max(0, row.bottom - viewport.bottom);
  }
}

function renderPoints(item) {
  const points = item?.points ?? [];
  setText("point-count", points.length);
  const outside = item ? core.outsidePoints(item) : [];
  $("outside-list").hidden = !outside.length;
  setText("outside-list", outside.length ? "Points outside the bounding box · " + outside.map(p => "#" + p.id).join(", ") : "");
  const rows = points.map(p => {
    const row = document.createElement("tr");
    row.classList.toggle("current", p.id === selected);
    const button = document.createElement("button");
    button.textContent = "#" + p.id;
    button.setAttribute("aria-label", "Select correspondence " + p.id);
    button.setAttribute("aria-pressed", p.id === selected);
    button.disabled = busy || !isPointMode();
    button.onclick = () => selectPoint(p);
    row.insertCell().append(button);
    const cells = [p.x + ", " + p.y, "3D surface", p.I,
      p.U.toFixed(6), p.V.toFixed(6), core.inside(p.x, p.y, item.bbox) ? "Inside box" : "Outside box"];
    for (const value of cells) row.insertCell().textContent = value;
    return row;
  });
  if (!rows.length) {
    const row = document.createElement("tr");
    const cell = row.insertCell();
    cell.colSpan = 7;
    cell.className = "muted";
    cell.textContent = "No correspondences yet";
    rows.push(row);
  }
  $("points-list").replaceChildren(...rows);
}

function updateMaskControls() {
  const editing = maskModes.includes(mode);
  $("mask-editor").hidden = !editing;
  for (const id of maskModes) {
    $(id).disabled = busy || !editing;
    $(id).setAttribute("aria-pressed", mode === id);
  }
  $("mask-size-controls").hidden = !brushModes.has(mode);
  $("mask-polygon-controls").hidden = mode !== "mask-polygon";
  $("mask-grayscale-controls").hidden = mode !== "mask-grayscale";
  $("mask-generate").disabled = busy || mode !== "mask-grayscale";
  $("mask-close").disabled = busy || polygon.length < 3;
  $("undo").disabled = busy || !(polygon.length || history.get(current())?.length);
}

function render() {
  const item = current();
  const mesh = state.pack.mesh;
  meshReference.setMesh(mesh, state.view);
  renderFocus(mesh.parts, state.view);
  $("angle").replaceChildren(...[...angleLabels].map(([value, label]) =>
    new Option(label, value, false, value === meshReference.angle)));
  $("angle").lastElementChild.disabled = true;
  const packName = state.pack.source.name;
  setText("pack-name", packLabels.get(packName) ?? packName);
  $("test-label").hidden = state.pack.source.kind !== "synthetic";
  $("target-empty").hidden = Boolean(item);
  setText("image-info", item ? item.name + " · " + item.width + " × " + item.height : "No image folder open");
  const box = mode === "move-box" ? boxDraft : mode === "box" ? null : item?.bbox;
  setText("frame-info", box ? (mode === "move-box" ? "Pending confirmation" : "Bounding box") + " · (" + box[0] + ", " + box[1] + ") · " +
    box[2] + " × " + box[3] : "No bounding box");
  const targetHints = { idle: "Choose a mode in the sidebar · Scroll to zoom", point: "Click the image, then the 3D model",
    box: "Drag to draw a bounding box", "move-box": "Drag edges or corners · Use arrow keys to fine-tune",
    "mask-brush": "Drag to paint · Ctrl + scroll to resize · Right-drag to pan",
    "mask-erase": "Drag to erase · Ctrl + scroll to resize · Right-drag to pan",
    "mask-polygon": "Click to add vertices · Click the first vertex or press Enter to close",
    "mask-grayscale": "Scroll to zoom · Right-drag to pan" };
  setText("target-mode", targetHints[mode] ?? "Scroll to zoom · Right-drag to pan");
  setText("save-project", (hasUnsavedAnnotations() ? "*" : "") + "Save Progress as JSON");
  $("save-project").title = progressFile?.name ?? "";
  const toggles = {
    "open-image-folder": true,
    "open-project": true, "save-project": Boolean(item),
    "show-mask": Boolean(item?.mask) || maskModes.includes(mode),
    "draw-box": Boolean(item), "mark-mask": Boolean(item), "mark-points": Boolean(item?.bbox),
    "confirm-box": Boolean(boxDraft), "cancel-box": Boolean(boxDraft),
    "angle": true, "edit-target": isPointMode() && Boolean(selectedPoint()),
    "edit-ref": isPointMode() && Boolean(selectedPoint()), "delete-point": isPointMode() && Boolean(selectedPoint()),
    "target-in": Boolean(item),
    "target-out": Boolean(item), "target-fit": Boolean(item)
  };
  for (const [id, enabled] of Object.entries(toggles)) $(id).disabled = busy || !enabled;
  $("draw-box").setAttribute("aria-pressed", mode === "box" || mode === "move-box");
  $("mark-mask").setAttribute("aria-pressed", maskModes.includes(mode));
  $("mark-points").setAttribute("aria-pressed", isPointMode());
  target.canvas.classList.toggle("moving-box", mode === "move-box");
  renderBoxSelection();
  updateMaskControls();
  $("edit-target").setAttribute("aria-pressed", mode === "edit-target");
  $("edit-ref").setAttribute("aria-pressed", mode === "edit-ref");
  renderImages();
  renderPoints(item);
  target.setImage(item ? media.get(item.data) : null);
  target.draw();
  meshReference.draw();
}

function decodeImage(data) {
  const image = new Image();
  image.src = data;
  return image.decode().then(() => image);
}

async function loadMedia(images) {
  const next = new Map();
  await Promise.all(images.map(async desc => {
    const image = media.get(desc.data) ?? await decodeImage(desc.data);
    core.requireThat(image.naturalWidth === desc.width && image.naturalHeight === desc.height,
      "The image dimensions differ from the recorded dimensions.");
    next.set(desc.data, image);
  }));
  media.clear();
  for (const [key, value] of next) media.set(key, value);
}

async function makeItem(name, data) {
  const image = await decodeImage(data);
  core.requireThat(image.naturalWidth > 0 && image.naturalHeight > 0, "Could not read the image dimensions.");
  return { name, data, width: image.naturalWidth, height: image.naturalHeight,
    example: data === DENSEPOSE_DEMO.character, bbox: null, mask: null, points: [] };
}

const imageTypes = new Map([["png", "png"], ["jpg", "jpeg"], ["jpeg", "jpeg"], ["webp", "webp"]]);

function folderImage(name, getFile) {
  const type = imageTypes.get(name.match(/\.([^./]+)$/)?.[1].toLowerCase());
  if (!type) return null;
  core.requireThat(core.isImagePath(name), "The folder contains an invalid image path.");
  return { name, getFile, type };
}

function folderInputImages(files) {
  const images = [];
  for (const file of files) {
    const pieces = file.webkitRelativePath.split("/");
    if (pieces.length !== 2 || file.name.startsWith(".")) continue;
    const image = folderImage(file.name, () => file);
    if (image) images.push(image);
  }
  return images;
}

async function localFolderImages(directory) {
  const images = [];
  for await (const entry of directory.values()) {
    if (entry.kind !== "file" || entry.name.startsWith(".")) continue;
    const image = folderImage(entry.name, () => entry.getFile());
    if (image) images.push(image);
  }
  return images;
}

function readData(file, type) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(reader.result.replace(/^data:[^,]+,/, "data:image/" + type + ";base64,"));
    reader.readAsDataURL(file);
  });
}

async function perform(action) {
  if (busy) return;
  busy = true;
  if (state) render();
  try { await action(); }
  catch (error) { message(error.message, true); }
  finally {
    busy = false;
    if (state) render();
  }
}

function bindFile(button, input, handle) {
  $(button).onclick = () => $(input).click();
  $(input).onchange = event => {
    const files = [...event.target.files];
    event.target.value = "";
    if (files.length) perform(() => handle(files));
  };
}

function bindFolder(button, input, handle) {
  bindFile(button, input, files => handle(folderInputImages(files), files[0].webkitRelativePath.split("/")[0]));
  $(button).onclick = () => {
    if (busy) return;
    if (typeof window.showDirectoryPicker !== "function") {
      $(input).click();
      return;
    }
    perform(async () => {
      let directory;
      try {
        directory = await window.showDirectoryPicker({ mode: "read" });
      } catch (error) {
        if (error.name === "AbortError") return;
        if (error.name === "SecurityError") {
          throw new Error("Could not open the local folder picker. Open the page using the local start script and try again.");
        }
        throw error;
      }
      await handle(await localFolderImages(directory), directory.name);
    });
  };
}

function download(name, contents) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(contents)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function setView(part, angle) {
  state.view = part;
  if (angle !== meshReference.angle) meshReference.preset(angle);
  render();
}

function setMode(next, text) {
  if (mode === next || (next === "box" && mode === "move-box")) return;
  clearMode(next);
  if (!isPointMode()) selected = null;
  render();
  message(text);
}

async function addItems(items) {
  const images = [...state.images, ...items];
  core.requireThat(new Set(images.map(i => i.name)).size === images.length,
    "Duplicate relative image paths. Rename the conflicting images and try again.");
  await loadMedia(images);
  state.images = images;
  state.active = images.length - items.length;
  selected = null;
  clearMode();
  const count = items.length;
  message("Opened " + count + (count === 1 ? " image." : " images.") + " Draw a bounding box to begin.");
}

bindFolder("open-image-folder", "image-folder", async (images, folderName) => {
  core.requireThat(images.length, "No PNG, JPEG, or WebP images found at the top level of the selected folder.");
  images.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  await addItems(await Promise.all(images.map(async ({ name, getFile, type }) =>
    makeItem(name, await readData(await getFile(), type)))));
  imageFolderName ||= folderName;
});

bindFile("open-project", "project-file", async ([file]) => {
  const project = core.parseProject(JSON.parse(await file.text()));
  const opened = new Map(state.images.map(image => [image.name, image]));
  const matched = new Set();
  const pairs = project.images.map(saved => {
    const image = opened.get(saved.name) ?? opened.get(saved.name.split("/").at(-1));
    if (image && !matched.has(image.name)) {
      matched.add(image.name);
      return { saved, image };
    }
    return { saved };
  });
  const missing = pairs.filter(({ image }) => !image).map(({ saved }) => saved.name);
  core.requireThat(!missing.length, "These filenames in the progress JSON do not match any currently open image:\n" + missing.join("\n"));
  const loaded = new Map(await Promise.all(pairs.map(async ({ saved, image }) => {
    core.requireThat(image.width === saved.width && image.height === saved.height,
      saved.name + " has different dimensions from those recorded in the progress JSON.");
    const digest = saved.sha256 ?? await core.imageDigest(saved.data);
    core.requireThat(await core.imageDigest(image.data) === digest,
      saved.name + " does not match the original image recorded in the progress JSON.");
    return [image.name, { ...image, bbox: saved.bbox, mask: saved.mask,
      points: saved.points, example: image.example || saved.example }];
  })));
  if (state.images.some(image => !loaded.has(image.name) && image.points.length)) {
    const fields = ["vertices", "triangles", "chart", "uv"];
    core.requireThat(fields.every(key =>
      JSON.stringify(state.pack.source[key]) === JSON.stringify(project.pack.source[key])),
    "Correspondences on other open images use a different 3D reference model.");
  }
  state.images = state.images.map(image => loaded.get(image.name) ?? image);
  if (project.active >= 0) {
    state.active = state.images.findIndex(image => image.name === pairs[project.active].image.name);
  }
  state.pack = project.pack;
  state.view = project.view;
  progressFile = null;
  setSavedAnnotations([...loaded.values()]);
  history.clear();
  selected = null;
  clearMode();
  target.reset();
  if (project.camera) {
    meshReference.setMesh(project.pack.mesh, project.view);
    meshReference.restore(project.camera);
  }
  message("Annotation progress loaded · " + file.name);
});

async function writeProgress(file, project) {
  const stream = await file.createWritable();
  try {
    await stream.write(JSON.stringify(project));
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
}

$("save-project").onclick = () => perform(async () => {
  const name = (imageFolderName || "densepose-project") + ".json";
  let file = progressFile;
  if (!file && location.protocol !== "file:" && typeof window.showSaveFilePicker === "function") {
    try {
      file = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: "Annotation progress JSON", accept: { "application/json": [".json"] } }]
      });
    } catch (error) {
      if (error.name === "AbortError") return;
      throw error;
    }
  }

  const project = await core.projectSnapshot(state, meshReference.camera());
  if (file) {
    try {
      await writeProgress(file, project);
    } catch (error) {
      if (error.name === "NotFoundError" || error.name === "NotAllowedError") progressFile = null;
      throw error;
    }
    progressFile = file;
    message("Progress saved · " + file.name);
  } else {
    download(name, project);
    message("Progress JSON downloaded.");
  }
  setSavedAnnotations(project.images);
});
$("show-mask").onchange = () => target.draw();
const maskHints = {
  "mask-brush": "Click and drag on the image to add to the mask.",
  "mask-erase": "Click and drag on the image to erase from the mask.",
  "mask-polygon": "Click along the outline to add vertices. Click the first vertex, press Enter, or choose Close Polygon to apply.",
  "mask-grayscale": "Set a threshold and choose which pixels count as foreground. Generate Mask replaces the current mask."
};
for (const id of maskModes) {
  $(id).onclick = () => {
    lastMaskTool = id;
    $("show-mask").checked = true;
    if (mode === id) target.draw();
    else setMode(id, maskHints[id]);
  };
}
$("mark-mask").onclick = () => {
  if (maskModes.includes(mode)) return;
  $("show-mask").checked = true;
  setMode(lastMaskTool, maskHints[lastMaskTool]);
};
function updateMaskSize() {
  const size = $("mask-size");
  $("mask-size-value").value = size.value;
  if (maskStroke) maskStroke.ctx.lineWidth = size.valueAsNumber;
  target.draw();
}

$("mask-size").oninput = updateMaskSize;
$("mask-close").onclick = closeMaskPolygon;
$("mask-grayscale-controls").onsubmit = event => {
  event.preventDefault();
  if (mode === "mask-grayscale") perform(generateGrayscaleMask);
};
$("parts").onclick = event => {
  const button = event.target.closest("button");
  if (button) setView(button.value, $("angle").value);
};
$("angle").onchange = () => setView(state.view, $("angle").value);
$("draw-box").onclick = () => setMode("box", "Drag a bounding box around one person in the image.");
$("mark-points").onclick = () => setMode("point", "Click a pixel inside the bounding box, then click the corresponding surface on the 3D model.");
$("confirm-box").onclick = confirmBox;
$("cancel-box").onclick = cancelBox;
for (const button of edgeButtons) {
  button.onclick = () => selectBoxEdge(button.dataset.boxEdge);
}
$("edit-target").onclick = () => setMode("edit-target", "Select a new image position inside the bounding box.");
$("edit-ref").onclick = () => setMode("edit-ref", "Choose a view, then click a new position on the reference surface.");
$("delete-point").onclick = () => {
  const id = selected;
  editImage({ points: current().points.filter(p => p.id !== id) });
  selected = null;
  clearMode("point");
  render();
  message("Deleted point #" + id + ".");
};
$("undo").onclick = () => {
  if (polygon.length) {
    polygon.pop();
    updateMaskControls();
    target.draw();
    message("Removed the last polygon vertex.");
    return;
  }
  Object.assign(current(), history.get(current()).pop());
  if (!selectedPoint()) selected = null;
  if (maskModes.includes(mode)) maskStroke = null;
  else clearMode(isPointMode() && current().bbox ? "point" : "idle");
  render();
  message("Undid the last edit to this image.");
};
const directions = new Map([
  ["ArrowLeft", [-1, 0]], ["ArrowRight", [1, 0]], ["ArrowUp", [0, -1]], ["ArrowDown", [0, 1]]
]);
document.addEventListener("keydown", event => {
  if (!state || busy) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z" && !$("undo").disabled) {
    event.preventDefault();
    $("undo").click();
  } else if (event.key === "Escape") {
    if (mode === "move-box") {
      cancelBox();
      return;
    }
    clearMode(isPointMode() ? "point" : "idle");
    render();
    message("Current action canceled.");
  } else if (mode === "mask-polygon" && event.key === "Enter" && polygon.length >= 3 &&
      !event.target.matches("input, select, textarea, [contenteditable]")) {
    event.preventDefault();
    closeMaskPolygon();
  } else if (mode === "move-box" && !target.drag && directions.has(event.key) &&
      !event.metaKey && !event.ctrlKey && !event.altKey &&
      !event.target.matches("input, select, textarea, [contenteditable]")) {
    event.preventDefault();
    const [dx, dy] = directions.get(event.key);
    const step = event.shiftKey ? 10 : 1;
    nudgeBox(boxEdge, dx * step, dy * step);
  }
});

perform(() => {
  let pack;
  let loadError = typeof DENSEPOSE_LOCAL_MESH_ERROR === "undefined" ? "" : DENSEPOSE_LOCAL_MESH_ERROR;
  if (typeof DENSEPOSE_LOCAL_MESH !== "undefined") {
    try { pack = core.parsePack(DENSEPOSE_LOCAL_MESH); }
    catch (error) { loadError = error.message; }
  }
  pack ??= core.parsePack(makeDemoMesh());
  state = { pack, images: [], active: -1, view: core.initialView(pack) };
  if (loadError) message("Could not load the official SMPL reference. Showing the synthetic test model.\n" + loadError, true);
});
