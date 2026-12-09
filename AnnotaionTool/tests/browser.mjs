// End-to-end checks using Chrome's DevTools pipe and real pointer events.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const tool = dirname(dirname(fileURLToPath(import.meta.url)));
const output = resolve(process.env.ANNOTATION_TEST_OUTPUT || join(tool, "local", "browser-test"));
const profile = await mkdtemp(join(output, "..", "chrome-")).catch(async () => {
  await mkdir(dirname(output), { recursive: true });
  return mkdtemp(join(output, "..", "chrome-"));
});
await mkdir(output, { recursive: true });
const chrome = process.env.CHROME_BIN || (process.platform === "darwin" ?
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "chromium");
const browser = spawn(chrome, ["--headless", "--disable-background-networking", "--disable-gpu",
  "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
  "--no-first-run", "--no-default-browser-check", "--remote-debugging-pipe",
  "--user-data-dir=" + profile, "--window-size=1400,1000", "about:blank"],
{ stdio: ["ignore", "ignore", process.env.CHROME_LOG ? "inherit" : "ignore", "pipe", "pipe"] });
const closed = new Promise(resolve => browser.once("close", resolve));
browser.on("error", error => console.error(error.message));

let counter = 0;
let sessionId;
let buffer = "";
const inflight = new Map();
const pageErrors = [];
browser.stdio[3].on("error", () => {});
browser.stdio[4].setEncoding("utf8");
browser.stdio[4].on("data", chunk => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\0")) !== -1) {
    const packet = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (packet.method === "Runtime.exceptionThrown") pageErrors.push(packet.params.exceptionDetails);
    if (packet.id && inflight.has(packet.id)) {
      const { resolve, reject, timer } = inflight.get(packet.id);
      inflight.delete(packet.id);
      clearTimeout(timer);
      if (packet.error) reject(new Error(packet.error.message));
      else resolve(packet.result);
    }
  }
});

function rpc(method, params = {}, session = sessionId) {
  const id = ++counter;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      inflight.delete(id);
      reject(new Error("Timed out calling Chrome command " + method));
    }, 8000);
    inflight.set(id, { resolve, reject, timer });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId: session || undefined }) + "\0");
  });
}

async function evaluate(expression) {
  const reply = await rpc("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
  return reply.result.value;
}

async function until(check, description) {
  const start = Date.now();
  while (Date.now() - start < 9000) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 35));
  }
  throw new Error("Timed out waiting for " + description);
}

async function loadPage() {
  await rpc("Page.navigate", { url: process.env.ANNOTATION_URL || pathToFileURL(join(tool, "index.html")).href });
  await until(() => evaluate("typeof state !== 'undefined' && Boolean(state)"), "application startup");
  await evaluate(`if (location.protocol !== "file:" && typeof window.showSaveFilePicker === "function") {
    const fsPickerCalls = window.fsPickerCalls = [];
    window.showSaveFilePicker = async ({ suggestedName }) => {
      fsPickerCalls.push(suggestedName);
      if (window.cancelSavePicker) throw new DOMException("Canceled", "AbortError");
      const root = await navigator.storage.getDirectory();
      return root.getFileHandle(suggestedName, { create: true });
    };
  }`);
}

const button = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
const label = id => evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`);
const image = () => evaluate("current()");
const count = () => evaluate("current().points.length");
async function checkProgress(completed, total, percentage) {
  assert.equal(await label("annotation-progress-label"), "Completion: " + percentage + "%");
  assert.deepEqual(await evaluate(`(() => {
    const bar = document.getElementById("annotation-progress");
    return [bar.value, bar.max, bar.getBoundingClientRect().width > 0];
  })()`), [completed, total || 1, true]);
}
const inspectionError = () => evaluate(
  "(() => { try { core.buildExport(state, { inspection: true }); } catch (error) { return error.message; } })()");
const activeAnnotationModes = () => evaluate(
  'Array.from(document.querySelectorAll(\'.annotation-mode[aria-pressed="true"]\'), button => button.id)');
async function checkSquareViewports(stacked = false) {
  const [target, reference] = await evaluate(`["target", "mesh-reference"].map(id => {
    const { x, y, width, height } = document.getElementById(id).getBoundingClientRect();
    return { x, y, width, height };
  })`);
  for (const { width, height } of [target, reference]) {
    assert.ok(width > 0 && Math.abs(width - height) <= 1 / 64, `Expected square, got ${width}×${height}`);
  }
  assert.ok(Math.abs(target.width - reference.width) <= 1 / 64);
  assert.ok(stacked ? reference.y >= target.y + target.height : reference.x >= target.x + target.width);
}
const maskPixel = (x, y) => evaluate(`(() => {
  const { mask, width, height } = current();
  const bits = core.decodeBase64(mask, Math.ceil(width * height / 8));
  return core.maskContains(bits, ${y} * width + ${x});
})()`);
const limbCharts = [
  ["左手臂", [15, 17, 19, 21]], ["右手臂", [16, 18, 20, 22]],
  ["左手", [4]], ["右手", [3]], ["左腿", [8, 10, 12, 14]], ["右腿", [7, 9, 11, 13]],
  ["左脚", [5]], ["右脚", [6]]
];
const focusOptions = ["Full Body", "Head", "Torso", "Left Arm", "Left Hand", "Left Leg", "Left Foot",
  "Right Arm", "Right Hand", "Right Leg", "Right Foot"];
const clickFocus = name => evaluate(`Array.from(document.querySelectorAll("#parts > button"))
  .find(button => button.value === ${JSON.stringify(name)}).click()`);
const activeFocus = () => evaluate('document.querySelector(\'#parts > button[aria-pressed="true"]\').value');

async function checkLimbFocus(official) {
  const row = await evaluate(`(() => {
    const group = document.getElementById("parts");
    return { options: Array.from(group.children, button => button.textContent),
      scrollWidth: group.scrollWidth, clientWidth: group.clientWidth,
      rows: new Set(Array.from(group.children, button => button.offsetTop)).size };
  })()`);
  assert.deepEqual(row.options, focusOptions);
  assert.equal(row.rows, 1);
  assert.equal(row.scrollWidth, row.clientWidth);
  for (const [name, charts] of limbCharts) {
    await clickFocus(name);
    assert.equal(await activeFocus(), name);
    const result = await evaluate("({ x: meshReference.center[0], charts: state.pack.mesh.parts.find(part => part.name === state.view).charts })");
    assert.ok(name.startsWith("左") ? result.x > 0 : result.x < 0, name);
    if (official) assert.deepEqual(result.charts, charts);
  }
  await clickFocus("全身");
}

async function files(element, ...paths) {
  const { root } = await rpc("DOM.getDocument");
  const { nodeId } = await rpc("DOM.querySelector", { nodeId: root.nodeId, selector: "#" + element });
  await rpc("DOM.setFileInputFiles", { nodeId, files: paths });
  await until(() => evaluate("!busy"), "file import");
}

async function folder(element, path) {
  await evaluate(`(() => {
    window.folderReady = false;
    document.getElementById(${JSON.stringify(element)}).addEventListener("change",
      () => { window.folderReady = true; }, { once: true });
  })()`);
  await files(element, path);
  await until(() => evaluate("window.folderReady && !busy"), "folder loading");
}

async function pickLocalFolder(buttonId, originals) {
  const files = await Promise.all(Object.entries(originals).map(async ([name, path]) =>
    [name, (await readFile(path)).toString("base64")]));
  await evaluate(`(() => {
    const notFound = () => new DOMException("Missing entry", "NotFoundError");
    const opened = window.localFilesRead = [];
    function directory() {
      const children = new Map();
      return {
        kind: "directory", children,
        values: async function* () { yield* children.values(); },
        getDirectoryHandle: async name => {
          const entry = children.get(name);
          if (entry?.kind !== "directory") throw notFound();
          return entry;
        },
        getFileHandle: async name => {
          const entry = children.get(name);
          if (entry?.kind !== "file") throw notFound();
          return entry;
        }
      };
    }
    const root = { ...directory(), name: "picked-images" };
    for (const [name, data] of ${JSON.stringify(files)}) {
      const parts = name.split("/");
      const leaf = parts.pop();
      let dir = root;
      for (const part of parts) {
        if (!dir.children.has(part)) dir.children.set(part, directory());
        dir = dir.children.get(part);
      }
      dir.children.set(leaf, { kind: "file", name: leaf, getFile: async () => {
        opened.push(name);
        return new File([Uint8Array.from(atob(data), ch => ch.charCodeAt(0))], leaf);
      } });
    }
    window.showDirectoryPicker = async options => {
      window.localPickerMode = options.mode;
      return root;
    };
  })()`);
  await button(buttonId);
  await until(() => evaluate("!busy && window.localPickerMode === 'read'"), "local folder picker");
  return evaluate("window.localFilesRead");
}

async function openProjectWithImages(path, originals) {
  await folder("image-folder", originals);
  await files("project-file", path);
  assert.match(await label("message"), /Annotation progress loaded/);
}

async function coordinate(canvas, x, y) {
  return evaluate(`(() => {
    const viewport = ${canvas};
    const bounds = viewport.canvas.getBoundingClientRect();
    const point = viewport.project(${x} + .5, ${y} + .5);
    return { x: bounds.left + point.x, y: bounds.top + point.y };
  })()`);
}

async function mouse(type, at, button = "left") {
  await rpc("Input.dispatchMouseEvent", { type, ...at, button,
    buttons: type === "mouseReleased" ? 0 : button === "left" ? 1 : 2, clickCount: 1 });
}

async function drag(start, end, button = "left") {
  await mouse("mousePressed", start, button);
  if (end.x !== start.x || end.y !== start.y) await mouse("mouseMoved", end, button);
  await mouse("mouseReleased", end, button);
}

async function click(canvas, x, y) {
  const at = await coordinate(canvas, x, y);
  await drag(at, at);
}

function meshCoordinate(x, y) {
  return evaluate(`(() => {
    const rect = meshReference.canvas.getBoundingClientRect();
    return { x: rect.left + rect.width * ${x}, y: rect.top + rect.height * ${y} };
  })()`);
}

async function drawDraft(x0, y0, x1, y1) {
  await button("target-fit");
  if (!await evaluate('mode === "box"')) await button("draw-box");
  await drag(await coordinate("target", x0, y0), await coordinate("target", x1, y1));
  assert.equal(await evaluate("mode"), "move-box");
}

async function bbox(x0, y0, x1, y1) {
  await drawDraft(x0, y0, x1, y1);
  await button("confirm-box");
}

async function clickBoxAction(id) {
  const at = await evaluate(`(() => {
    const rect = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await drag(at, at);
}

async function key(name, modifiers = 0) {
  await rpc("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, modifiers });
  await rpc("Input.dispatchKeyEvent", { type: "keyUp", key: name, modifiers });
}

async function downloaded(buttonId, name) {
  const path = join(output, name);
  await rm(path, { force: true });
  await button(buttonId);
  let decoded;
  await until(async () => {
    try { decoded = JSON.parse(await readFile(path, "utf8")); return true; }
    catch { return false; }
  }, name);
  return { path, decoded };
}

async function savedProgress(testName) {
  if (!await evaluate("Boolean(window.fsPickerCalls)")) {
    const name = (await evaluate("imageFolderName") || "densepose-project") + ".json";
    return downloaded("save-project", name);
  }
  await button("save-project");
  await until(() => evaluate("!busy"), "local progress write");
  assert.match(await label("message"), /Progress saved/);
  const data = await evaluate("progressFile.getFile().then(file => file.text())");
  const path = join(output, testName + ".json");
  await writeFile(path, data);
  return { path, decoded: JSON.parse(data) };
}

async function alternateExample(path) {
  const data = await evaluate(`(async () => {
      const image = await decodeImage(DENSEPOSE_DEMO.character);
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d");
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(image, 0, 0);
      return canvas.toDataURL().split(",")[1];
    })()`);
  await writeFile(path, Buffer.from(data, "base64"));
}

async function writeMask(name) {
  const png = await evaluate(`(() => {
    const item = current(), canvas = document.createElement("canvas");
    canvas.width = item.width;
    canvas.height = item.height;
    canvas.getContext("2d").drawImage(overlayFor(item), 0, 0);
    return canvas.toDataURL().split(",")[1];
  })()`);
  await writeFile(join(output, name), Buffer.from(png, "base64"));
}

try {
  const { targetInfos } = await rpc("Target.getTargets");
  const page = targetInfos.find(target => target.type === "page");
  ({ sessionId } = await rpc("Target.attachToTarget", { targetId: page.targetId, flatten: true }));
  await rpc("Runtime.enable");
  await rpc("Page.enable");
  await rpc("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: output }, false);
  await loadPage();
  await checkProgress(0, 0, 0);
  assert.equal(await evaluate("document.documentElement.lang"), "en");
  assert.equal(await label("save-project"), "Save Progress as JSON");
  assert.equal(await label("open-project"), "Load Progress from JSON");
  assert.deepEqual(await evaluate('Array.from(document.getElementById("angle").options, o => o.textContent)'),
    ["Front", "Back", "Model Left", "Model Right", "Free View"]);
  assert.doesNotMatch(await evaluate("document.body.innerText"), /\p{Script=Han}/u);
  assert.equal(await evaluate('getComputedStyle(document.body).color'), "rgb(235, 237, 244)");
  assert.equal(await evaluate("Boolean(state.pack.mesh)"), true);
  const official = await evaluate('state.pack.source.kind === "official"');
  if (process.env.ANNOTATION_URL) assert.equal(official, true);
  assert.equal(await evaluate('Boolean(document.getElementById("open-pack"))'), false);
  assert.equal(await evaluate('Boolean(document.getElementById("add-mask") || document.getElementById("mask-file"))'), false);
  assert.equal(await evaluate('Boolean(document.getElementById("load-example"))'), false);
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".top .actions button"), b => b.id)'),
    ["save-project", "open-project"]);
  assert.equal(await evaluate(`!document.getElementById("image-files") &&
    document.getElementById("image-folder").hasAttribute("webkitdirectory") &&
    !document.getElementById("project-image-folder")`), true);
  await checkSquareViewports();
  const alternateFolder = join(output, "verification-images");
  const altImage = join(alternateFolder, "verification-character.png");
  const exampleFolder = join(output, "example-images");
  const example = join(exampleFolder, "example-character.png");
  await mkdir(dirname(altImage), { recursive: true });
  await mkdir(exampleFolder, { recursive: true });
  await alternateExample(altImage);
  await writeFile(example, await readFile(join(tool, "examples", "example-character.png")));
  await writeFile(join(exampleFolder, "ignored.txt"), "This should be ignored.");
  const bulkFolder = join(output, "bulk-images");
  await mkdir(join(bulkFolder, "nested"), { recursive: true });
  for (const name of ["frame-a.png", "frame-b.png", ".hidden.png", "nested/frame-c.png"]) {
    await writeFile(join(bulkFolder, name), await readFile(example));
  }
  await folder("image-folder", bulkFolder);
  assert.deepEqual(await evaluate("state.images.map(image => image.name)"), ["frame-a.png", "frame-b.png"]);
  assert.deepEqual(await pickLocalFolder("open-image-folder", {
    "frame-local.png": example, ".hidden.png": example, "nested/extra.png": example,
  }), ["frame-local.png"]);
  assert.equal((await image()).name, "frame-local.png");
  const boxButtonTop = await evaluate('document.getElementById("draw-box").getBoundingClientRect().top');
  const moreImages = join(output, "more-images");
  await mkdir(moreImages);
  for (const name of ["frame-d.png", "frame-e.png", "frame-f.png", "frame-g.png"]) {
    await writeFile(join(moreImages, name), await readFile(example));
  }
  await folder("image-folder", moreImages);
  const listViewport = await evaluate(`(() => {
    const list = document.getElementById("image-list");
    const { left, top, right, bottom } = list.getBoundingClientRect();
    const visible = Array.from(list.children).filter(row => {
      const rect = row.getBoundingClientRect();
      return rect.top >= top && rect.bottom <= bottom;
    }).length;
    return { x: (left + right) / 2, y: (top + bottom) / 2, visible };
  })()`);
  assert.equal(listViewport.visible, 4);
  assert.equal(await evaluate('document.getElementById("draw-box").getBoundingClientRect().top'), boxButtonTop);
  await rpc("Input.dispatchMouseEvent", { type: "mouseWheel", x: listViewport.x, y: listViewport.y, deltaX: 0, deltaY: 400 });
  await until(() => evaluate('document.getElementById("image-list").scrollTop > 0'), "image list wheel scrolling");
  assert.equal(await evaluate("window.scrollY"), 0);
  const listScrollTop = await evaluate('document.getElementById("image-list").scrollTop');
  await button("mark-mask");
  assert.equal(await evaluate('document.getElementById("image-list").scrollTop'), listScrollTop);
  await evaluate('document.querySelector("#image-list li:last-child button").click()');
  assert.equal((await image()).name, "frame-g.png");
  assert.equal(await evaluate('document.getElementById("draw-box").getBoundingClientRect().top'), boxButtonTop);
  const thresholdFolder = join(output, "threshold-images");
  await mkdir(thresholdFolder);
  const grayscalePng = await evaluate(`(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 7;
    canvas.height = 1;
    const ctx = canvas.getContext("2d");
    const pixels = ctx.createImageData(7, 1);
    pixels.data.set([9, 10, 11, 128, 255].flatMap(gray => [gray, gray, gray, 255])
      .concat([255, 0, 0, 255, 0, 0, 0, 0]));
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL().split(",")[1];
  })()`);
  await writeFile(join(thresholdFolder, "threshold.png"), Buffer.from(grayscalePng, "base64"));
  await folder("image-folder", thresholdFolder);
  await button("mark-mask");
  await button("mask-grayscale");
  assert.equal(await evaluate('document.getElementById("mask-threshold").valueAsNumber'), 10);
  assert.equal(await evaluate('document.getElementById("mask-threshold-direction").value'), "above");
  await button("mask-generate");
  await until(() => evaluate("!busy"), "grayscale mask");
  const highMask = (await image()).mask;
  assert.deepEqual(await Promise.all([0, 1, 2, 3, 4, 5, 6].map(x => maskPixel(x, 0))), [0, 0, 1, 1, 1, 1, 0]);
  await evaluate(`document.getElementById("mask-threshold").value = "128";
    document.getElementById("mask-threshold-direction").value = "below";`);
  await button("mask-generate");
  await until(() => evaluate("!busy"), "inverted grayscale mask");
  assert.deepEqual(await Promise.all([0, 1, 2, 3, 4, 5, 6].map(x => maskPixel(x, 0))), [1, 1, 1, 0, 0, 1, 0]);
  await button("undo");
  assert.equal((await image()).mask, highMask);
  await evaluate('document.getElementById("mask-threshold").value = "0"');
  await button("mask-generate");
  await until(() => evaluate("!busy"), "empty threshold result");
  assert.equal((await image()).mask, null);
  await button("undo");
  assert.equal((await image()).mask, highMask);
  const syntheticProject = join(output, "synthetic-mesh-project.json");
  await writeFile(syntheticProject, await evaluate(`(async () => {
    const pack = core.parsePack(makeDemoMesh());
    return JSON.stringify(await core.projectSnapshot({ pack, images: [], active: -1, view: core.initialView(pack) }));
  })()`));
  await loadPage();
  const retiredProject = join(output, "unsupported-reference-project.json");
  await writeFile(retiredProject, JSON.stringify({
    format: "densepose-project-v1", images: [], pack: { format: "densepose-reference-v1" }
  }));
  await files("project-file", retiredProject);
  assert.match(await label("message"), /Only 3D reference packs/);
  await files("project-file", syntheticProject);
  assert.equal(await evaluate("state.pack.source.kind"), "synthetic");
  await checkLimbFocus(false);
  await checkSquareViewports();
  await folder("image-folder", exampleFolder);
  assert.equal(await evaluate("state.images.length"), 1);
  assert.match(await label("image-list"), /No mask/);
  assert.deepEqual(await evaluate(
    'Array.from(document.querySelectorAll(".library .annotation-mode"), button => button.id)'),
    ["draw-box", "mark-mask", "mark-points"]);
  assert.deepEqual(await activeAnnotationModes(), []);
  assert.equal(await evaluate('document.getElementById("mark-points").disabled'), true);
  await click("target", 90, 100);
  assert.equal(await evaluate("pending"), null);
  assert.equal((await image()).mask, null);
  await button("mark-mask");
  assert.deepEqual(await activeAnnotationModes(), ["mark-mask"]);
  assert.equal(await evaluate('document.getElementById("mask-editor").hidden'), false);
  await button("mask-brush");
  const wheelAt = await coordinate("target", 90, 100);
  const wheelOnImage = (deltaY, modifiers = 0) =>
    rpc("Input.dispatchMouseEvent", { type: "mouseWheel", ...wheelAt, deltaX: 0, deltaY, modifiers });
  const zoomBeforeWheel = await evaluate("target.zoom");
  await wheelOnImage(-120, 2);  // Ctrl
  assert.equal(await label("mask-size-value"), "17");
  assert.equal(await evaluate("target.zoom"), zoomBeforeWheel);
  await wheelOnImage(-120);
  assert.ok(await evaluate("target.zoom") > zoomBeforeWheel);
  assert.equal(await label("mask-size-value"), "17");
  await drag(await coordinate("target", 90, 100), await coordinate("target", 160, 140));
  assert.equal(await maskPixel(125, 120), 1);
  assert.deepEqual(await evaluate('Array.from(overlayFor(current()).getContext("2d").getImageData(125, 120, 1, 1).data)'),
    [255, 0, 0, 255]);
  assert.equal(await maskPixel(125, 145), 0);
  assert.equal(await count(), 0);
  await button("mask-erase");
  await wheelOnImage(120, 2);
  assert.equal(await label("mask-size-value"), "16");
  await click("target", 125, 120);
  assert.equal(await maskPixel(125, 120), 0);
  assert.equal(await maskPixel(110, 111), 1);
  await button("undo");
  assert.equal(await maskPixel(125, 120), 1);
  await button("undo");
  assert.equal((await image()).mask, null);
  await button("mask-brush");
  const brushStart = await coordinate("target", 90, 100);
  const brushEnd = await coordinate("target", 160, 140);
  await mouse("mousePressed", brushStart);
  await mouse("mouseMoved", brushEnd);
  assert.deepEqual(await evaluate("Array.from(maskStroke.ctx.getImageData(125, 120, 1, 1).data)"), [255, 0, 0, 255]);
  assert.equal((await image()).mask, null);
  await evaluate("target.canvas.releasePointerCapture(target.drag.id)");
  await mouse("mouseMoved", { x: brushEnd.x + 1, y: brushEnd.y + 1 });
  await until(() => evaluate("!target.drag"), "released brush capture");
  await mouse("mouseReleased", brushEnd);
  assert.ok((await image()).mask, "A visible stroke should survive interrupted pointer capture");
  assert.equal(await maskPixel(125, 120), 1);
  await button("undo");
  assert.equal((await image()).mask, null);
  await mouse("mousePressed", brushStart);
  await mouse("mouseMoved", brushEnd);
  await evaluate('window.dispatchEvent(new Event("blur"))');
  await mouse("mouseReleased", brushEnd);
  assert.equal(await maskPixel(125, 120), 1);
  await button("undo");
  assert.equal((await image()).mask, null);
  await mouse("mousePressed", brushStart);
  await mouse("mouseMoved", brushEnd);
  await key("Escape");
  await mouse("mouseReleased", brushEnd);
  assert.equal((await image()).mask, null);
  await button("target-fit");
  await button("mark-mask");
  await button("mask-polygon");
  for (const [x, y] of [[100, 160], [200, 160], [200, 260], [240, 300]]) await click("target", x, y);
  await button("undo");
  await click("target", 100, 260);
  await key("Enter");
  assert.equal(await maskPixel(150, 210), 1);
  assert.equal(await maskPixel(220, 265), 0);
  await evaluate('document.getElementById("mask-polygon-operation").value = "erase"');
  for (const [x, y] of [[130, 185], [175, 185], [175, 230], [130, 230], [130, 185]]) {
    await click("target", x, y);
  }
  assert.equal(await maskPixel(150, 210), 0);
  assert.equal(await maskPixel(190, 250), 1);
  const editedMask = (await image()).mask;
  assert.equal(await count(), 0);
  assert.equal(await label("save-project"), "*Save Progress as JSON");
  const hasClientPicker = await evaluate("Boolean(window.fsPickerCalls)");
  if (hasClientPicker) {
    await evaluate("window.cancelSavePicker = true");
    await button("save-project");
    await until(() => evaluate("!busy"), "save picker cancellation");
    assert.equal(await label("save-project"), "*Save Progress as JSON");
    assert.equal(await evaluate("progressFile"), null);
    await evaluate("window.cancelSavePicker = false");
  }
  const maskProject = await savedProgress("mask-progress");
  assert.equal(await label("save-project"), "Save Progress as JSON");
  assert.equal(maskProject.decoded.format, "densepose-project-v2");
  assert.equal(maskProject.decoded.images[0].data, undefined);
  assert.equal(maskProject.decoded.images[0].file_name, "example-character.png");
  assert.equal(maskProject.decoded.images[0].sha256, createHash("sha256").update(await readFile(example)).digest("hex"));
  await button("mask-brush");
  await click("target", 120, 120);
  assert.equal(await label("save-project"), "*Save Progress as JSON");
  await button("undo");
  assert.equal(await label("save-project"), "Save Progress as JSON");
  if (hasClientPicker) {
    assert.deepEqual(await evaluate("window.fsPickerCalls"), ["example-images.json", "example-images.json"]);
    await click("target", 120, 120);
    const resaved = await savedProgress("mask-progress-resaved");
    assert.notEqual(resaved.decoded.images[0].mask, editedMask);
    assert.equal(await evaluate("window.fsPickerCalls.length"), 2);
    await button("undo");
    assert.equal(await label("save-project"), "*Save Progress as JSON");
    assert.equal((await savedProgress("unused")).decoded.images[0].mask, editedMask);
  }
  await loadPage();
  await folder("image-folder", alternateFolder);
  const existing = await image();
  await files("project-file", maskProject.path);
  assert.match(await label("message"), /filenames in the progress JSON do not match[\s\S]*example-character\.png/);
  assert.deepEqual(await image(), existing);
  const wrongFolder = join(output, "wrong-original");
  await mkdir(wrongFolder, { recursive: true });
  const wrongImage = join(wrongFolder, "example-character.png");
  await writeFile(wrongImage, await readFile(altImage));
  await loadPage();
  await folder("image-folder", wrongFolder);
  await files("project-file", maskProject.path);
  assert.match(await label("message"), /does not match the original image recorded in the progress JSON/);
  assert.equal((await image()).mask, null);
  await loadPage();
  await openProjectWithImages(maskProject.path, exampleFolder);
  assert.equal((await image()).mask, editedMask);
  assert.equal(await label("save-project"), "Save Progress as JSON");
  assert.equal(await evaluate('Boolean(document.getElementById("move-box"))'), false);
  await drawDraft(30, 30, 199, 249);
  assert.equal((await image()).bbox, null);
  assert.deepEqual(await evaluate("boxDraft"), [30, 30, 170, 220]);
  assert.ok(await evaluate(`(() => {
    const actions = document.getElementById("box-actions").getBoundingClientRect();
    const canvas = target.canvas.getBoundingClientRect();
    const corner = target.project(200, 250);
    return Math.abs(actions.right - canvas.left - corner.x) < 1 &&
      actions.top > canvas.top + corner.y;
  })()`));
  await clickBoxAction("cancel-box");
  assert.equal(await evaluate("mode"), "box");
  assert.deepEqual(await activeAnnotationModes(), ["draw-box"]);
  assert.equal(await evaluate("boxDraft"), null);
  assert.equal((await image()).bbox, null);
  assert.equal(await evaluate('document.getElementById("box-actions").hidden'), true);
  await drawDraft(30, 30, 289, 389);
  await clickBoxAction("confirm-box");
  assert.deepEqual(await activeAnnotationModes(), []);
  assert.deepEqual((await image()).bbox, [30, 30, 260, 360]);
  assert.match(await label("image-list"), /Mask present/);
  await checkProgress(0, 1, 0);
  assert.equal(await evaluate("Boolean(overlays.get(current())?.canvas)"), true);

  await click("target", 160, 180);
  assert.equal(await evaluate("pending"), null);
  await button("mark-points");
  assert.deepEqual(await activeAnnotationModes(), ["mark-points"]);
  assert.equal(await evaluate('document.getElementById("mask-editor").hidden'), true);
  await click("target", 20, 30);
  assert.equal(await evaluate("pending"), null);
  const targetAnchor = await coordinate("target", 160, 180);
  await rpc("Input.dispatchMouseEvent", { type: "mouseWheel", ...targetAnchor, deltaX: 0, deltaY: -150 });
  await drag(targetAnchor, targetAnchor);
  assert.deepEqual(await evaluate("pending"), { x: 160, y: 180 });
  await button("mark-mask");
  assert.deepEqual(await activeAnnotationModes(), ["mark-mask"]);
  assert.equal(await evaluate("pending"), null);
  await button("mark-points");
  await drag(targetAnchor, targetAnchor);
  const background = await meshCoordinate(.01, .01);
  await drag(background, background);
  assert.equal(await count(), 0);
  assert.match(await label("message"), /Click a visible part of the 3D body surface/);
  const sample = await evaluate("meshReference.pick({ x: meshReference.canvas.clientWidth * .53, y: meshReference.canvas.clientHeight * .41 })");
  assert.ok(sample && sample.I);
  const anchor = await meshCoordinate(.53, .41);
  await rpc("Input.dispatchMouseEvent", { type: "mouseWheel", ...anchor, deltaX: 0, deltaY: -200 });
  const moved = { x: anchor.x + 22, y: anchor.y + 15 };
  await drag(anchor, moved, "right");
  await drag(moved, moved);
  const point = (await image()).points[0];
  await checkProgress(1, 1, 100);
  assert.deepEqual([point.id, point.x, point.y, point.I], [1, 160, 180, sample.I]);
  assert.ok(Math.abs(point.U - sample.U) < .005 && Math.abs(point.V - sample.V) < .005,
    JSON.stringify({ picked: [point.U, point.V], expected: [sample.U, sample.V] }));

  await button("edit-target");
  await click("target", 170, 187);
  assert.equal((await image()).points[0].x, 170);
  await button("undo");
  assert.equal((await image()).points[0].x, 160);
  await button("edit-ref");
  await clickFocus("头部");
  await evaluate('document.getElementById("angle").value = "背面"; document.getElementById("angle").onchange()');
  const head = await meshCoordinate(.5, .5);
  await drag(head, head);
  assert.equal((await image()).points[0].I, 24);
  await button("delete-point");
  assert.equal(await count(), 0);
  await checkProgress(0, 1, 0);
  await button("undo");
  assert.equal(await count(), 1);
  await checkProgress(1, 1, 100);

  await bbox(170, 38, 249, 358);
  assert.match(await label("outside-list"), /#1/);
  assert.match(await inspectionError(), /Points outside the bounding box: #1/);
  await bbox(40, 36, 279, 395);
  assert.deepEqual((await image()).bbox, [40, 36, 240, 360]);
  const originalPoints = (await image()).points;
  await drawDraft(40, 36, 279, 395);
  await button("target-in");
  await drag(await coordinate("target", 120, 160), await coordinate("target", 131, 166));
  assert.deepEqual(await evaluate("boxDraft"), [51, 42, 240, 360]);
  await key("ArrowUp");
  await key("ArrowRight", 8);
  assert.deepEqual(await evaluate("boxDraft"), [61, 41, 240, 360]);
  assert.deepEqual((await image()).bbox, [40, 36, 240, 360]);
  await drag(await coordinate("target", 61, 180), await coordinate("target", 69, 194));
  assert.deepEqual(await evaluate("boxDraft"), [69, 41, 232, 360]);
  assert.equal(await evaluate('document.getElementById("box-left").getAttribute("aria-pressed")'), "true");
  await drag(await coordinate("target", 301, 180), await coordinate("target", 292, 166));
  assert.deepEqual(await evaluate("boxDraft"), [69, 41, 223, 360]);
  await button("target-fit");
  await drag(await coordinate("target", 170, 41), await coordinate("target", 180, 46));
  assert.deepEqual(await evaluate("boxDraft"), [69, 46, 223, 355]);
  await drag(await coordinate("target", 170, 401), await coordinate("target", 154, 391));
  assert.deepEqual(await evaluate("boxDraft"), [69, 46, 223, 345]);
  await button("box-left");
  await key("ArrowLeft", 8);
  assert.deepEqual(await evaluate("boxDraft"), [59, 46, 233, 345]);
  await key("ArrowDown");
  assert.deepEqual(await evaluate("boxDraft"), [59, 46, 233, 345]);
  for (const [start, end, expected] of [
    [[59, 46], [63, 51], [63, 51, 229, 340]],
    [[292, 51], [297, 55], [63, 55, 234, 336]],
    [[63, 391], [60, 389], [60, 55, 237, 334]],
    [[297, 389], [300, 395], [60, 55, 240, 340]]
  ]) {
    await drag(await coordinate("target", ...start), await coordinate("target", ...end));
    assert.deepEqual(await evaluate("boxDraft"), expected);
  }
  await button("confirm-box");
  assert.deepEqual((await image()).bbox, [60, 55, 240, 340]);
  await drawDraft(60, 55, 299, 394);
  await drag(await coordinate("target", 300, 180), await coordinate("target", 45, 180));
  assert.deepEqual(await evaluate("boxDraft"), [60, 55, 1, 340]);
  await button("confirm-box");
  assert.match(await label("outside-list"), /#1/);
  assert.match(await inspectionError(), /Points outside the bounding box: #1/);
  await button("undo");
  assert.deepEqual((await image()).bbox, [60, 55, 240, 340]);
  assert.deepEqual((await image()).points, originalPoints);

  const savedImage = await image();
  const project = await savedProgress("annotation-progress");
  await loadPage();
  await openProjectWithImages(project.path, exampleFolder);
  assert.deepEqual(await image(), savedImage);
  const inspection = await evaluate("core.buildExport(state, { inspection: true })");
  await writeFile(join(output, "densepose-INSPECTION-DO-NOT-TRAIN.json"), JSON.stringify(inspection));
  assert.equal(inspection.training_eligible, false);
  assert.equal(inspection.annotations, undefined);
  assert.equal(inspection.coco.annotations[0].dp_x[0], 256 * (160 - 60) / 240);
  assert.equal(inspection.coco.annotations[0].dp_y[0], 256 * (180 - 55) / 340);
  assert.ok(inspection.coco.annotations[0].dp_masks.counts.length > 0);
  await writeMask("inspection-mask.png");
  assert.match(await evaluate("(() => { try { core.buildExport(state); } catch (error) { return error.message; } })()"), /can only be exported for inspection/);

  await folder("image-folder", alternateFolder);
  assert.equal((await image()).name, "verification-character.png");
  assert.equal(await count(), 0);
  await evaluate('document.querySelector(".image-choice").click()');
  assert.deepEqual(await image(), savedImage);
  const multi = await savedProgress("multi-progress");
  await loadPage();
  await folder("image-folder", alternateFolder);
  await files("project-file", multi.path);
  assert.match(await label("message"), /filenames in the progress JSON do not match/);
  assert.equal(await evaluate("state.images.length"), 1);
  await writeFile(join(exampleFolder, "unannotated.png"), await readFile(example));
  await folder("image-folder", exampleFolder);
  await checkProgress(0, 3, 0);
  await files("project-file", multi.path);
  assert.deepEqual(await image(), savedImage);
  assert.equal(await evaluate("state.images.length"), 3);
  await checkProgress(1, 3, 33);
  assert.deepEqual(pageErrors, []);
  console.log("Synthetic: import, bbox movement and four-edge adjustment, mask, zoom/pan, validation, edits, undo, reload and export passed.");

  if (official) {
    await loadPage();
    assert.equal(await evaluate("state.pack.source.kind"), "official");
    assert.equal(await evaluate("state.pack.mesh.vertices.length / 3"), 6890);
    assert.equal(await evaluate("state.pack.mesh.chart.length"), 13776);
    await checkLimbFocus(true);
    await folder("image-folder", alternateFolder);
    await drawDraft(25, 25, 294, 399);
    await drag(await coordinate("target", 160, 25), await coordinate("target", 160, 32));
    await button("confirm-box");
    assert.deepEqual((await image()).bbox, [25, 32, 270, 368]);
    await button("mark-mask");
    await button("mask-polygon");
    for (const [x, y] of [[105, 125], [220, 125], [220, 280], [105, 280]]) await click("target", x, y);
    await key("Enter");
    assert.match(await label("image-list"), /Mask present/);
    await button("mark-points");
    await click("target", 160, 180);
    const ref = await evaluate(`(() => {
      const canvas = meshReference.canvas;
      const rect = canvas.getBoundingClientRect();
      return { x: rect.left + rect.width * .5, y: rect.top + rect.height * .41 };
    })()`);
    const background = await evaluate(`(() => {
      const rect = meshReference.canvas.getBoundingClientRect();
      return { x: rect.left + 5, y: rect.top + 5 };
    })()`);
    await drag(background, background);
    assert.equal(await count(), 0);
    assert.match(await label("message"), /Click a visible part of the 3D body surface/);
    await drag(ref, { x: ref.x + 117, y: ref.y + 31 });
    assert.equal(await count(), 0);
    assert.equal(await evaluate('document.getElementById("angle").value'), "自由视角");
    assert.ok(Math.abs(await evaluate("meshReference.pitch")) > 0.2);
    await evaluate('setView(state.view, "正面")');
    const renderedPixel = await evaluate(`(() => {
      meshReference.draw();
      const mesh = meshReference, gl = mesh.gl, canvas = mesh.drawing;
      const pixel = new Uint8Array(4);
      gl.readPixels(Math.floor(canvas.width * .5), Math.floor(canvas.height * .59),
        1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return [pixel[3], gl.getError()];
    })()`);
    assert.deepEqual(renderedPixel, [255, 0]);
    await drag(ref, ref);
    assert.equal(await count(), 1);
    const surface = (await image()).points[0];
    assert.equal(await evaluate("meshReference.markers.length"), 1);
    assert.equal(surface.I, await evaluate(`state.pack.mesh.chart[${surface.face}]`));
    assert.ok(Math.abs(surface.bary.reduce((sum, weight) => sum + weight, 0) - 1) < 1e-9);
    await evaluate('setView(state.view, "背面")');
    assert.equal(await evaluate("meshReference.markers.length"), 0);
    await button("edit-ref");
    await drag(ref, ref);
    assert.notEqual((await image()).points[0].face, surface.face);
    await button("undo");
    assert.deepEqual((await image()).points[0], surface);
    await evaluate('setView(state.view, "模型左侧"); setView(state.view, "正面")');
    await evaluate('setView("头部", "正面")');
    assert.ok(await evaluate("meshReference.center[1] > 0 && meshReference.radius < .3"));
    await evaluate('setView("全身", "正面")');
    await button("reference-in");
    await drag(ref, { x: ref.x + 22, y: ref.y + 13 }, "right");
    const replay = await evaluate("meshReference.pick(meshReference.projectPoint(current().points[0]))");
    assert.equal(replay.face, surface.face);
    for (const key of ["U", "V"]) assert.ok(Math.abs(replay[key] - surface[key]) < 1e-8);
    const priorArea = await evaluate("core.buildExport(state).annotations[0].area");
    assert.equal(await maskPixel(160, 160), 1);
    await button("mark-mask");
    await button("mask-erase");
    await click("target", 160, 160);
    assert.equal(await maskPixel(160, 160), 0);
    assert.ok(await evaluate("core.buildExport(state).annotations[0].area") < priorArea);
    await writeMask("verification-mask-edited.png");
    await key("Escape");
    const camera = await evaluate("meshReference.camera()");
    const saved = await savedProgress("official-progress");
    await loadPage();
    await openProjectWithImages(saved.path, alternateFolder);
    assert.deepEqual((await image()).points[0], surface);
    assert.deepEqual(await evaluate("meshReference.camera()"), camera);
    const officialExport = await evaluate("core.buildExport(state)");
    await writeFile(join(output, "densepose-coco.json"), JSON.stringify(officialExport));
    assert.equal(officialExport.annotations.length, 1);
    assert.equal(officialExport.images[0].file_name, "verification-character.png");
    assert.equal(officialExport.annotations[0].dp_I[0], (await image()).points[0].I);
    assert.deepEqual(pageErrors, []);
    const screenshot = await rpc("Page.captureScreenshot", { format: "png" });
    await writeFile(join(output, "workspace.png"), Buffer.from(screenshot.data, "base64"));

    const nestedProject = join(output, "nested-image-project.json");
    const nestedName = "set-a/verification-character.png";
    await writeFile(nestedProject, JSON.stringify({
      ...saved.decoded, images: [{ ...saved.decoded.images[0], file_name: nestedName }]
    }));
    await files("project-file", nestedProject);
    assert.match(await label("message"), /Annotation progress loaded/);
    assert.equal((await image()).name, "verification-character.png");
    assert.deepEqual((await image()).points[0], surface);

    const legacy = saved.decoded;
    legacy.format = "densepose-project-v1";
    legacy.images = [await image()];
    legacy.view = "手臂及手";
    legacy.pack.parts = [
      ...legacy.pack.parts.slice(0, 3),
      { name: "手臂及手", charts: [3, 4, 15, 16, 17, 18, 19, 20, 21, 22] },
      { name: "腿及脚", charts: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14] }
    ];
    const legacyPath = join(output, "legacy-mesh-project.json");
    await writeFile(legacyPath, JSON.stringify(legacy));
    await files("project-file", legacyPath);
    assert.deepEqual((await image()).points[0], surface);
    assert.equal(await activeFocus(), "全身");
    assert.equal(await evaluate('document.querySelector("#parts > button[aria-pressed=true]").textContent'), "Full Body");
    await checkLimbFocus(true);
    await rpc("Emulation.setDeviceMetricsOverride", { width: 390, height: 844,
      deviceScaleFactor: 1, mobile: true });
    await checkSquareViewports(true);
    assert.ok(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"));
    assert.ok(await evaluate(`(() => {
      const group = document.getElementById("parts");
      group.scrollLeft = group.scrollWidth;
      return group.scrollLeft > 0 && group.firstElementChild.offsetTop === group.lastElementChild.offsetTop &&
        group.lastElementChild.getBoundingClientRect().right <= group.getBoundingClientRect().right;
    })()`));
    await clickFocus("右脚");
    assert.equal(await activeFocus(), "右脚");
    console.log("Official SMPL: eight limb focuses, legacy project migration, orbit, picking, and COCO passed.");
  }
} finally {
  browser.kill();
  await closed;
  await rm(profile, { recursive: true, force: true });
}
