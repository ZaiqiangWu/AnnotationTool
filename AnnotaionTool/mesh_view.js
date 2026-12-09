"use strict";

const MESH_ANGLES = new Map([["正面", 0], ["背面", Math.PI],
  ["模型左侧", Math.PI / 2], ["模型右侧", -Math.PI / 2], ["自由视角", null]]);

class MeshViewport {
  constructor(canvas, drawing, { pick, points, orbit, status }) {
    this.canvas = canvas;
    this.drawing = drawing;
    this.pickAction = pick;
    this.points = points;
    this.orbit = orbit;
    this.status = status;
    this.overlay = canvas.getContext("2d");
    this.angle = "正面";
    this.markers = [];
    this.reset();
    new ResizeObserver(() => this.draw()).observe(canvas);
    canvas.oncontextmenu = event => event.preventDefault();
    canvas.addEventListener("wheel", event => {
      if (!this.mesh || this.drag) return;
      event.preventDefault();
      this.zoomBy(Math.exp(-Math.max(-300, Math.min(300, event.deltaY)) / 400), this.screen(event));
    }, { passive: false });
    canvas.addEventListener("pointerdown", event => {
      if (!this.frame || this.drag || ![0, 1, 2].includes(event.button)) return;
      const at = this.screen(event);
      this.drag = { id: event.pointerId, start: at, last: at, moved: false,
        pan: Boolean(event.button || event.shiftKey) };
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointermove", event => {
      const drag = this.drag;
      if (drag?.id !== event.pointerId) return;
      const at = this.screen(event);
      if (!drag.moved && Math.hypot(at.x - drag.start.x, at.y - drag.start.y) < 4) return;
      drag.moved = true;
      canvas.classList.add("dragging");
      const dx = at.x - drag.last.x, dy = at.y - drag.last.y;
      if (drag.pan) {
        this.pan.x += dx;
        this.pan.y += dy;
      } else {
        this.yaw = (this.yaw - dx * .009) % (2 * Math.PI);
        this.pitch = Math.max(-1.55, Math.min(1.55, this.pitch + dy * .009));
        this.angle = "自由视角";
        this.orbit(this.angle);
      }
      drag.last = at;
      this.draw();
    });
    canvas.addEventListener("pointerup", event => {
      const drag = this.drag;
      if (drag?.id !== event.pointerId) return;
      this.finishDrag();
      const at = this.screen(event);
      if (!drag.pan && !drag.moved && Math.hypot(at.x - drag.start.x, at.y - drag.start.y) < 4) {
        this.pickAction(this.pick(at), at);
      }
    });
    canvas.addEventListener("lostpointercapture", () => this.finishDrag());
  }

  finishDrag() {
    this.drag = null;
    this.canvas.classList.remove("dragging");
  }

  screen(event) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  reset() {
    this.angle = "正面";
    this.yaw = 0;
    this.pitch = 0;
    this.fit();
  }

  fit() {
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.draw();
  }

  preset(angle) {
    const yaw = MESH_ANGLES.get(angle);
    if (yaw === null || yaw === undefined) return;
    this.angle = angle;
    this.yaw = yaw;
    this.pitch = 0;
    this.draw();
  }

  camera() {
    return { angle: this.angle, yaw: this.yaw, pitch: this.pitch, zoom: this.zoom, pan: { ...this.pan } };
  }

  restore(camera) {
    this.angle = MESH_ANGLES.has(camera.angle) ? camera.angle : "自由视角";
    this.yaw = camera.yaw;
    this.pitch = camera.pitch;
    this.zoom = camera.zoom;
    this.pan = { ...camera.pan };
  }

  zoomBy(factor, at) {
    const previous = this.zoom;
    this.zoom = Math.max(.3, Math.min(20, this.zoom * factor));
    if (at && this.frame) {
      const ratio = this.zoom / previous;
      this.pan.x += (at.x - this.frame.x) * (1 - ratio);
      this.pan.y += (at.y - this.frame.y) * (1 - ratio);
    }
    this.draw();
  }

  setMesh(mesh, part) {
    const changed = mesh !== this.mesh;
    if (!changed && part === this.part) return;
    this.mesh = mesh;
    this.part = part;
    if (!this.gl) {
      const gl = this.drawing.getContext("webgl", { antialias: true, alpha: true });
      if (!gl) {
        this.status("WebGL is unavailable. Enable hardware acceleration or use a browser that supports WebGL.");
        return;
      }
      this.gl = gl;
      this.setup();
    }
    if (changed) {
      this.upload();
      this.angle = "正面";
      this.yaw = 0;
      this.pitch = 0;
    }
    this.framePart(part);
    this.fit();
  }

  framePart(part) {
    const { vertices, triangles, chart, parts } = this.mesh;
    const charts = new Set(parts.find(entry => entry.name === part).charts);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const indices = new Set();
    for (let i = 0; i < triangles.length; i++) {
      if (charts.has(chart[Math.floor(i / 3)])) indices.add(triangles[i] * 3);
    }
    for (const index of indices) {
      for (let axis = 0; axis < 3; axis++) {
        const v = vertices[index + axis];
        min[axis] = Math.min(min[axis], v);
        max[axis] = Math.max(max[axis], v);
      }
    }
    this.center = min.map((v, axis) => (v + max[axis]) / 2);
    const [x, y, z] = this.center;
    this.radius = .001;
    for (const i of indices) {
      this.radius = Math.max(this.radius, Math.hypot(vertices[i] - x, vertices[i + 1] - y, vertices[i + 2] - z));
    }
    this.depth = .001;
    for (let i = 0; i < vertices.length; i += 3) {
      this.depth = Math.max(this.depth, Math.hypot(vertices[i] - x, vertices[i + 1] - y, vertices[i + 2] - z));
    }
  }

  setup() {
    const gl = this.gl;
    const shader = (type, source) => {
      const compiled = gl.createShader(type);
      gl.shaderSource(compiled, source);
      gl.compileShader(compiled);
      if (!gl.getShaderParameter(compiled, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(compiled));
      return compiled;
    };
    const program = gl.createProgram();
    const vert = shader(gl.VERTEX_SHADER, `
      attribute vec3 position;
      attribute vec3 normal;
      attribute vec3 color;
      uniform mat4 projection;
      uniform vec3 light;
      varying vec3 shade;
      void main() {
        gl_Position = projection * vec4(position, 1.0);
        float diffuse = max(0.0, dot(normal, light));
        shade = color * (0.48 + 0.52 * diffuse);
      }`);
    const frag = shader(gl.FRAGMENT_SHADER, `
      precision mediump float;
      varying vec3 shade;
      void main() { gl_FragColor = vec4(shade, 1.0); }`);
    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    this.transformLocation = gl.getUniformLocation(program, "projection");
    this.lightLocation = gl.getUniformLocation(program, "light");
    this.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    for (const [i, name] of ["position", "normal", "color"].entries()) {
      const index = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(index);
      gl.vertexAttribPointer(index, 3, gl.FLOAT, false, 36, i * 12);
    }
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
  }

  upload() {
    const { vertices: v, triangles, chart } = this.mesh;
    const normals = new Float32Array(v.length);
    for (let f = 0; f < triangles.length; f += 3) {
      const a = triangles[f] * 3, b = triangles[f + 1] * 3, c = triangles[f + 2] * 3;
      const x = v[b] - v[a], y = v[b + 1] - v[a + 1], z = v[b + 2] - v[a + 2];
      const p = v[c] - v[a], q = v[c + 1] - v[a + 1], r = v[c + 2] - v[a + 2];
      for (const index of [a, b, c]) {
        normals[index] += y * r - z * q;
        normals[index + 1] += z * p - x * r;
        normals[index + 2] += x * q - y * p;
      }
    }
    const data = new Float32Array(triangles.length * 9);
    for (let i = 0; i < triangles.length; i++) {
      const index = triangles[i] * 3, dest = i * 9, label = chart[Math.floor(i / 3)];
      const length = Math.hypot(normals[index], normals[index + 1], normals[index + 2]) || 1;
      for (let axis = 0; axis < 3; axis++) {
        data[dest + axis] = v[index + axis];
        data[dest + 3 + axis] = normals[index + axis] / length;
      }
      data[dest + 6] = .65 + (label * 11 % 31) / 255;
      data[dest + 7] = .73 + (label * 17 % 31) / 255;
      data[dest + 8] = .79 + (label * 13 % 35) / 255;
    }
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    this.projected = new Float64Array(v.length);
  }

  draw() {
    if (!this.mesh || !this.gl || !this.center) return;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    document.getElementById("reference-zoom").value = Math.round(this.zoom * 100) + "%";
    const dpr = window.devicePixelRatio || 1;
    for (const canvas of [this.canvas, this.drawing]) {
      if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
      if (canvas.height !== Math.round(h * dpr)) canvas.height = Math.round(h * dpr);
    }
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const right = [cy, 0, -sy], up = [-sy * sp, cp, -cy * sp], front = [sy * cp, sp, cy * cp];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const scale = Math.max(1, Math.min(w, h) / 2 - 14) * this.zoom / this.radius;
    const x = w / 2 + this.pan.x, y = h / 2 + this.pan.y;
    this.frame = { x, y };
    const sx = scale * 2 / w, syClip = scale * 2 / h, sz = -.9 / this.depth;
    const gl = this.gl;
    gl.viewport(0, 0, this.drawing.width, this.drawing.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniformMatrix4fv(this.transformLocation, false, [
      sx * right[0], syClip * up[0], sz * front[0], 0,
      sx * right[1], syClip * up[1], sz * front[1], 0,
      sx * right[2], syClip * up[2], sz * front[2], 0,
      (x * 2 / w - 1) - sx * dot(right, this.center),
      (1 - y * 2 / h) - syClip * dot(up, this.center), -sz * dot(front, this.center), 1]);
    gl.uniform3fv(this.lightLocation, front.map((v, i) => .84 * v + .42 * up[i] - .32 * right[i]));
    gl.drawArrays(gl.TRIANGLES, 0, this.mesh.triangles.length);

    const v = this.mesh.vertices, p = this.projected;
    const ox = x - scale * dot(right, this.center), oy = y + scale * dot(up, this.center);
    for (let i = 0; i < v.length; i += 3) {
      p[i] = ox + scale * (v[i] * right[0] + v[i + 2] * right[2]);
      p[i + 1] = oy - scale * (v[i] * up[0] + v[i + 1] * up[1] + v[i + 2] * up[2]);
      p[i + 2] = v[i] * front[0] + v[i + 1] * front[1] + v[i + 2] * front[2];
    }
    this.drawMarkers(w, h, dpr);
  }

  nearest({ x, y }) {
    const p = this.projected, indices = this.mesh.triangles;
    let hit = null, depth = -Infinity;
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
      if (x < Math.min(p[a], p[b], p[c]) || x > Math.max(p[a], p[b], p[c]) ||
          y < Math.min(p[a + 1], p[b + 1], p[c + 1]) || y > Math.max(p[a + 1], p[b + 1], p[c + 1])) continue;
      const bx = p[b] - p[a], by = p[b + 1] - p[a + 1], cx = p[c] - p[a], cy = p[c + 1] - p[a + 1];
      const det = bx * cy - by * cx;
      if (Math.abs(det) < 1e-10) continue;
      const dx = x - p[a], dy = y - p[a + 1];
      const beta = (dx * cy - dy * cx) / det, gamma = (bx * dy - by * dx) / det;
      const alpha = 1 - beta - gamma;
      if (Math.min(alpha, beta, gamma) < -1e-9) continue;
      const z = alpha * p[a + 2] + beta * p[b + 2] + gamma * p[c + 2];
      if (z <= depth) continue;
      depth = z;
      const bary = [alpha, beta, gamma].map(value => Math.max(0, value));
      const sum = bary[0] + bary[1] + bary[2];
      hit = { face: i / 3, bary: bary.map(value => value / sum), z };
    }
    return hit;
  }

  pick(at) {
    if (!this.frame) return null;
    const hit = this.nearest(at);
    return hit && DensePoseCore.surface(this.mesh, hit.face, hit.bary);
  }

  projectPoint(point) {
    const p = this.projected;
    const indices = this.mesh.triangles;
    const pointCoordinate = axis => point.bary.reduce((sum, weight, corner) =>
      sum + weight * p[indices[point.face * 3 + corner] * 3 + axis], 0);
    return { x: pointCoordinate(0), y: pointCoordinate(1), z: pointCoordinate(2) };
  }

  drawMarkers(w, h, dpr) {
    const ctx = this.overlay;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this.markers = [];
    for (const { point, selected } of this.points()) {
      const at = this.projectPoint(point);
      if (at.x < 0 || at.x >= w || at.y < 0 || at.y >= h) continue;
      const front = this.nearest(at);
      if (!front || front.z - at.z > this.depth * 1e-5) continue;
      this.markers.push({ point, ...at });
      ctx.font = "bold 11px monospace";
      const label = String(point.id);
      ctx.beginPath();
      ctx.arc(at.x, at.y, Math.max(9, ctx.measureText(label).width / 2 + 3), 0, Math.PI * 2);
      ctx.fillStyle = selected ? "#fff0a2" : "#a9eded";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#182332";
      ctx.stroke();
      ctx.fillStyle = "#101922";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, at.x, at.y + .5);
    }
  }

  hitMarker(at) {
    return this.markers.findLast(mark => Math.hypot(at.x - mark.x, at.y - mark.y) <= 10)?.point;
  }
}
