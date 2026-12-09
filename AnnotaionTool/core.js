"use strict";

const DensePoseCore = (() => {
  const MESH = "densepose-mesh-v1";
  const PROJECT = "densepose-project-v2";
  const EMBEDDED_PROJECT = "densepose-project-v1";
  const ATLAS = "facebookresearch/DensePose/UV_Processed.mat";
  const ATLAS_SHA256 = "ef109a96e57ddadd67b567ac591ec0bfe728c8a567f29927fc85500eb3cd374b";
  const SIZE = 256;
  const inside = (x, y, box) => Boolean(box && x >= box[0] && y >= box[1] &&
    x < box[0] + box[2] && y < box[1] + box[3]);
  const pixel = (x, y) => ({ x: Math.floor(x), y: Math.floor(y) });
  const imageData = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
  const dimension = value => Number.isSafeInteger(value) && value > 0;
  const unit = value => Number.isFinite(value) && value >= 0 && value <= 1;
  const ordered = (a, b) => [
    Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(a.x - b.x) + 1, Math.abs(a.y - b.y) + 1
  ];

  function requireThat(condition, message) {
    if (!condition) throw new Error(message);
  }

  function decodeBase64(value, length) {
    requireThat(typeof value === "string" && value.length === 4 * Math.ceil(length / 3),
      "The binary data length does not match the recorded dimensions.");
    const decoded = atob(value);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
    requireThat(bytes.length === length, "The binary data length does not match the recorded dimensions.");
    return bytes;
  }

  function encodeBase64(bytes) {
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 16384) {
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
    }
    return btoa(chunks.join(""));
  }

  function parsePack(source) {
    requireThat(source?.format === MESH, "Only 3D reference packs (densepose-mesh-v1) are supported.");
    requireThat(typeof source.name === "string" &&
      source.name.trim() && ["synthetic", "official"].includes(source.kind), "Invalid reference pack format.");
    if (source.kind === "official") {
      requireThat(source.atlas?.source === ATLAS && source.atlas?.sha256 === ATLAS_SHA256,
        "The official reference pack must declare a supported atlas version and SHA-256 checksum.");
    }
    const { vertices, triangles, chart, uv, parts } = source;
    requireThat(Array.isArray(vertices) && vertices.length % 3 === 0 && vertices.length >= 9 &&
      vertices.every(v => Number.isFinite(v) && Math.abs(v) <= 10000) &&
      Array.isArray(chart) && chart.length > 0 && chart.length <= 100000 &&
      chart.every(i => Number.isInteger(i) && i >= 0 && i <= 24) &&
      Array.isArray(triangles) && triangles.length === chart.length * 3 &&
      triangles.every(i => Number.isInteger(i) && i >= 0 && i < vertices.length / 3) &&
      Array.isArray(uv) && uv.length === chart.length * 6 && uv.every(unit), "The 3D reference pack contains an invalid mesh or atlas.");
    const usedCharts = new Set(chart);
    requireThat(Array.isArray(parts) && parts.length && parts.every(part =>
      typeof part?.name === "string" && part.name.trim() && Array.isArray(part.charts) &&
      part.charts.length && part.charts.every(i => Number.isInteger(i) && i > 0 && usedCharts.has(i))) &&
      new Set(parts.map(part => part.name)).size === parts.length, "The 3D reference pack contains invalid body part definitions.");
    const upgraded = expandLimbFocus(source);
    return { source: upgraded, mesh: { vertices: Float32Array.from(vertices), triangles: Uint32Array.from(triangles),
      chart: Uint8Array.from(chart), uv: Float64Array.from(uv), parts: upgraded.parts } };
  }

  function expandLimbFocus(source) {
    const groups = {
      "手臂及手": [["左手臂", [15, 17, 19, 21]], ["右手臂", [16, 18, 20, 22]], ["左手", [4]], ["右手", [3]]],
      "腿及脚": [["左腿", [8, 10, 12, 14]], ["右腿", [7, 9, 11, 13]], ["左脚", [5]], ["右脚", [6]]]
    };
    // Older built-in demos used the opposite arm and foot chart labels.
    if (source.kind === "synthetic" && source.name === "合成 3D 人体") {
      groups["手臂及手"][0][1] = [16, 20];
      groups["手臂及手"][1][1] = [15, 19];
      groups["腿及脚"][2][1] = [6];
      groups["腿及脚"][3][1] = [5];
    }
    const existing = new Set(source.parts.map(part => part.name));
    const parts = source.parts.flatMap(part => {
      const group = groups[part.name];
      if (!Array.isArray(group)) return [part];
      const limbs = group.map(([name, ids]) => ({ name, charts: ids.filter(id => part.charts.includes(id)) }))
        .filter(limb => limb.charts.length);
      return limbs.length ? limbs.filter(limb => !existing.has(limb.name)) : [part];
    });
    return { ...source, parts };
  }

  function surface(mesh, face, bary) {
    if (!Number.isInteger(face) || !mesh.chart[face] || !Array.isArray(bary) || bary.length !== 3 ||
        !bary.every(unit) || Math.abs(bary[0] + bary[1] + bary[2] - 1) > 1e-8) return null;
    const [a, b, c] = bary;
    const offset = face * 6;
    const uv = mesh.uv;
    const bound = v => Math.max(0, Math.min(1, v));
    return { face, bary, I: mesh.chart[face],
      U: bound(a * uv[offset] + b * uv[offset + 2] + c * uv[offset + 4]),
      V: bound(a * uv[offset + 1] + b * uv[offset + 3] + c * uv[offset + 5]) };
  }

  const initialView = pack => pack.mesh.parts[0].name;

  function validBox(box, width, height) {
    return Array.isArray(box) && box.length === 4 && box.every(Number.isSafeInteger)
      && box[0] >= 0 && box[1] >= 0 && box[2] > 0 && box[3] > 0
      && box[0] + box[2] <= width && box[1] + box[3] <= height;
  }

  function isImagePath(name) {
    return typeof name === "string" && !/[\\\0]/.test(name) && !/^[A-Za-z]:/.test(name) &&
      name.split("/").every(segment => segment && segment !== "." && segment !== "..");
  }

  function validateItem(item, mesh, embedded) {
    const name = embedded ? item?.name : item?.file_name;
    requireThat(isImagePath(name) &&
      dimension(item.width) && dimension(item.height) && typeof item.example === "boolean" &&
      (embedded ? typeof item.data === "string" && imageData.test(item.data) :
        typeof item.sha256 === "string" && /^[0-9a-f]{64}$/.test(item.sha256)) &&
      (item.bbox === null || validBox(item.bbox, item.width, item.height)) &&
      Array.isArray(item.points) && (item.bbox || !item.points.length), "The project contains an invalid image or bounding box.");
    if (item.mask !== null) {
      const size = item.width * item.height;
      const bits = decodeBase64(item.mask, Math.ceil(size / 8));
      requireThat((!(size % 8) || (bits.at(-1) >> (size % 8)) === 0) && bits.some(Boolean),
        "The project contains an invalid mask.");
    }
    const ids = new Set();
    const points = item.points.map(p => {
      const ref = p && surface(mesh, p.face, p.bary);
      requireThat(ref && dimension(p.id) && !ids.has(p.id) &&
        Number.isInteger(p.x) && Number.isInteger(p.y) &&
        inside(p.x, p.y, [0, 0, item.width, item.height]) &&
        ["I", "U", "V"].every(key => p[key] === ref[key]), "The project contains invalid correspondences or correspondences that do not match its reference pack.");
      ids.add(p.id);
      return { id: p.id, x: p.x, y: p.y, ...ref };
    });
    const { width, height, data, sha256, bbox, mask, example } = item;
    return { name, width, height, bbox, mask, example, points, ...(embedded ? { data } : { sha256 }) };
  }

  // SHA-256 for LAN pages served over HTTP, where Web Crypto is unavailable.
  const sha256Constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function sha256Hex(bytes) {
    const hash = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]);
    const words = new Uint32Array(64);
    const rotate = (word, shift) => (word >>> shift) | (word << (32 - shift));
    function compress(view, offset) {
      for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4);
      for (let i = 16; i < 64; i++) {
        const x = words[i - 15], y = words[i - 2];
        const low = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
        const high = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
        words[i] = words[i - 16] + low + words[i - 7] + high;
      }
      let [a, b, c, d, e, f, g, h] = hash;
      for (let i = 0; i < 64; i++) {
        const majority = (a & b) ^ (a & c) ^ (b & c);
        const choose = (e & f) ^ (~e & g);
        const t1 = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + choose + sha256Constants[i] + words[i];
        const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + majority;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      hash[0] += a; hash[1] += b; hash[2] += c; hash[3] += d;
      hash[4] += e; hash[5] += f; hash[6] += g; hash[7] += h;
    }
    const original = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = bytes.length - bytes.length % 64;
    for (let offset = 0; offset < end; offset += 64) compress(original, offset);
    const remainder = bytes.length - end;
    const tail = new Uint8Array(remainder < 56 ? 64 : 128);
    tail.set(bytes.subarray(end));
    tail[remainder] = 0x80;
    const padded = new DataView(tail.buffer);
    padded.setUint32(tail.length - 8, Math.floor(bytes.length / 0x20000000));
    padded.setUint32(tail.length - 4, bytes.length * 8);
    for (let offset = 0; offset < tail.length; offset += 64) compress(padded, offset);
    return Array.from(hash, word => word.toString(16).padStart(8, "0")).join("");
  }

  async function imageDigest(data) {
    const payload = atob(data.slice(data.indexOf(",") + 1));
    const bytes = new Uint8Array(payload.length);
    for (let i = 0; i < payload.length; i++) bytes[i] = payload.charCodeAt(i);
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return sha256Hex(bytes);
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
    return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  }

  async function projectSnapshot(state, camera) {
    const { pack, active, view } = state;
    const images = await Promise.all(state.images.map(async ({ name, width, height, data, bbox, mask, example, points }) =>
      ({ file_name: name, width, height, sha256: await imageDigest(data), bbox, mask, example, points })));
    return { format: PROJECT, pack: pack.source, images,
      active, view, camera };
  }

  function parseProject(source) {
    requireThat([PROJECT, EMBEDDED_PROJECT].includes(source?.format) && Array.isArray(source.images), "Invalid project file format.");
    const pack = parsePack(source.pack);
    const images = source.images.map(item => validateItem(item, pack.mesh, source.format === EMBEDDED_PROJECT));
    requireThat(new Set(images.map(item => item.name)).size === images.length &&
      Number.isInteger(source.active) && (images.length ?
        source.active >= 0 && source.active < images.length : source.active === -1) &&
      source.pack.parts.some(part => part.name === source.view),
    "The project contains duplicate image names or an invalid active image or view.");
    const camera = source.camera;
    if (camera !== undefined) {
      requireThat(camera && typeof camera.angle === "string" &&
        Number.isFinite(camera.yaw) && Math.abs(camera.yaw) <= 2 * Math.PI &&
        Number.isFinite(camera.pitch) && Math.abs(camera.pitch) <= 1.55 &&
        Number.isFinite(camera.zoom) && camera.zoom >= .3 && camera.zoom <= 20 &&
        Number.isFinite(camera.pan?.x) && Number.isFinite(camera.pan?.y), "The project contains an invalid 3D camera.");
    }
    if (!pack.mesh.parts.some(part => part.name === source.view)) {
      const reframed = camera && { ...camera, zoom: 1, pan: { x: 0, y: 0 } };
      return { pack, images, active: source.active, view: initialView(pack), camera: reframed };
    }
    return { pack, images, active: source.active, view: source.view, camera };
  }

  function maskContains(bits, index) {
    return (bits[index >> 3] >> (index & 7)) & 1;
  }

  function packMask(rgba, isForeground) {
    const bits = new Uint8Array(Math.ceil(rgba.length / 32));
    for (let i = 0; i < rgba.length; i += 4) {
      if (isForeground(i)) bits[i >> 5] |= 1 << ((i >> 2) & 7);
    }
    return bits.some(Boolean) ? encodeBase64(bits) : null;
  }

  function maskFromAlpha(rgba) {
    return packMask(rgba, i => rgba[i + 3] >= 128);
  }

  function maskFromGrayscale(rgba, threshold, above) {
    return packMask(rgba, i => {
      if (!rgba[i + 3]) return false;
      const gray = Math.round((299 * rgba[i] + 587 * rgba[i + 1] + 114 * rgba[i + 2]) / 1000);
      return above ? gray > threshold : gray < threshold;
    });
  }

  function cropMask(item) {
    const { bbox: [x0, y0, w, h], width, height, mask } = item;
    const bits = decodeBase64(mask, Math.ceil(width * height / 8));
    const target = new Uint8Array(SIZE * SIZE);
    let area = 0;
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) area += maskContains(bits, y * width + x);
    }
    for (let y = 0; y < SIZE; y++) {
      const row = (y0 + Math.floor((y + 0.5) * h / SIZE)) * width;
      for (let x = 0; x < SIZE; x++) {
        const source = row + x0 + Math.floor((x + 0.5) * w / SIZE);
        target[y * SIZE + x] = maskContains(bits, source);
      }
    }
    return { mask: target, area };
  }

  function encodeCocoMask(mask) {
    const runs = [];
    let last = 0;
    let length = 0;
    // COCO walks each column from top to bottom.
    for (let x = 0; x < SIZE; x++) {
      for (let y = 0; y < SIZE; y++) {
        const current = mask[y * SIZE + x];
        if (current !== last) {
          runs.push(length);
          length = 0;
          last = current;
        }
        length++;
      }
    }
    runs.push(length);
    let counts = "";
    for (let i = 0; i < runs.length; i++) {
      let value = runs[i] - (i > 2 ? runs[i - 2] : 0);
      let more;
      do {
        let next = value & 31;
        value >>= 5;
        more = value !== ((next & 16) ? -1 : 0);
        if (more) next |= 32;
        counts += String.fromCharCode(next + 48);
      } while (more);
    }
    return { size: [SIZE, SIZE], counts };
  }

  const outsidePoints = item => item.points.filter(p => !inside(p.x, p.y, item.bbox));

  function buildExport(state, { inspection = false } = {}) {
    const testData = state.pack.source.kind === "synthetic" || state.images.some(item => item.example);
    requireThat(inspection || !testData, "Test references or example images can only be exported for inspection.");
    requireThat(state.images.length, "Open an image folder first.");
    const errors = [];
    const coco = { images: [], annotations: [], categories: [{ id: 1, name: "person" }] };
    for (const [index, item] of state.images.entries()) {
      const issues = [];
      if (!item.bbox) issues.push("Missing bounding box");
      if (!item.mask) issues.push("Missing mask");
      if (!item.points.length) issues.push("Missing correspondences");
      const outside = outsidePoints(item);
      if (outside.length) issues.push("Points outside the bounding box: " + outside.map(p => "#" + p.id).join(", "));
      if (!issues.length) {
        const { mask, area } = cropMask(item);
        if (!mask.some(Boolean)) issues.push("The resized mask has no foreground inside the bounding box");
        else {
          const [x0, y0, w, h] = item.bbox;
          const id = index + 1;
          coco.images.push({ id, file_name: item.name, width: item.width, height: item.height });
          coco.annotations.push({
            id, image_id: id, category_id: 1, iscrowd: 0, area, bbox: item.bbox,
            dp_x: item.points.map(p => SIZE * (p.x - x0) / w),
            dp_y: item.points.map(p => SIZE * (p.y - y0) / h),
            dp_I: item.points.map(p => p.I), dp_U: item.points.map(p => p.U),
            dp_V: item.points.map(p => p.V), dp_masks: encodeCocoMask(mask)
          });
        }
      }
      if (issues.length) errors.push(item.name + " · " + issues.join(", "));
    }
    requireThat(!errors.length, errors.join("\n"));
    if (inspection) return { format: "densepose-inspection-v1", training_eligible: false,
      notice: "For testing only / DO NOT TRAIN", coco };
    return coco;
  }

  return { inside, pixel, ordered, requireThat, parsePack, surface, initialView, projectSnapshot, imageDigest,
    parseProject, isImagePath, maskContains, maskFromAlpha, maskFromGrayscale, decodeBase64, outsidePoints, buildExport };
})();

if (typeof module !== "undefined") module.exports = DensePoseCore;
