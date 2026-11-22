import { app, BrowserWindow } from "electron";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

async function main() {
  const url = process.argv[2];
  const reportDir = process.env.NOTEBOOK_READER_REPORT;
  app.setPath("userData", path.join(reportDir, "profile"));
  const outcomes = {};
  const warnings = [];
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 900, height: 720,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  const contents = window.webContents;
  contents.debugger.attach("1.3");
  const send = (method,params = {}) => contents.debugger.sendCommand(method,params);
  async function frameAccessibility() {
    // In production Chromium can assign the opaque iframe its own renderer target.
    const { targetInfos } = await send("Target.getTargets");
    const target = targetInfos.find(item => item.type === "iframe" && item.url === "about:srcdoc");
    if (target) {
      const { sessionId } = await send("Target.attachToTarget",{targetId:target.targetId,flatten:true});
      try { return (await contents.debugger.sendCommand("Accessibility.getFullAXTree",{},sessionId)).nodes; }
      finally { await send("Target.detachFromTarget",{sessionId}); }
    }
    const { frameTree } = await send("Page.getFrameTree");
    const frame = frameTree.childFrames?.find(item => item.frame.name === "mangoo-notebook-preview")?.frame;
    return frame ? (await send("Accessibility.getFullAXTree",{frameId:frame.id})).nodes : [];
  }
  contents.on("console-message", ({ level, message }) => { if (level === "warning" || level === "error" || message?.includes("Warning:")) warnings.push(message); });
  const read = expression => contents.executeJavaScript(expression);
  async function wait(probe, label) {
    const end = Date.now() + 9000;
    let last;
    while (Date.now() < end) {
      try { const result = await probe(); if (result) return result; } catch (e) { last = e; }
      const error = await read("document.querySelector('[role=alert]')?.textContent");
      if (error) throw Error(error);
      await delay(40);
    }
    throw Error(label + " " + String(last || "") + " / " + await read("document.body.innerText.slice(-180)"));
  }
  try {
    await window.loadURL(url);
    await wait(() => read("typeof window.showReader === 'function'"), "reader fixture");
    const resources = await read("window.checkReaderResources()");
    const cases = {
      "writer.docx": ["Notebook Word fixture"], "writer.doc": ["Notebook Word fixture"],
      "writer.odt": ["Notebook Word fixture"], "writer.rtf": ["Notebook Word fixture"], "writer.docm": ["Notebook Word fixture"],
      "ledger.xlsx": ["Northern stock", "Southern stock"], "ledger.xls": ["Northern stock", "Southern stock"],
      "ledger.ods": ["Northern stock", "Southern stock"], "ledger.xlsm": ["Northern stock", "Southern stock"],
      "slides.pptx": ["First plate", "Second plate"], "slides.ppt": ["First plate", "Second plate"],
      "slides.odp": ["First plate", "Second plate"], "slides.pptm": ["First plate", "Second plate"],
      "book.epub": ["第一章样本", "第二章样本"], "preview-budget.epub": [], "cjk.pdf": [],
      "reference.txt": ["Text <fixture> & 中文"], "trace.log": ["Log line <two>"], "catalog.csv": ["Sample entry,42"],
      "settings.json": ["Notebook settings"], "article.md": ["Markdown fixture"], "article.markdown": ["Markdown fixture"],
      "article.html": ["HTML fixture"], "article.htm": ["HTML fixture"], "pixel.png": []
    };
    const missingSamples = JSON.parse(process.env.NOTEBOOK_READER_MISSING ?? "[]");
    for (const [filename, pages] of Object.entries(cases)) {
      if (missingSamples.includes(filename)) continue;
      try {
        await read(`window.showReader(${JSON.stringify(filename)})`);
        await wait(() => read(`document.querySelector('.notebook-reader')?.ariaLabel === ${JSON.stringify(filename)}`), filename);
        if (filename === "preview-budget.epub") {
          await wait(() => read("document.querySelector('[role=alert]')?.innerText.includes('可下载原文件')"), "oversized EPUB fallback");
          assert.ok(await read("(() => { const link = document.querySelector('a[download]'); return link?.ariaLabel.includes('preview-budget.epub') && link.title && link.querySelector('svg') && !link.textContent.trim(); })()"), "original download has an icon and a file-specific name");
          const destination = path.join(reportDir, filename);
          const download = new Promise((resolve, reject) => {
            const deadline = setTimeout(() => reject(Error("Original file download timed out")), 9000);
            contents.session.once("will-download", (_event, item) => {
              item.setSavePath(destination);
              item.once("done", (_done, state) => {
                clearTimeout(deadline);
                if (state === "completed") resolve(); else reject(Error(state));
              });
            });
          });
          await Promise.all([download, read("document.querySelector('a[download]').click()")]);
          const source = await fetch(new URL("/reader-fixtures/" + filename, url));
          assert.deepEqual(await readFile(destination), Buffer.from(await source.arrayBuffer()), "unmodified EPUB download");
          outcomes[filename] = { ok: true, previewFallback: true, originalVerified: true };
        } else if (filename === "pixel.png") {
          await wait(() => read("document.querySelector('.notebook-reader img[alt=\"pixel.png\"]')?.naturalWidth === 1"), "PNG decoded");
          outcomes[filename] = { ok: true, decodedImage: true };
        } else if (filename === "cjk.pdf") {
          const ink = `(() => {
            const c = document.querySelector('canvas');
            if (!c || c.width < 1 || document.querySelector('.notebook-pdf-viewport')?.getAttribute('aria-busy') !== 'false') return false;
            const pixels = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
            let dark=0; for(let i=0;i<pixels.length;i+=4) if(pixels[i]<80 && pixels[i+3]>200) dark++;
            return dark>40 ? dark : false;
          })()`;
          const first = await wait(() => read(ink), "CJK PDF ink");
          await writeFile(path.join(reportDir,"cjk-page.png"), (await contents.capturePage()).toPNG());
          const pdfButton = label => `document.querySelector('.notebook-pdf button[aria-label=${JSON.stringify(label)}]')`;
          const clickPdf = label => read(`${pdfButton(label)}.click()`);
          // Completion is independent of glyph size: at 25% the same CJK sample
          // can have fewer than 40 deep-black pixels after antialiasing.
          const readyPdf = () => wait(() => read(`(() => {
            const c = document.querySelector('.notebook-pdf canvas');
            return c && c.width > 0 && c.height > 0 &&
              document.querySelector('.notebook-pdf-viewport')?.getAttribute('aria-busy') === 'false';
          })()`), "PDF completed current render");
          const geometry = () => read(`(() => {
            const canvas = document.querySelector('.notebook-pdf canvas'), viewport = document.querySelector('.notebook-pdf-viewport');
            const bounds = document.querySelector('.notebook-pdf').getBoundingClientRect();
            return { width: canvas.getBoundingClientRect().width, height: canvas.getBoundingClientRect().height,
              pixels: canvas.width * canvas.height, viewportWidth: viewport.clientWidth, viewportHeight: viewport.clientHeight,
              scrollWidth: viewport.scrollWidth, scrollHeight: viewport.scrollHeight,
              zoom: document.querySelector('.notebook-pdf output').textContent,
              controlsReachable: [...document.querySelectorAll('.notebook-pdf button')].every(button => {
                const rect = button.getBoundingClientRect(); return rect.left >= bounds.left && rect.right <= bounds.right;
              }) };
          })()`);
          await clickPdf("下一页");
          const second = await wait(async () => {
            if (!await read("document.querySelector('canvas')?.ariaLabel === 'PDF 第 2 页'")) return false;
            const count = await read(ink); return count && count !== first ? count : false;
          }, "second PDF page");
          await read("document.getElementById('root').style.width = '280px'");
          await wait(async () => { const g = await geometry(); return g.width <= g.viewportWidth + 1 && g.width > 200 && g.viewportWidth < 280 && await read(ink); }, "narrow fit width");
          const fit = await geometry();
          assert.ok(fit.controlsReachable, "PDF toolbar wraps inside narrow reader");
          await clickPdf("实际大小（100%）"); await readyPdf();
          const actual = await geometry();
          assert.equal(actual.zoom, "100%");
          assert.ok(Math.abs(actual.width - 400) < 1, "actual size converts PDF points to CSS pixels");
          assert.ok(actual.width > fit.width && actual.scrollWidth > actual.viewportWidth, "actual size is not CSS-shrunk to fit");
          for (let step = 0; step < 12; step++) await clickPdf("放大 PDF");
          await readyPdf();
          const enlarged = await geometry();
          assert.equal(enlarged.zoom, "400%");
          assert.ok(await read(`${pdfButton("放大 PDF")}.disabled`), "maximum zoom bound");
          assert.ok(enlarged.width > actual.width && enlarged.scrollHeight > enlarged.viewportHeight, "zoom grows real canvas layout in both axes");
          assert.ok(enlarged.pixels <= 8 * 1024 * 1024, "canvas backing memory stays bounded");
          assert.ok(await read(`(() => { const v = document.querySelector('.notebook-pdf-viewport'); v.scrollLeft = v.scrollWidth; v.scrollTop = v.scrollHeight; return v.scrollLeft > 0 && v.scrollTop > 0; })()`), "both page edges reachable by scroll");
          await clickPdf("上一页"); await readyPdf();
          assert.ok(await read("document.querySelector('.notebook-pdf-viewport').scrollTop === 0 && document.querySelector('.notebook-pdf-viewport').scrollLeft === 0"), "a new page starts at its top left after inspecting a zoomed page edge");
          assert.equal((await geometry()).zoom, "400%", "page navigation retains chosen zoom");
          assert.ok(await read("document.querySelector('canvas').ariaLabel === 'PDF 第 1 页'"));
          for (let step = 0; step < 7; step++) await clickPdf("缩小 PDF");
          await readyPdf();
          const expectedPixels = await read("document.querySelector('.notebook-pdf canvas').toDataURL()");
          for (let step = 0; step < 8; step++) await clickPdf("缩小 PDF");
          await readyPdf();
          assert.equal((await geometry()).zoom, "25%");
          assert.ok(await read(`${pdfButton("缩小 PDF")}.disabled`), "minimum zoom bound");
          const minimumZoomPixels = await read(`(() => {
            const c = document.querySelector('.notebook-pdf canvas');
            const pixels = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
            let dark = 0, nonWhite = 0;
            for (let i = 0; i < pixels.length; i += 4) {
              if (pixels[i + 3] > 200 && pixels[i] < 80) dark++;
              if (pixels[i + 3] > 200 && pixels[i] < 250) nonWhite++;
            }
            return { width: c.width, height: c.height, dark, nonWhite };
          })()`);
          assert.ok(minimumZoomPixels.nonWhite > 0, "minimum zoom still paints visible glyphs");
          // Frame-separated changes start actual PDF.js work before cancelling it.
          for (let step = 0; step < 8; step++) {
            await clickPdf("放大 PDF");
            await clickPdf(step % 2 ? "上一页" : "下一页");
            await read("new Promise(resolve => requestAnimationFrame(resolve))");
          }
          await readyPdf();
          assert.equal((await geometry()).zoom, "225%");
          assert.ok(await read("document.querySelector('canvas').ariaLabel === 'PDF 第 1 页'"), "only final page publishes pixels");
          assert.equal(await read("document.querySelector('.notebook-pdf canvas').toDataURL()"), expectedPixels, "rapid page/zoom rendering publishes the final page pixels");
          await clickPdf("适合宽度");
          await readyPdf();
          assert.ok((await geometry()).width <= fit.viewportWidth + 1, "fit-width can be restored");
          await clickPdf("下一页");
          await read("window.hideReader()");
          await delay(100);
          assert.deepEqual(await read("window.readerErrors"), [], "rapid rendering and unmount leave no uncaught errors");
          assert.ok(!warnings.some(message => /RenderingCancelledException|same canvas during multiple render/.test(message)));
          await read("document.getElementById('root').style.width = ''");
          outcomes[filename] = { ok: true, ink: [first, second], fit, actual, enlarged, minimumZoomPixels, zoomBounds: [25, 400], rapidRenderAndUnmount: true };
        } else {
          for (const [index, expected] of pages.entries()) {
            if (index) await read(`(()=>{const s=document.querySelector('select');s.value='${index}';s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
            await wait(async () => {
              if (!await read(`document.querySelector('.notebook-reader iframe')?.title === ${JSON.stringify(filename)}`)) return false;
              // Inspect the accessibility tree of the painted page without executing script in its sandbox.
              const nodes = await frameAccessibility();
              if (!nodes.some(n => n.role?.value === "StaticText" && n.name?.value.includes(expected))) return false;
              return filename !== "book.epub" || index === 0 || nodes.some(n => n.role?.value === "image" && n.name?.value === "点");
            }, expected);
          }
          outcomes[filename] = { ok: true, pages };
        }
      } catch (cause) { outcomes[filename] = { ok: false, error: String(cause) }; }
      console.log(filename, JSON.stringify(outcomes[filename]));
    }
    await writeFile(path.join(reportDir, "report.json"), JSON.stringify({ outcomes, warnings, resources, missingSamples }, null, 2));
    if (path.basename(reportDir) === "production") assert.ok(resources.every(item => item.cache.includes("immutable")));
    assert.ok(Object.values(outcomes).every(item => item.ok));
  } catch (cause) { console.error(cause); process.exitCode = 1; }
  finally { window.destroy(); app.exit(process.exitCode || 0); }
}
main().catch(error => { console.error(error); app.exit(1); });
