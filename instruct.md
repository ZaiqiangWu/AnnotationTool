# Chart DensePose Annotation Tool

Use this tool to draw one bounding box and one mask per image, then match image pixels to points on a 3D SMPL body.

## 1. Start the tool and open your images

If you have the desktop package, double-click **DensePose-Annotation-Tool-Windows-x64.exe** on Windows or **DensePose Annotation Tool.app** on macOS. It opens the annotation interface in your default browser. Keep the launcher window open while you work and save your progress before closing it. In the portable Windows launcher, choose **Cancel** to quit or **Retry** to reopen the browser.

### Start from source

From the repository root, activate the project's Conda environment and start the local server.

```bash
conda activate highresdp
python -B AnnotaionTool/tools/serve.py
```

Open `http://127.0.0.1:8765/` on the server computer. On another computer on the same network, open `http://SERVER-LAN-IP:8765/` with the server computer's LAN address. Keep the terminal running while you work. To restrict access to the server computer, add `--host 127.0.0.1`. The official SMPL reference loads automatically. **Test only** indicates that the synthetic model is in use.

For one-command HTTPS startup, run `./start_annotation_webui.sh` from the repository root, or add `--https` to the Python command. OpenSSL generates a self-signed certificate on first launch and reuses it on subsequent launches. Open the HTTPS address shown in the terminal. Browsers may prompt you to trust the certificate. To use an existing trusted certificate, pass `--certfile /path/to/cert.pem --keyfile /path/to/key.pem`. Use Chrome or Edge for direct saves to the same client file. Plain LAN HTTP supports downloading the JSON.

Click **Open Image Folder** in the sidebar and choose the folder containing the originals. The tool reads PNG, JPEG, and WebP files locally, skipping subfolders and filenames that start with a dot. The image list shows about four images at a time. Use the mouse wheel over the list or drag its scrollbar to browse and select an image. The **Character Image** is on the left and the **Body Reference** is on the right.

## 2. Draw and adjust the bounding box

1. Select **Draw Bounding Box** and drag around the person in the image. Releasing the pointer opens adjustment mode.
2. Drag inside the box to move it. Drag an edge to resize along one axis or a corner to resize along both axes. For keyboard adjustments, select **Whole box** or an edge and use the arrow keys to move it by one image pixel. Hold **Shift** to move by ten pixels.
3. Click **Confirm** at the lower-right corner of the box to apply it. Click **Cancel** or press **Esc** to discard the draft and draw another box.

## 3. Draw the mask

Select **Edit Mask** and choose a tool.

- **Grayscale Threshold** can generate an initial mask from the original image. Set **Threshold** from 0 to 255 and choose **Above threshold** or **Below threshold** for the foreground. The default selects pixels brighter than 10. Pixels equal to the threshold and fully transparent pixels are excluded. **Generate Mask** replaces the current mask, and **Undo** restores the previous one.
- **Brush** adds foreground as you drag. **Eraser** removes foreground as you drag. Use **Diameter** to set the tool size in image pixels, or hold **Ctrl** and scroll over the image. Scroll up for a larger diameter and down for a smaller one.
- **Polygon** lets you trace an outline by clicking vertices. Choose **Add to mask** or **Erase from mask** under **Operation**. After placing at least three vertices, click the first vertex, press **Enter**, or click **Close Polygon** to apply the edit. Press **Esc** to discard the open polygon.

Toggle **Show mask overlay** to inspect the image with or without the mask preview.

## 4. Mark and correct correspondences

1. After confirming the box, choose **Mark Correspondences**. Click a pixel inside the box on the left, then click the matching point on the visible 3D body surface on the right. The pair appears in the **Correspondences** table.
2. Drag the 3D model to rotate it. Use **View** for the front, back, or side presets. Use **Focus** to zoom in on the head, torso, or an individual arm, hand, leg, or foot. Left and right refer to the model's own sides. You can change the view after selecting an image pixel and then finish the same pair.
3. To correct a pair, select its numbered marker or its ID in the table. Choose **Move Reference Point** and click a new point on the 3D surface to keep the original image pixel. Choose **Move Image Point** to change the image pixel, or **Delete Point** to remove the pair.

In either viewport, scroll to zoom and right-drag to pan. You can also use the zoom buttons and **Fit** below each viewport. **Undo** or **Ctrl+Z** (**Cmd+Z** on macOS) reverts the most recent edit on the current image. While tracing a polygon, it removes the most recent vertex first.

## 5. Check, save, and resume progress

The **Completion** percentage and progress bar update as you work. An image counts as annotated when it has a confirmed bounding box, a mask, and at least one correspondence. Review any points flagged outside the box before finishing an image.

- **Save Progress as JSON** writes the progress on the computer running the browser. In a browser with local file saving, the first save asks you to choose a file and later saves in the same page update that file. Loading another project resets the selected save file. On plain LAN HTTP or in a browser without the file picker, each save downloads a JSON file instead. An asterisk indicates unsaved annotation changes.
- To resume later, open the original image folder first, then click **Load Progress from JSON** and select the saved file. The tool checks filenames, dimensions, and image contents before restoring the annotations.

Keep the original images alongside the progress JSON when sharing or archiving your work. The JSON stores annotations separately from the image files.

## Build a desktop package

For the PyInstaller builds, run the builder on Windows for the Windows executable or on macOS for the Mac application. Use a native Python environment for the target operating system and architecture. The example uses the project's Conda environment.

```bash
conda activate highresdp
conda install numpy scipy tk
python -m pip install "pyinstaller>=6,<7"
python -B AnnotaionTool/tools/build_desktop.py
```

Find the Windows executable or macOS app in `AnnotaionTool/local/desktop/dist`. The builder includes the local SMPL reference and generates it if necessary. The finished package needs a WebGL-capable browser and can run offline without Python or Conda installed on the recipient's machine.

To build the portable Windows x64 executable on a Mac, run `python -B AnnotaionTool/tools/build_windows_portable.py` from the repository root. The first build downloads and verifies the embedded Windows Python distribution and 7-Zip components. It writes `DensePose-Annotation-Tool-Windows-x64.exe` to the same output directory.

The build does not set up release signing or macOS notarization. Before distributing the package, confirm that your SMPL asset license permits sharing the bundled reference.
