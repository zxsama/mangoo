import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import {
  prepareControlledMediaRoot,
  resolveRepositoryRoot,
  validateControlledMediaRoot
} from "./controlled-media.mjs";
import { finalizeNormalOsDiagnostics } from "./harness-run-finalization.mjs";
import {
  collectUnexpectedConsoleErrors,
  collectUnexpectedNetworkProblems,
  collectUnexpectedPhaseAwareNetworkProblems,
  isExpectedTeardownNetworkProblem
} from "./network-diagnostics.mjs";
import { collectStartupDiagnostics, hasControlledRootReceipt } from "./startup-diagnostics.mjs";

const harnessDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(harnessDirectory, "..", "..");
const outputRoot = path.join(repositoryRoot, ".tmp", "visual-check");
const regressionPath = path.join(harnessDirectory, "desktop-ui-regression.mjs");
const exhaustivePath = path.join(harnessDirectory, "desktop-ui-exhaustive-interaction-sweep.mjs");
const libraryDataPath = path.join(repositoryRoot, "apps", "web", "src", "core", "useLibraryData.ts");
const mediaResourcesPath = path.join(repositoryRoot, "apps", "web", "src", "core", "mediaResources.ts");
const previewBitmapSourcePath = path.join(
  repositoryRoot,
  "apps",
  "web",
  "src",
  "features",
  "preview",
  "previewBitmapSource.ts"
);
const overlayCssPath = path.join(repositoryRoot, "apps", "web", "src", "design", "overlays", "overlay.css");
const appearanceFixturePath = path.join(
  repositoryRoot,
  "apps",
  "web",
  "tests",
  "fixtures",
  "overlayAppearanceVisualFixture.tsx"
);

test("desktop harnesses reference existing Web fixture pages", async () => {
  const sources = await Promise.all([regressionPath, exhaustivePath].map((file) => readFile(file, "utf8")));
  const fixtures = new Set(sources.flatMap((source) => source.match(/tests\/fixtures\/[\w./-]+\.html\b/g) ?? []));
  assert.ok(fixtures.size > 0, "expected fixture URLs in the desktop harnesses");
  for (const fixture of fixtures) {
    await access(path.join(repositoryRoot, "apps", "web", fixture));
  }
});

test("script-opened fixture reveal is visual-only, same-origin and owned by each parent", async () => {
  const source = await readFile(path.join(repositoryRoot, "apps", "desktop", "src", "main.ts"), "utf8");
  const start = source.indexOf("function installVisualFixtureLifecycle(");
  const end = source.indexOf("function isVisualHarnessEnabled(", start);
  assert.ok(start >= 0 && end > start);
  assert.equal(source.match(/installVisualFixtureLifecycle\(window\);/g)?.length, 2);
  const javascript = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const makeInstaller = (enabled) => new Function(
    "isVisualHarnessEnabled", `${javascript}; return installVisualFixtureLifecycle;`
  )(() => enabled);
  let createChild;
  let parentDestroyed = false;
  const parent = {
    isDestroyed: () => parentDestroyed,
    webContents: {
      getURL: () => "http://127.0.0.1:51001/#/settings",
      on: (name, callback) => { assert.equal(name, "did-create-window"); createChild = callback; }
    }
  };
  makeInstaller(false)(parent);
  assert.equal(createChild, undefined, "ordinary product startup must not install any popup handler");
  makeInstaller(true)(parent);
  assert.equal(typeof createChild, "function");
  const accepted = "http://127.0.0.1:51001/tests/fixtures/overlay-appearance.html";
  for (const [requested, loaded, destroyed, expected] of [
    [accepted, accepted, false, 1],
    [accepted, "http://127.0.0.1:51001/ordinary.html", false, 0],
    [accepted, "http://127.0.0.1:51002/tests/fixtures/other.html", false, 0],
    ["http://127.0.0.1:51002/tests/fixtures/other.html", accepted, false, 0],
    ["https://127.0.0.1:51001/tests/fixtures/other.html", accepted, false, 0],
    ["http://127.0.0.1:51001/tests/fixtures-other/test.html", accepted, false, 0],
    ["http://127.0.0.1:51001/tests/fixtures/../ordinary.html", accepted, false, 0],
    ["invalid-url", accepted, false, 0],
    [accepted, accepted, true, 0]
  ]) {
    let showCount = 0;
    let finishLoad;
    const child = {
      isDestroyed: () => destroyed,
      show: () => { showCount += 1; },
      webContents: {
        isDestroyed: () => destroyed,
        getURL: () => loaded,
        once: (name, callback) => { assert.equal(name, "did-finish-load"); finishLoad = callback; }
      }
    };
    createChild(child, { url: requested });
    assert.equal(showCount, 0, "must wait until loading settles before revealing a fixture");
    finishLoad?.();
    assert.equal(showCount, expected, `${requested} -> ${loaded}; destroyed=${destroyed}`);
    parentDestroyed = true;
    finishLoad?.();
    assert.equal(showCount, expected, "a retired owner must not reveal its child");
    parentDestroyed = false;
  }
});

test("visual startup requires the exact run and folder without printing a local path", () => {
  const output = [
    { source: "stdout", text: "[mangoo] auto-added ro" },
    { source: "stdout", text: "ot 0cee60cd05dddf709fd8a2e5\r\n" }
  ];
  assert.ok(hasControlledRootReceipt(output, "test-run", "example-root"));
  assert.ok(!hasControlledRootReceipt(output, "another-run", "example-root"));
  assert.ok(!hasControlledRootReceipt(output, "test-run", "another-root"));
  assert.ok(!hasControlledRootReceipt([{ source: "stdout", text: "[mangoo] auto-added root [redacted]" }], "test-run", "example-root"));
});

test("repository root resolves from the harness URL instead of cwd", async () => {
  const harnessUrl = pathToFileURL(regressionPath).href;
  assert.equal(await resolveRepositoryRoot(harnessUrl), repositoryRoot);
});

test("controlled media is generated and validated without preexisting files", async (t) => {
  await mkdir(outputRoot, { recursive: true });
  const visualRoot = await mkdtemp(path.join(outputRoot, "selftest-"));
  t.after(() => rm(visualRoot, { recursive: true, force: true }));
  const first = await prepareControlledMediaRoot(visualRoot, "controlled-run");
  const second = await prepareControlledMediaRoot(visualRoot, "controlled-run");

  assert.equal(path.basename(first.root), "outputs");
  assert.deepEqual(first.files.map((file) => file.relativePath), [
    "landscape-sample.bmp",
    "portrait-sample.bmp",
    path.join("img2img-images", "nested-sample.bmp"),
    path.join("txt2img-images", "txt2img-sample.bmp"),
    ...Array.from({ length: 6 }, (_, index) =>
      path.join("img2img-grids", `grid-sample-${String(index + 1).padStart(2, "0")}.bmp`)
    )
  ]);
  assert.deepEqual(
    first.files.map((file) => file.sha256),
    second.files.map((file) => file.sha256)
  );
  assert.deepEqual(await validateControlledMediaRoot(first.root), first);
});

test("controlled media validation rejects a missing root clearly", async () => {
  const missingRoot = path.join(
    outputRoot,
    `missing-${Date.now()}-${process.pid}`,
    "outputs"
  );
  await assert.rejects(
    validateControlledMediaRoot(missingRoot),
    /controlled media fixture validation failed/i
  );
});

test("Cargo diagnostics preserve pre-finish warnings without treating progress as failures", () => {
  const diagnostics = collectStartupDiagnostics([
    { source: "stdout", text: "Compiling mangoo-core v0.1.0\nFinished `dev` profile [unoptimized + debuginfo] target(s)\n" },
    { source: "stdout", text: "Running `target\\debug\\mangoo-core.exe`\n" },
    { source: "stderr", text: "error: runtime failure\n" }
  ]);

  assert.equal(diagnostics.cargoBuildFinished, true);
  assert.deepEqual(diagnostics.cargoDiagnostics, []);
  assert.deepEqual(diagnostics.runtimeProblems.map(({ line, phase }) => ({ line, phase })), [
    { line: "error: runtime failure", phase: "runtime" }
  ]);

  const failedBuild = collectStartupDiagnostics([
    { source: "stderr", text: "Compiling mangoo-core v0.1.0\nwarning: real build warning\nerror[E0308]: mismatched types\n" }
  ]);
  assert.equal(failedBuild.cargoBuildFinished, false);
  assert.deepEqual(failedBuild.cargoDiagnostics.map(({ line, phase }) => ({ line, phase })), [
    { line: "warning: real build warning", phase: "cargo-build" },
    { line: "error[E0308]: mismatched types", phase: "cargo-build" }
  ]);

  const sequentialBuilds = collectStartupDiagnostics([
    { source: "stderr", text: "Finished `dev` profile [unoptimized + debuginfo] target(s)\n" },
    {
      source: "stderr",
      text: "warning: cached second build warning\nFinished `dev` profile [unoptimized + debuginfo] target(s)\n"
    }
  ]);
  assert.equal(sequentialBuilds.cargoBuildFinished, true);
  assert.deepEqual(sequentialBuilds.cargoDiagnostics.map(({ line, phase }) => ({ line, phase })), [
    { line: "warning: cached second build warning", phase: "cargo-build" }
  ]);
  assert.deepEqual(sequentialBuilds.runtimeProblems, []);
});

test("normal OS finalization waits past 300ms for child close and both raw streams", async () => {
  const events = [];
  const startupProblems = [];
  let resolveChildClose;
  const childClose = new Promise((resolve) => {
    resolveChildClose = resolve;
  });
  const makeStream = (name) => {
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      }
    });
    stream.on("finish", () => events.push(`${name}-finish`));
    stream.on("close", () => events.push(`${name}-close`));
    return stream;
  };
  const stdout = makeStream("stdout");
  const stderr = makeStream("stderr");
  const startedAt = Date.now();
  const diagnostics = await finalizeNormalOsDiagnostics({
    stop: async () => {
      events.push("stop");
      setTimeout(() => {
        events.push("late-output");
        startupProblems.push({ source: "stderr", line: "warning: late shutdown warning" });
        startupProblems.push({ source: "stderr", line: "error: late shutdown error" });
        stderr.write("warning: late shutdown warning\nerror: late shutdown error\n");
      }, 340);
      setTimeout(() => {
        events.push("child-close");
        resolveChildClose({ closeObserved: true, code: 0, signal: null });
      }, 380);
    },
    waitForChildClose: () => childClose,
    outputStreams: [
      { name: "stdout", stream: stdout },
      { name: "stderr", stream: stderr }
    ],
    collect: () => {
      events.push("collect");
      return {
        startupProblems: [...startupProblems],
        hardFailures: startupProblems.map((problem) => problem.line)
      };
    }
  });

  const summary = {
    run: { finalization: diagnostics.finalization },
    startupFailures: diagnostics.startupProblems,
    hardFailures: diagnostics.hardFailures
  };
  assert.ok(Date.now() - startedAt >= 330, "finalization must not use a fixed 300ms cutoff");
  assert.ok(events.indexOf("late-output") > events.indexOf("stop"));
  assert.ok(events.indexOf("child-close") > events.indexOf("late-output"));
  assert.ok(events.indexOf("collect") > events.indexOf("stdout-close"));
  assert.ok(events.indexOf("collect") > events.indexOf("stderr-close"));
  assert.deepEqual(summary.startupFailures.map((problem) => problem.line), [
    "warning: late shutdown warning",
    "error: late shutdown error"
  ]);
  assert.deepEqual(summary.hardFailures, [
    "warning: late shutdown warning",
    "error: late shutdown error"
  ]);
  assert.deepEqual(summary.run.finalization, {
    childCloseObserved: true,
    childExitCode: 0,
    childSignal: null,
    stdoutFinished: true,
    stdoutClosed: true,
    stderrFinished: true,
    stderrClosed: true,
    streamErrors: [],
    complete: true
  });
});

test("normal OS regression uses observed finalization instead of hard-coded booleans", async () => {
  const source = await readFile(regressionPath, "utf8");
  const normalBranchStart = source.indexOf("const integratedTitlebarMain");
  const catchStart = source.lastIndexOf("} catch (error) {");
  const normalBranch = source.slice(normalBranchStart, catchStart);

  assert.ok(normalBranchStart >= 0, "normal desktop regression branch must be present");
  assert.match(normalBranch, /finalizeNormalOsDiagnostics\(\{/);
  assert.match(normalBranch, /waitForChildClose: waitForDevAppClose/);
  assert.match(normalBranch, /outputStreams: outputStreams\(\)/);
  assert.match(normalBranch, /finalization: runDiagnostics\.finalization/);
  assert.doesNotMatch(normalBranch, /childStoppedBeforeDiagnostics: true/);
  assert.doesNotMatch(normalBranch, /outputWaitCompletedBeforeDiagnostics: true/);
});

test("network diagnostics accept only the strict canceled teardown abort", () => {
  const teardownAbort = {
    phase: "teardown",
    status: "loadingFailed",
    errorText: "net::ERR_ABORTED",
    canceled: true
  };
  const scenarioAbort = { ...teardownAbort, phase: "scenario" };
  const httpFailure = { status: 503, url: "http://127.0.0.1:5178/api/assets" };
  const activeAbort = {
    status: "loadingFailed",
    errorText: "net::ERR_ABORTED",
    canceled: false
  };

  assert.equal(isExpectedTeardownNetworkProblem(teardownAbort), true);
  assert.equal(isExpectedTeardownNetworkProblem(scenarioAbort), false);
  assert.equal(isExpectedTeardownNetworkProblem(httpFailure), false);
  assert.equal(isExpectedTeardownNetworkProblem(activeAbort), false);
  assert.deepEqual(
    collectUnexpectedPhaseAwareNetworkProblems([
      scenarioAbort,
      teardownAbort,
      httpFailure,
      activeAbort
    ]),
    [scenarioAbort, httpFailure, activeAbort]
  );
  assert.deepEqual(
    collectUnexpectedNetworkProblems([teardownAbort, httpFailure, activeAbort]),
    [httpFailure, activeAbort]
  );
});

test("console diagnostics preserve raw Electron artifacts but fail every other error", () => {
  const known = [
    "Electron sandboxed_renderer.bundle.js script failed to run",
    "TypeError: Cannot destructure property 'preloadScripts' of 'binding.startupData' as it is null."
  ];
  const unexpected = "TypeError: product overlay crashed";
  assert.deepEqual(collectUnexpectedConsoleErrors([...known, unexpected]), [unexpected]);
  assert.deepEqual(collectUnexpectedConsoleErrors(known), []);
});

test("desktop harnesses have no machine-specific roots and gate diagnostics", async () => {
  const [regressionSource, exhaustiveSource] = await Promise.all([
    readFile(regressionPath, "utf8"),
    readFile(exhaustivePath, "utf8")
  ]);

  for (const source of [regressionSource, exhaustiveSource]) {
    assert.doesNotMatch(source, /["'`]\s*[A-Z]:\\\\(?:Mangoo|AI_Painter)/i);
    assert.match(source, /resolveRepositoryRoot\(import\.meta\.url\)/);
    assert.match(source, /prepareControlledMediaRoot/);
    assert.match(source, /MANGOO_AUTO_LIBRARY_BASE:/);
    assert.match(source, /const webUrl = `http:\/\/127\.0\.0\.1:\$\{await availableLoopbackPort\(0\)\}`/);
  }

  assert.match(regressionSource, /collectRunDiagnostics/);
  assert.match(regressionSource, /cargoDiagnostics/);
  assert.match(regressionSource, /cargoBuildFinished/);
  assert.match(
    regressionSource,
    /unknownStartupProblems = startup\.runtimeProblems\.filter/,
    "successful Cargo diagnostics must remain evidence without failing the runtime startup gate"
  );
  for (const field of [
    "startupProblems",
    "startupFailures",
    "consoleErrors",
    "consoleFailures",
    "networkProblems",
    "networkFailures",
    "scenarioFailures",
    "hardFailures"
  ]) {
    assert.match(regressionSource, new RegExp(`${field}[:,]`));
  }
  assert.match(regressionSource, /MANGOO_VISUAL_DEBUG_PORT.*MANGOO_REMOTE_DEBUG_PORT.*await availableLoopbackPort\(0\)/);
  assert.match(regressionSource, /desktop-ui-regression-\$\{visualRunId\}\.stdout\.log/);
  assert.match(regressionSource, /desktop-ui-regression-\$\{visualRunId\}\.stderr\.log/);
  assert.match(regressionSource, /controlledMedia\.files\.length/);
  assert.match(regressionSource, /await delay\(3000\)/);
  assert.match(regressionSource, /const fallback = window\.setTimeout\(finish, 250\)/);
  assert.match(regressionSource, /window\.clearTimeout\(fallback\)/);
  assert.match(
    regressionSource,
    /const evidenceBefore = await evaluate[\s\S]*?await settingsClient\.send\("Page\.bringToFront"\);\s*await waitFor\(\s*settingsClient,\s*`document\.hasFocus\(\)`[\s\S]*?const pointSettingsSlider = await moveToSelector/
  );
  assert.ok(
    /const pointSettingsSlider = await moveToSelector[\s\S]*?"Settings slider production pointer driver"[\s\S]*?const hoveredSlider = await evaluate[\s\S]*?capsuleHasGlow:[\s\S]*?const appearanceMatrix = await settingsAppearanceMatrix\(settingsClient, client\)/.test(regressionSource),
    "capture the slider capsule highlight after pointer movement and before appearance changes"
  );
  assert.ok(
    /hoveredSlider\.inputHasGlow\s*\|\|\s*!hoveredSlider\.capsuleHasGlow/.test(regressionSource),
    "only the slider capsule should own the pointer highlight"
  );

  assert.doesNotMatch(exhaustiveSource, /buildSummary\(true\)/);
  assert.match(exhaustiveSource, /invoked tree URL/);
  for (const field of ["startupProblems", "consoleFailures", "networkFailures", "finalHardFailures", "failures"]) {
    assert.match(exhaustiveSource, new RegExp(`${field}\\.length`));
  }
  for (const field of ["startupFailures", "consoleFailures", "networkProblems", "networkFailures"]) {
    assert.match(exhaustiveSource, new RegExp(`${field}[:,]`));
  }
  assert.match(exhaustiveSource, /Network\.enable/);
  assert.match(exhaustiveSource, /Network\.requestWillBeSent/);
  assert.match(exhaustiveSource, /Network\.responseReceived/);
  assert.match(exhaustiveSource, /Network\.loadingFailed/);
  assert.match(exhaustiveSource, /Network\.loadingFinished/);
  assert.match(exhaustiveSource, /pendingNetworkRequests\.delete/);
  assert.match(exhaustiveSource, /\^https\?:\\\/\\\/\[\^\/\]\+\\\/api\\\//);
  assert.match(exhaustiveSource, /tile-thumb-ready img/);
  assert.match(exhaustiveSource, /initial library interaction readiness before scenario telemetry/);
  assert.match(exhaustiveSource, /await delay\(3000\);\s*await client\.send\("Network\.enable"\)/);
  assert.match(exhaustiveSource, /await waitForNetworkIdle\("initial library load"\)/);
  assert.match(exhaustiveSource, /await waitForNetworkIdle\(`before invoke selector/);
  assert.match(exhaustiveSource, /collectUnexpectedPhaseAwareNetworkProblems\(networkProblems\)/);
  assert.match(exhaustiveSource, /phase: networkPhase/);
  assert.match(exhaustiveSource, /interaction: networkInteraction/);
  assert.match(
    exhaustiveSource,
    /networkPhase = "teardown";\s*networkInteraction = "shutdown";\s*await stopDevApp\(\)/
  );
  assert.match(exhaustiveSource, /collectUnexpectedConsoleErrors\(consoleErrors\)/);
  assert.match(exhaustiveSource, /finalHardFailures\.push\("console errors"\)/);
  assert.match(exhaustiveSource, /finalHardFailures\.push\("network failures"\)/);
  assert.match(exhaustiveSource, /MANGOO_EXHAUSTIVE_DEBUG_PORT.*await availableLoopbackPort\(0\)/);
  assert.match(exhaustiveSource, /desktop-ui-exhaustive-\$\{visualRunId\}\.stdout\.log/);
  assert.match(exhaustiveSource, /desktop-ui-exhaustive-\$\{visualRunId\}\.stderr\.log/);
  assert.match(exhaustiveSource, /cargoDiagnostics/);
  assert.match(exhaustiveSource, /cargoBuildFinished/);
});

test("thumbnail priority scope changes coalesce without scenario request aborts", async () => {
  const source = await readFile(libraryDataPath, "utf8");
  const start = source.indexOf("const flushThumbnailPriorityScopeSync");
  const end = source.indexOf("const scheduleThumbnailPriorityScopeSync", start);
  const flush = source.slice(start, end);

  assert.ok(start >= 0 && end > start);
  assert.match(
    flush,
    /if \(thumbnailPriorityScopeSyncControllerRef\.current\) \{\s*thumbnailPriorityScopeSyncTrailingPendingRef\.current = true;\s*return;/
  );
  assert.doesNotMatch(flush, /thumbnailPriorityScopeSyncControllerRef\.current\?\.abort\(\)/);
  assert.match(source, /if \(thumbnailPriorityScopeSyncTimerRef\.current === null\) \{\s*openThumbnailScopeSyncWindow\(\);/);
  const reloadStart = source.indexOf("const reloadCurrentMedia");
  const reloadEnd = source.indexOf("const refreshCurrentScanView", reloadStart);
  const reload = source.slice(reloadStart, reloadEnd);
  assert.ok(reloadStart >= 0 && reloadEnd > reloadStart);
  assert.match(reload, /const requestGeneration = \+\+mediaPageGeneration\.current;\s*retireStaleMediaPageRequests\(\)/);
  assert.match(source, /signal: scope\.signal\s*\}/);
  assert.match(source, /mediaPageGeneration\.current[\s\S]*?return;/);
  assert.match(source, /abortAllControllers\(mediaPageControllersRef\.current\)/);
});

test("departed preview consumers keep the shared cacheable request alive", async () => {
  const source = await readFile(mediaResourcesPath, "utf8");
  const start = source.indexOf("function withSharedAbortSignal");
  const end = source.indexOf("function createAbortError", start);
  const sharedAbort = source.slice(start, end);

  assert.ok(start >= 0 && end > start);
  assert.match(sharedAbort, /entry\.activeConsumers = Math\.max\(0, entry\.activeConsumers - 1\)/);
  assert.doesNotMatch(sharedAbort, /entry\.controller\.abort\(\)/);
  assert.match(source, /abortSharedRequests\(inFlightOriginalPreviewRequests\)/);
});

test("preview navigation cancels shared fetch and decode only after the last caller leaves", async () => {
  const source = await readFile(previewBitmapSourcePath, "utf8");
  const start = source.indexOf("export async function requestPreviewBitmap");
  const end = source.indexOf("export function prefetchPreviewBitmap", start);
  const request = source.slice(start, end);

  assert.ok(start >= 0 && end > start);
  assert.match(request, /return attachCallerToInFlight\(existingRequest, options\.signal\)/);
  assert.match(request, /return attachCallerToInFlight\(entry, options\.signal\)/);
  assert.match(request, /getPreviewResource\(media\.id, \{[^}]*signal: controller\.signal/);
  assert.match(request, /aheadPreviewFetchGate\.run\(fetchResource, controller\.signal\)/);
  assert.match(request, /interactivePreviewFetchGate\.run\(fetchResource, controller\.signal\)/);
  assert.match(request, /decodeBlob\(resource\.blob, controller\.signal, key\)/);
  assert.match(source, /entry\.waiters = Math\.max\(0, entry\.waiters - 1\);\s*if \(abortIfEmpty && entry\.waiters === 0\) \{\s*entry\.controller\.abort\(\);/);
});

test("DPI, preference, and appearance checks assert effective production state", async () => {
  const [source, appearanceFixture, overlayCss] = await Promise.all([
    readFile(regressionPath, "utf8"),
    readFile(appearanceFixturePath, "utf8"),
    readFile(overlayCssPath, "utf8")
  ]);

  assert.match(source, /Emulation\.setDeviceMetricsOverride/);
  assert.match(source, /devicePixelRatio/);
  assert.match(source, /protocolVisualViewport/);
  assert.match(source, /effectiveScale/);
  assert.match(source, /CDP timeout:/);
  assert.match(source, /params\.expression/);
  assert.match(source, /page scale factor did not take effect/i);
  assert.match(source, /reduced-motion emulation did not match/i);
  assert.match(source, /reduced-transparency emulation did not match/i);
  assert.match(source, /allBackdropFilters/);
  assert.match(source, /production/);
  assert.match(source, /targetEffectsChanged/);
  assert.match(source, /unaffectedGroups/);
  assert.match(source, /unexpectedChangedPaths/);
  assert.match(source, /requiredSurfaces/);
  for (const surface of [
    "notification-nav",
    "notification-content",
    "field-control",
    "readable-inner",
    "selected-fill",
    "popover",
    "nested",
    "context",
    "media-grid",
    "preview-canvas"
  ]) {
    assert.match(appearanceFixture, new RegExp(`data-appearance-surface=["']${surface}["']`));
  }
  assert.match(appearanceFixture, /<OverlaySelect[^>]*data-appearance-surface="select-element"/);
  assert.match(source, /selectControl: surface\('\.overlay-select-control:has\(\[data-appearance-surface="select-element"\]\)'\)/);
  assert.match(appearanceFixture, /ModalSurface/);
  assert.match(appearanceFixture, /useSecondaryWindowInterfaceStyle/);
  for (const probe of ["popover", "nested", "context", "modal"]) {
    assert.match(appearanceFixture, new RegExp(`data-fallback-probe=["']${probe}["']`));
  }
  assert.match(source, /controlledSolidFallbackEvidence/);
  assert.match(source, /controlledSolidFallbackEvidence[\s\S]*Page\.bringToFront[\s\S]*activateFocusedButtonWithEnter\(fixtureClient\)/);
  assert.match(source, /activateFocusedButtonWithEnter[\s\S]*text: "\\r"[\s\S]*unmodifiedText: "\\r"/);
  assert.match(source, /mangoo-overlay-fixture-modal[\s\S]*solid fallback non-modal keyboard phase/);
  assert.match(source, /solid fallback modal keyboard phase[\s\S]*solid fallback modal keyboard activation/);
  assert.match(appearanceFixture, /open=\{modalOpen\}/);
  assert.match(appearanceFixture, /mangoo-overlay-fixture-modal/);
  assert.match(source, /production-data-overlay-solid-fallback-variable-path/);
  assert.match(source, /solid fallback .* keyboard activation/);
  assert.match(source, /surface\.opaque/);
  assert.match(source, /surface\.readable/);
  assert.match(source, /contrastRatio >= 4\.5/);
  assert.match(source, /opaque: background\.alpha >= 0\.95/);
  assert.match(source, /surface\.backdrop\?\.backgroundAlpha > 0\.01/);
  assert.match(overlayCss, /@supports not[\s\S]*--overlay-solid-fallback-fill/);
  assert.match(overlayCss, /:root\[data-overlay-solid-fallback="forced"\][\s\S]*--overlay-solid-fallback-fill/);
  assert.match(overlayCss, /background: var\(\s*--overlay-solid-fallback-fill/);
  assert.match(overlayCss, /--overlay-solid-fallback-filter/);
});

test("notification fixture navigation focuses before one explicit open handshake", async () => {
  const source = await readFile(regressionPath, "utf8");
  const start = source.indexOf("async function navigate(state)");
  const end = source.indexOf("async function", start + 1);
  const navigateSource = source.slice(start, end < 0 ? source.length : end);
  const focusIndex = navigateSource.indexOf('send("Page.bringToFront")');
  const openIndex = navigateSource.indexOf("notificationPopoverFixture.open()");

  assert.ok(focusIndex >= 0, "navigate must focus the fixture window");
  assert.ok(openIndex > focusIndex, "navigate must explicitly open only after focus");
  assert.equal(navigateSource.match(/notificationPopoverFixture\.open\(\)/g)?.length, 1);
  assert.match(navigateSource, /renderedOpenId/);
});
