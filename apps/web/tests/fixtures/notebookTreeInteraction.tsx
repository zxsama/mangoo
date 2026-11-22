import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { NotebookFolder, NotebookTree, NoteSummary } from "@mangoo/core-client";
import { OverlayProvider } from "@mangoo/web/plugin-host";
import { NotebookIndex } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/NotebookIndex";
import type { NotebookNotice } from "../../../../bundled-plugins/com.mangoo.notebook/src/web/notebookNotifications";

const addCommands = { createNote() {}, importFiles() {}, importFolder() {} };

export async function testNotebookTreeMoves() {
  await testNotebookTreeGeometry();
  await testNotebookTreeDragMoves();
  await testNotebookTreeRecovery();
}

async function testNotebookTreeGeometry() {
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "position:fixed;z-index:10000;top:0;left:0;width:280px;height:350px;display:flex";
  const root = createRoot(host);
  const libraryId = "tree-geometry-fixture";
  let tree: NotebookTree = {
    folders: [
      { id: "shelf", name: "Shelf", parentId: null, revision: 1 },
      { id: "box", name: "Box", parentId: "shelf", revision: 1 },
      { id: "tray", name: "Tray", parentId: "shelf", revision: 1 },
      { id: "leaf", name: "Leaf", parentId: "box", revision: 1 },
    ],
    noteParents: { first: "box", last: "box" },
    appearances: {
      shelf: { icon: null, color: "#379de0" }, box: { icon: null, color: "#ed9746" },
      leaf: { icon: null, color: "#76bf78" }, last: { icon: null, color: "#b55dd0" },
    },
  };
  const notes: NoteSummary[] = ["first", "last", "loose"].map(id => ({
    id, title: id === "loose" ? "loose notebook entry with a long descriptive filename" : id,
    format: "markdown", createdAt: 1, updatedAt: 1, revision: 1,
  }));
  const render = (search = "") => root.render(<OverlayProvider><NotebookIndex options={{ libraryId, contextRevision: 1 }} tree={tree}
    rows={notes.filter(note => note.title.includes(search))} noteCount={notes.length} canAdd addCommands={addCommands}
    busy={false} search={search} folderId={null} selectFolder={() => {}} choose={() => {}} refresh={async () => {}} onNotify={() => {}} /></OverlayProvider>);
  const row = (id: string) => host.querySelector<HTMLButtonElement>(`[data-folder-id="${id}"],[data-note-id="${id}"]`);
  const rect = (id: string, selector?: string) => {
    const element = selector ? row(id)?.querySelector(selector) : row(id);
    if (!element) throw Error("Missing " + id + " " + (selector ?? "row"));
    return element.getBoundingClientRect();
  };
  const near = (a: number, b: number, reason: string) => {
    if (Math.abs(a - b) > 1) throw Error(reason + ": " + a + " vs " + b);
  };
  const centerX = (r: DOMRect) => r.left + r.width / 2;
  const icon = (id: string) => rect(id, ":scope > svg");
  const outerPixelEdges = (id: string, selector = ":scope > svg") => {
    const svg = row(id)!.querySelector<SVGSVGElement>(selector)!;
    const box = svg.getBBox(), matrix = svg.getScreenCTM()!;
    const bounds = rect(id);
    const start = new DOMPoint(box.x, box.y).matrixTransform(matrix);
    const bottom = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(matrix).y;
    return {
      left: bounds.left + Math.floor(start.x - bounds.left + 0.001),
      top: bounds.top + Math.floor(start.y - bounds.top + 0.001),
      bottom: bounds.top + Math.ceil(bottom - bounds.top - 0.001),
    };
  };
  const gradientStops = (gradient: string) => {
    // Keep nested round(), calc() and color functions intact when extracting stop positions.
    const stops: string[] = [];
    let depth = 0, token = "";
    for (const ch of gradient.slice(gradient.indexOf("(") + 1, -1) + ",") {
      if (depth === 0 && (ch === "," || /\s/.test(ch))) {
        if (token && CSS.supports("top", token)) stops.push(token);
        token = "";
      } else {
        token += ch;
        if (ch === "(") depth++;
        if (ch === ")") depth--;
      }
    }
    return stops;
  };
  const expectOpticalGap = (gap: number, where: string) => {
    if (!Number.isFinite(gap) || Math.abs(gap - 6) > 0.05) throw Error(where + ": expected 6px, measured " + gap);
  };
  const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const paintedRail = (rail: Element) => {
    const bounds = rail.getBoundingClientRect(), style = getComputedStyle(rail);
    const clipsPadding = style.backgroundClip === "content-box";
    return {
      top: bounds.top + (clipsPadding ? parseFloat(style.paddingTop) : 0),
      bottom: bounds.bottom - (clipsPadding ? parseFloat(style.paddingBottom) : 0),
    };
  };
  const scope = (owner: string) => `.nb-tree-scope[data-guide-owner="${owner}"]`;
  const scopes = (id: string, owners: string[], terminal: string[] = [], continuesToSibling?: string) => {
    const elements = Array.from(row(id)!.querySelectorAll<HTMLElement>(".nb-tree-scope"));
    if (elements.map(el => el.dataset.guideOwner).join() !== owners.join()) throw Error("Wrong folder scopes at " + id);
    for (const [i, owner] of owners.entries()) {
      const el = elements[i];
      const line = el.getBoundingClientRect(), bounds = rect(id), ending = terminal.includes(owner);
      const connects = owner === continuesToSibling;
      if (el.dataset.level !== String(i + 1) || (el.dataset.terminal === "true") !== ending ||
          (el.dataset.connectsNext === "true") !== connects || line.width !== 1) {
        throw Error("Wrong level, endpoint or width on " + owner + " scope at " + id);
      }
      near(centerX(line), centerX(icon(owner)), "Scope missed its folder icon column at " + id);
      if (getComputedStyle(el).getPropertyValue("--nb-guide-color").trim() !== tree.appearances?.[owner]?.color) {
        throw Error("Wrong folder color on " + owner + " scope at " + id);
      }
      near(bounds.top, line.top, "Scope detached above " + id);
      near(ending && !connects ? bounds.top + bounds.height / 2 : bounds.bottom, line.bottom, "Wrong scope endpoint at " + id);
      const elbow = getComputedStyle(el, "::after");
      if ((!ending || i < owners.length - 1) && elbow.content !== "none" && elbow.display !== "none") {
        throw Error("Unexpected elbow on " + owner + " scope at " + id);
      }
    }
  };
  const checkJoin = (previous: string, next: string, owner: string) => {
    const joins = row(next)!.querySelectorAll<HTMLElement>(".nb-tree-join");
    if (joins.length !== 1 || joins[0].dataset.guideOwner !== owner) throw Error("Wrong incoming sibling line at " + next);
    const rail = row(previous)!.querySelector(scope(owner) + '[data-terminal="true"][data-connects-next="true"]');
    if (!rail) throw Error("Missing outbound sibling line at " + previous);
    const line = joins[0].getBoundingClientRect(), continuation = rail.getBoundingClientRect(), glyph = icon(next);
    near(continuation.bottom, rect(previous).bottom, "Outgoing line stopped early at " + previous);
    near(line.top, rect(next).top, "Incoming line missed row top at " + next);
    near(line.top, continuation.bottom, "Vertical gap between " + previous + " and " + next);
    const sourceBottom = paintedRail(rail).bottom;
    if (line.height > 0 && Math.abs(sourceBottom - line.top) > 0.05) {
      throw Error("Painted sibling line breaks before " + next);
    }
    expectOpticalGap(outerPixelEdges(next).top - (line.height > 0 ? line.bottom : sourceBottom), "Incoming line above " + next);
    near(centerX(line), centerX(continuation), "Sibling line changed column at " + next);
    near(centerX(line), centerX(glyph), "Sibling line missed the icon center at " + next);
    if (line.width !== 1 || getComputedStyle(joins[0]).backgroundColor !== getComputedStyle(rail).color) {
      throw Error("Sibling line lost the source folder's stroke at " + next);
    }
  };
  const settle = async (condition: () => unknown, reason: string) => {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await new Promise(done => setTimeout(done, 15));
    }
    throw Error(reason);
  };
  try {
    render();
    await settle(() => row("shelf"), "Geometry fixture did not mount");
    const materialIcon = (id: string) => row(id)?.querySelector<SVGSVGElement>(":scope > svg")?.dataset.materialIcon;
    if (materialIcon("shelf") !== "folder") throw Error("Collapsed root folder lost its default folder artwork");
    row("shelf")!.click();
    await settle(() => row("box"), "Missing child folder");
    if (materialIcon("shelf") !== "folder-open" || materialIcon("box") !== "folder") {
      throw Error("Expanded and collapsed folders must show their corresponding Material artwork");
    }
    const closedHeight = rect("box").height;
    row("box")!.click();
    await nextFrame();
    const order = ["shelf", "box", "leaf", "first", "last", "tray", "loose"];
    for (const id of order) {
      const expectedHeight = row(id)!.hasAttribute("data-folder-id") ? 27 : 26;
      if (rect(id).height !== expectedHeight) throw Error(id + " should be " + expectedHeight + "px high");
    }
    if (closedHeight !== rect("box").height) throw Error("Expanding a folder changed its height");
    for (let i = 1; i < order.length; i++) {
      near(rect(order[i - 1]).bottom, rect(order[i]).top, "Unexpected gap or overlap before " + order[i]);
    }
    near(rect("box", "strong").left, rect("tray", "strong").left, "Sibling folder labels are misaligned");
    near(icon("leaf").left, icon("first").left, "Leaf folder and note icons need a shared column");
    near(rect("leaf", "strong").left, rect("first", "strong").left, "Leaf folder and note labels need a shared column");
    if (row("leaf")?.querySelector(".nb-tree-disclosure svg") || row("tray")?.querySelector(".nb-tree-disclosure svg")) {
      throw Error("Empty folders should leave the disclosure slot clear");
    }
    if (host.querySelector(".nb-tree-guide, .nb-tree-scope-start")) throw Error("Duplicate branch or caret stem");
    const stemFor = (id: string, childId: string) => {
      const stems = row(id)!.querySelectorAll<HTMLElement>(".nb-tree-stem");
      if (stems.length !== 1 || stems[0].dataset.guideOwner !== id) throw Error("Expected one icon stem for " + id);
      const line = stems[0].getBoundingClientRect();
      const childRail = row(childId)!.querySelector(scope(id))!;
      const childTop = paintedRail(childRail).top;
      if (line.height > 0 && Math.abs(line.bottom - childTop) > 0.05) {
        throw Error("Painted stem does not reach " + childId);
      }
      expectOpticalGap((line.height > 0 ? line.top : childTop) - outerPixelEdges(id).bottom, "Stem below " + id);
      near(centerX(line), centerX(icon(id)), "Stem did not start at the icon center on " + id);
      return line;
    };
    const stem = stemFor("shelf", "box"), nestedStem = stemFor("box", "leaf");
    near(centerX(stem), centerX(icon("shelf")), "Shelf stem missed its folder icon");
    near(centerX(stem), centerX(rect("box", ".nb-tree-disclosure svg")), "Child disclosure missed the parent's stem");
    near(centerX(nestedStem), centerX(icon("box")), "Box stem missed its folder icon");
    near(centerX(nestedStem) - centerX(stem), 18, "Unexpected indentation at normal sidebar width");
    near(icon("shelf").left - rect("shelf").left, 17, "Root icon left an extra disclosure column");
    const checkDisclosure = (id: string, gap: number) => {
      const button = row(id)!, bounds = rect(id), arrow = rect(id, ".nb-tree-disclosure svg"), glyph = icon(id);
      near(arrow.width, 11, "Unexpected disclosure size at " + id);
      near(glyph.width, 17, "Unexpected icon size at " + id);
      near(glyph.left - arrow.right, gap, "Unexpected disclosure-to-icon gap at " + id);
      const artwork = rect(id, ".nb-tree-disclosure svg path");
      const rail = button.querySelector<HTMLElement>(".nb-tree-scope[data-disclosure]");
      if (rail) {
        const arrowEdges = outerPixelEdges(id, ".nb-tree-disclosure svg");
        const railBounds = rail.getBoundingClientRect();
        if (rail.hasAttribute("data-terminal") && !rail.hasAttribute("data-connects-next")) {
          expectOpticalGap(arrowEdges.top - railBounds.bottom, "Final rail above disclosure at " + id);
        } else {
          const gradient = getComputedStyle(rail).backgroundImage;
          const stops = gradientStops(gradient);
          if (stops.length !== 4 || !/transparent|rgba\(0, 0, 0, 0\)/.test(gradient)) {
            throw Error("Missing hard transparent stops around disclosure at " + id + ": " + gradient);
          }
          const probe = document.createElement("span");
          probe.style.position = "absolute";
          rail.appendChild(probe);
          try {
            for (const [index, stop] of stops.entries()) {
              probe.style.top = stop;
              const y = probe.getBoundingClientRect().top;
              expectOpticalGap(index < 2 ? arrowEdges.top - y : y - arrowEdges.bottom, "Disclosure rail stop " + index + " at " + id);
            }
          } finally { probe.remove(); }
        }
      }
      if (Math.abs(centerX(artwork) - centerX(arrow)) > 0.05 ||
          Math.abs(artwork.top + artwork.height / 2 - (bounds.top + bounds.height / 2)) > 0.05 ||
          (rail && Math.abs(centerX(artwork) - centerX(rail.getBoundingClientRect())) > 0.05)) {
        throw Error("Painted chevron missed its row center or one-pixel rail at " + id);
      }
      if (arrow.left < bounds.left || arrow.right > bounds.right ||
          getComputedStyle(button).gridTemplateColumns.trim().split(/\s+/).length !== 3) {
        throw Error("Disclosure needs to fit in the row gutter outside the icon, title and metadata tracks at " + id);
      }
    };
    for (const id of ["shelf", "box"]) checkDisclosure(id, 4);
    scopes("box", ["shelf"]);
    for (const id of ["leaf", "first"]) scopes(id, ["shelf", "box"]);
    scopes("last", ["shelf", "box"], ["box"]);
    scopes("tray", ["shelf"], ["shelf"]);
    scopes("loose", []);
    const originalAppearances = tree.appearances;
    tree = { ...tree, appearances: { ...originalAppearances,
      box: { icon: "archive", color: "#ed9746" } } };
    render();
    await settle(() => row("box")?.querySelector('[data-identity-icon="archive"]'), "Custom folder icon did not render");
    stemFor("box", "leaf");
    tree = { ...tree, appearances: { ...originalAppearances, box: { icon: "code", color: "#ed9746" } } };
    render();
    await settle(() => row("box")?.querySelector('[data-identity-icon="code"]'), "Tall custom folder icon did not render");
    if (outerPixelEdges("box").bottom + 6 <= rect("box").bottom || stemFor("box", "leaf").height !== 0) {
      throw Error("Tall folder icon should inset the first child rail");
    }
    tree = { ...tree, appearances: originalAppearances };
    render();
    await settle(() => materialIcon("box") === "folder-open", "Reset did not restore the expanded folder artwork");
    for (const id of order) {
      if (row(id)!.querySelector(".nb-tree-join")) throw Error("Unexpected incoming sibling line at " + id);
    }
    near(stem.bottom, rect("box", scope("shelf")).top, "Shelf scope did not meet its first child");
    if (getComputedStyle(row("box")!.querySelector(".nb-tree-disclosure")!).color !== "rgb(237, 151, 70)" ||
        getComputedStyle(row("last")!.querySelector(scope("box"))!).getPropertyValue("--nb-guide-color").trim() !== "#ed9746") {
      throw Error("Folder chevron or note branch used another item's color");
    }
    near(nestedStem.bottom, rect("leaf", scope("box")).top, "Nested stem does not reach its first child");
    near(rect("leaf", scope("box")).bottom, rect("first", scope("box")).top, "Nested rail breaks before the first note");
    near(rect("first", scope("box")).bottom, rect("last", scope("box")).top, "Nested rail breaks before the last note");
    const checkTerminal = (id: string, parentId: string, level: number) => {
      const selector = scope(parentId) + `[data-level="${level}"][data-terminal="true"]`;
      const line = rect(id, selector), bounds = rect(id);
      const elbow = getComputedStyle(row(id)!.querySelector(selector)!, "::after");
      const start = line.left + parseFloat(elbow.left), length = parseFloat(elbow.width);
      if (elbow.content === "none" || !Number.isFinite(start + length) || line.width !== 1 || elbow.height !== "1px") {
        throw Error("Missing thin terminal branch at " + id);
      }
      near(centerX(line), centerX(icon(parentId)), "Terminal line missed its parent's icon at " + id);
      const elbowBottom = line.bottom - parseFloat(elbow.bottom);
      if (!Number.isFinite(elbowBottom)) throw Error("Missing terminal elbow position at " + id);
      near(elbowBottom, bounds.top + bounds.height / 2, "Terminal elbow missed row center at " + id);
      if (Math.abs(line.bottom - elbowBottom) > 0.05) throw Error("Terminal rail extends below the elbow at " + id);
      if (Math.abs(start - line.right) > 0.05) throw Error("Terminal elbow overlaps or leaves a gap at " + id);
      if (length <= 0) throw Error("Missing horizontal terminal stroke at " + id);
      expectOpticalGap(outerPixelEdges(id).left - (start + length), "Terminal elbow before " + id);
    };
    checkTerminal("tray", "shelf", 1);
    checkTerminal("last", "box", 2);
    tree = { ...tree, appearances: { ...originalAppearances, last: { icon: "letter-uppercase-i", color: "#b55dd0" } } };
    render();
    await settle(() => row("last")?.querySelector('[data-identity-icon="letter-uppercase-i"]'), "Narrow terminal note artwork did not render");
    checkTerminal("last", "box", 2);
    host.style.width = "140px";
    await nextFrame();
    near(centerX(icon("box")) - centerX(icon("shelf")), 16, "Narrow sidebar did not compact the indentation");
    near(centerX(rect("box", ".nb-tree-disclosure svg")), centerX(icon("shelf")), "Narrow sidebar detached the child disclosure");
    for (const id of ["shelf", "box"]) checkDisclosure(id, 2);
    checkTerminal("tray", "shelf", 1);
    checkTerminal("last", "box", 2);
    tree = { ...tree, appearances: originalAppearances };
    render();
    await settle(() => materialIcon("last") === "markdown", "Reset did not restore the Markdown artwork");
    const clickAt = (bounds: DOMRect) => {
      const hit = document.elementFromPoint(centerX(bounds), bounds.top + bounds.height / 2);
      if (!hit || !row("shelf")!.contains(hit)) throw Error("Narrow root row has an unreachable disclosure or icon");
      hit.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    };
    clickAt(rect("shelf", ".nb-tree-disclosure svg"));
    await settle(() => !row("box"), "Clicking the narrow root disclosure did not collapse the folder");
    clickAt(icon("shelf"));
    await settle(() => row("last"), "Clicking the narrow root icon did not reopen the folder");
    const label = rect("last", "strong");
    if (label.width < 40 || icon("last").right > label.left || label.right > rect("last").right) {
      throw Error("Narrow sidebar leaves no usable column for the note title");
    }
    const basename = row("loose")!.querySelector<HTMLElement>("strong .nb-tree-basename")!;
    const extension = row("loose")!.querySelector<HTMLElement>("strong .nb-tree-extension")!;
    const suffix = extension.getBoundingClientRect();
    if (basename.scrollWidth <= basename.clientWidth || getComputedStyle(basename).textOverflow !== "ellipsis" ||
        extension.textContent !== ".md" || suffix.width <= 0 || extension.scrollWidth > extension.clientWidth ||
        suffix.left < basename.getBoundingClientRect().right - 1 || suffix.right > Math.min(rect("loose", "strong").right, host.getBoundingClientRect().right) + 1) {
      throw Error("The narrow tree must ellipsize the basename while keeping the full extension visible");
    }
    host.style.width = "280px";
    await nextFrame();
    render("last");
    await settle(() => !row("tray") && !row("first") && !row("leaf"), "Search did not prune siblings");
    scopes("last", ["shelf", "box"], ["shelf", "box"]);
    scopes("box", ["shelf"]);
    const filteredParentRail = row("box")!.querySelector(scope("shelf"))!;
    const arrowGap = getComputedStyle(filteredParentRail).backgroundImage;
    if (!arrowGap.includes("gradient") || !/transparent|rgba\(0, 0, 0, 0\)/.test(arrowGap)) {
      throw Error("Parent rail crosses the child folder's disclosure");
    }
    checkTerminal("last", "box", 2);
    render();
    await settle(() => row("first"), "Clearing the filter did not restore both notes");
    row("box")!.click();
    await nextFrame();
    if (row("first")) throw Error("Collapsing the folder did not remove its notes");
    if (materialIcon("box") !== "folder") throw Error("Collapsing the folder did not restore its closed artwork");
    if (row("box")?.querySelector(".nb-tree-stem")) throw Error("Collapsed folder retained a child stem");
    near(rect("box").height, closedHeight, "Collapse did not restore the folder height");
    near(rect("box").bottom, rect("tray").top, "Collapse left a gap before its sibling on the first frame");
    tree = { ...tree, folders: tree.folders.filter(folder => folder.id !== "tray") };
    render();
    await settle(() => !row("tray"), "Final collapsed child fixture did not update");
    const collapsedBranch = row("box")!.querySelector(scope("shelf") + '[data-terminal="true"]');
    checkDisclosure("box", 4);
    if (!collapsedBranch || !getComputedStyle(collapsedBranch).backgroundImage.includes("gradient") ||
        getComputedStyle(collapsedBranch, "::after").content !== "none") {
      throw Error("Continuing terminal rail did not clear the final collapsed child's disclosure");
    }
    checkJoin("box", "loose", "shelf");
    tree = { ...tree, appearances: { ...originalAppearances, loose: { icon: "star", color: null } } };
    render();
    await settle(() => row("loose")?.querySelector('[data-identity-icon="star"]'), "Custom file icon did not render");
    checkJoin("box", "loose", "shelf");
    tree = { ...tree, appearances: { ...originalAppearances, loose: { icon: "code", color: null } } };
    render();
    await settle(() => row("loose")?.querySelector('[data-identity-icon="code"]'), "Tall custom file icon did not render");
    if (outerPixelEdges("loose").top - 6 >= rect("loose").top || rect("loose", ".nb-tree-join").height !== 0) {
      throw Error("Tall file icon should inset the previous row's rail");
    }
    checkJoin("box", "loose", "shelf");
    const previousParents = tree.noteParents;
    tree = { ...tree, appearances: originalAppearances, noteParents: { ...previousParents, loose: "box" } };
    render();
    await settle(() => !row("loose"), "Expected collapsed box to end the tree");
    checkDisclosure("box", 4);
    tree = { ...tree, noteParents: previousParents, folders: [...tree.folders, { id: "tray", name: "Tray", parentId: "shelf", revision: 1 }] };
    render();
    await settle(() => row("tray"), "Sibling folder did not return");
    row("box")!.click();
    await settle(() => row("last"), "Nested folder did not reopen");
    row("shelf")!.click();
    await settle(() => !row("box"), "Collapsed ancestor kept nested rows");
    near(rect("shelf").bottom, rect("loose").top, "Ancestor collapse left a gap before the next root");
    row("shelf")!.click();
    await settle(() => row("last"), "Reopening an ancestor lost the nested expansion");
    checkTerminal("last", "box", 2);
    tree = { ...tree, noteParents: { ...tree.noteParents, last: "leaf" } };
    render();
    await settle(() => row("leaf")?.hasAttribute("aria-expanded"), "Third folder did not gain a disclosure");
    row("leaf")!.click();
    await settle(() => row("last")?.getAttribute("aria-level") === "4", "Three-level tree did not open");
    scopes("last", ["shelf", "box", "leaf"], ["leaf"]);
    scopes("first", ["shelf", "box"], ["box"]);
    scopes("tray", ["shelf"], ["shelf"]);
    scopes("loose", []);
    checkTerminal("last", "leaf", 3);
    tree = { ...tree, noteParents: { last: "leaf", first: "leaf" } };
    render();
    await settle(() => row("first")?.getAttribute("aria-level") === "4", "Expected both notes under the deepest folder");
    scopes("last", ["shelf", "box", "leaf"], ["box", "leaf"], "box");
    checkTerminal("last", "leaf", 3);
    checkJoin("last", "tray", "box");
    host.style.width = "140px";
    const chain = Array.from({ length: 48 }, (_, i) => ({
      id: "folder-" + i, name: "Folder " + i, parentId: i ? "folder-" + (i - 1) : null, revision: 1,
    }));
    tree = { folders: chain, noteParents: { last: chain[chain.length - 1].id } };
    render("last");
    await settle(() => row("folder-0"), "Deep search tree did not mount");
    const nav = host.querySelector<HTMLElement>(".nb-tree-scroll")!;
    row("folder-0")!.focus();
    row("folder-0")!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await settle(() => document.activeElement === row("last") && nav.scrollLeft > 0, "End did not reveal the deep file horizontally");
    await settle(() => !row("folder-0"), "Expected the root to unmount outside the virtual window");
    const endRails = Array.from(row("last")!.querySelectorAll<HTMLElement>(".nb-tree-scope"));
    if (endRails.length !== chain.length || endRails.some((rail, index) =>
      rail.dataset.guideOwner !== chain[index].id || rail.dataset.level !== String(index + 1) || rail.dataset.terminal !== "true")) {
      throw Error("Offscreen ancestors lost their terminal rails");
    }
    const name = rect("last", "strong"), left = nav.getBoundingClientRect().left;
    if (name.left < left || Math.min(name.right, name.left + 64) > left + nav.clientWidth) throw Error("Deep file label remains clipped after End");
    row("last")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await settle(() => document.activeElement === row("folder-0") && nav.scrollLeft === 0, "Home did not restore the root column");
  } finally {
    root.unmount(); host.remove(); localStorage.removeItem("mangoo.notebook.expanded:" + libraryId);
  }
}

async function testNotebookTreeDragMoves() {
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "position:fixed;top:0;left:0;width:280px;height:350px;display:flex";
  const root = createRoot(host);
  const options = { libraryId: "tree-fixture", contextRevision: 1 };
  const notices: NotebookNotice[] = [];
  const folder = (id: string, parentId: string | null): NotebookFolder => ({ id, name: id, parentId, revision: 1 });
  const source: NotebookTree = { folders: [folder("A", null), folder("B", "A"), folder("C", null)], noteParents: {} };
  const fileCases: [string, string, NoteSummary["format"], string, string?][] = [
    ["note", "Sample", "markdown", "Sample.md"],
    ["markdown", "Draft.MD", "markdown", "Draft.MD"],
    ["html", "Page", "html", "Page.html"],
    ["existing-html", "Saved.HTML", "html", "Saved.HTML"],
    ["document", "Report.final.PDF", "document", "Report.final.PDF"],
    ["renamed", "Edited report", "document", "Edited report.PDF", "Imported file.PDF"],
  ];
  const notes: NoteSummary[] = fileCases.map(([id, title, format, , originalFilename]) => ({
    id, title, format, originalFilename, createdAt: 1, updatedAt: 1, revision: 1,
  }));
  const nativeFetch = window.fetch;
  const desktop = window.mangooDesktop;
  window.mangooDesktop = { ...desktop, coreUrl: location.origin + "/tree-fixture" };
  let mutations = 0;
  window.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (!path.includes("/tree-fixture/")) return nativeFetch(input, init);
    if (init?.method === "DELETE" && path.endsWith("/folders/B")) {
      return Response.json({ code: "note_revision_conflict", error: "请先移出文件夹中的笔记和子文件夹。" }, { status: 409 });
    }
    const body = JSON.parse(String(init?.body));
    if (path.endsWith("/notes/note/folder")) {
      if ((source.noteParents.note ?? null) !== body.expectedParentId) throw new Error("Wrong previous note parent");
      if (body.parentId) source.noteParents.note = body.parentId; else delete source.noteParents.note;
      mutations++;
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/folders/A")) {
      const item = source.folders[0];
      if (body.expectedRevision !== item.revision) throw new Error("Wrong folder revision");
      item.parentId = body.parentId; item.revision++;
      mutations++;
      return Response.json(item);
    }
    throw new Error("Unexpected tree mutation: " + path);
  };
  const query = (selector: string) => host.querySelector<HTMLElement>(selector);
  const wait = async (condition: () => unknown, label: string) => {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await new Promise(done => setTimeout(done, 15));
    }
    throw new Error(label);
  };
  function Fixture() {
    const [tree, setTree] = useState(() => structuredClone(source));
    const [folderId, selectFolder] = useState<string | null>(null);
    return <NotebookIndex options={options} tree={tree} rows={notes} noteCount={notes.length} canAdd addCommands={addCommands} busy={false} search="" choose={() => {}}
      onNotify={notice => notices.push(notice)} folderId={folderId} selectFolder={selectFolder} refresh={async () => setTree(structuredClone(source))} />;
  }
  const drag = async (origin: string, target: string, expected: boolean) => {
    const from = query(origin)!, to = query(target)!;
    const dataTransfer = new DataTransfer();
    const fire = (el: HTMLElement, type: string) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    fire(from, "dragstart");
    if ((!fire(to, "dragover")) !== expected) throw new Error("Unexpected drop admission for " + origin + " -> " + target);
    if (expected) {
      await wait(() => to.dataset.dropTarget === "true", "Missing visible drop destination");
      fire(to, "drop");
    }
    fire(from, "dragend");
  };
  try {
    root.render(<OverlayProvider><Fixture /></OverlayProvider>);
    const a = '[data-folder-id="A"]', b = '[data-folder-id="B"]', c = '[data-folder-id="C"]', n = '[data-note-id="note"]';
    await wait(() => query(n), "Tree did not render");
    for (const [id, , , expected] of fileCases) {
      const item = query(`[data-note-id="${id}"]`);
      if (item?.textContent !== expected || item.getAttribute("aria-label") !== expected || item.title !== expected) {
        throw new Error("Expected a single visible and accessible filename: " + expected);
      }
    }
    if (query(a)?.querySelector("strong")?.textContent !== "A" || query(a)?.querySelector("small")?.textContent !== "1") {
      throw new Error("Folder row lost its name or child count");
    }
    const key = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    query(a)!.focus();
    key(query(a)!, "ArrowRight");
    await wait(() => query(b), "Nested folder did not expand");
    key(query(a)!, "ArrowRight");
    await wait(() => document.activeElement === query(b), "Keyboard did not enter child");
    key(query(b)!, "ArrowLeft");
    await wait(() => document.activeElement === query(a), "Keyboard did not return to parent");
    key(query(a)!, "F2");
    await wait(() => query("input[aria-label='文件夹名称']") === document.activeElement, "Keyboard rename did not focus the input");
    key(document.activeElement as HTMLElement, "Escape");
    await drag(a, b, false);
    await drag(b, a, false);
    await drag(n, b, true);
    await wait(() => source.noteParents.note === "B" && query(n)?.getAttribute("aria-level") === "3", "Note did not move into nested folder");
    await drag(a, c, true);
    await wait(() => query(n)?.getAttribute("aria-level") === "4", "Moving a folder lost its descendants");
    await drag(n, "[aria-label='选择根目录']", true);
    await wait(() => query(n)?.getAttribute("aria-level") === "1" && !source.noteParents.note, "Root did not accept the note");
    if (mutations !== 3) throw new Error("Unexpected drag mutation count " + mutations);
    query(a)!.click();
    await wait(() => query(a)?.getAttribute("aria-selected") === "true", "Parent folder not selected");
    if (query('[aria-label="删除空文件夹"]')) throw new Error("An occupied folder offered deletion");
    key(query(a)!, "ArrowRight");
    await wait(() => query(b), "Nested empty folder not visible");
    query(b)!.click();
    await wait(() => query('[aria-label="删除空文件夹"]'), "Folder actions did not open");
    query('[aria-label="删除空文件夹"]')!.click();
    await wait(() => query('[aria-label="确认删除空文件夹"]'), "Delete confirmation did not open");
    query('[aria-label="确认删除空文件夹"]')!.click();
    await wait(() => notices.length === 1 && notices[0].status === "failed" &&
      notices[0].summary === "请先移出文件夹中的笔记和子文件夹。" && !query('[role="alert"]'), "Directory error was missing or duplicated locally");
  } finally {
    root.unmount(); host.remove();
    window.fetch = nativeFetch; window.mangooDesktop = desktop;
    localStorage.removeItem("mangoo.notebook.expanded:" + options.libraryId);
  }
}

async function testNotebookTreeRecovery() {
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "position:fixed;top:0;left:0;width:280px;height:350px;display:flex";
  const root = createRoot(host);
  const options = { libraryId: "tree-recovery-fixture", contextRevision: 1 };
  const notices: NotebookNotice[] = [];
  const source: NotebookTree = {
    folders: [{ id: "parent", name: "A Parent", parentId: null, revision: 1 },
      { id: "child", name: "Child", parentId: "parent", revision: 1 },
      ...Array.from({ length: 70 }, (_, i) => ({ id: "row-" + i, name: "Folder " + String(i).padStart(2, "0"), parentId: null, revision: 1 }))],
    noteParents: {},
  };
  let failure: "transient" | "conflict" | "deleted" | "context" | "duplicate" | undefined;
  let refreshFails = false;
  let requestDelay: Promise<void> | undefined;
  let refreshDelay: Promise<void> | undefined;
  let calls = 0;
  let refreshes = 0;
  let created = 0;
  let refreshTree = () => {};
  const nativeFetch = window.fetch, desktop = window.mangooDesktop;
  window.mangooDesktop = { ...desktop, coreUrl: location.origin + "/tree-recovery-fixture" };
  window.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (!path.includes("/tree-recovery-fixture/")) return nativeFetch(input, init);
    calls++;
    const delay = requestDelay;
    requestDelay = undefined;
    await delay;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const id = path.split("/").at(-1);
    const item = source.folders.find((folder) => folder.id === id);
    const mode = failure;
    failure = undefined;
    if (mode === "transient") return Response.json({ error: "目录暂时不可用，请重试。" }, { status: 503 });
    if (mode === "duplicate") return Response.json({ code: "notebook_duplicate_folder_name", error: "同级已有同名文件夹。" }, { status: 409 });
    if (mode === "conflict") {
      if (!item) throw new Error("Missing conflict folder");
      item.revision++; item.name = "Updated elsewhere";
      return Response.json({ code: "note_revision_conflict" }, { status: 409 });
    }
    if (mode === "deleted") {
      source.folders = source.folders.filter((folder) => folder.id !== id);
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    if (mode === "context") return Response.json({ code: "stale_library_context" }, { status: 409 });
    if (init?.method === "POST") {
      const folder = { id: "created-" + ++created, name: body.name, parentId: body.parentId, revision: 1 };
      source.folders.push(folder);
      return Response.json(folder, { status: 201 });
    }
    if (!item) throw new Error("Missing mutation folder: " + path);
    if (init?.method === "DELETE") {
      source.folders = source.folders.filter((folder) => folder.id !== item.id);
      return new Response(null, { status: 204 });
    }
    if (body.expectedRevision !== item.revision) throw new Error("Resubmitted obsolete folder revision");
    item.name = body.name; item.parentId = body.parentId; item.revision++;
    return Response.json(item);
  };
  const query = <T extends HTMLElement = HTMLElement>(selector: string) => host.querySelector<T>(selector);
  const row = (id: string) => query<HTMLButtonElement>(`[data-folder-id="${id}"]`);
  const wait = async (condition: () => unknown, label: string) => {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await new Promise(done => setTimeout(done, 15));
    }
    throw new Error(label);
  };
  const key = (element: HTMLElement, key: string, isComposing = false) =>
    element.dispatchEvent(new KeyboardEvent("keydown", { key, isComposing, bubbles: true, cancelable: true }));
  const enter = async () => {
    // Match the existing runner's CDP input branch without extending unrelated
    // fixtures' narrower Window declarations.
    const runner = window as unknown as {
      __overlayLifecycleInputRequest?: { id: number; type: "cdp-key"; keyCode: string };
      __overlayLifecycleInputResponseId?: number;
    };
    const id = (runner.__overlayLifecycleInputRequest?.id ?? 0) + 1;
    runner.__overlayLifecycleInputRequest = { id, type: "cdp-key", keyCode: "Enter" };
    await wait(() => runner.__overlayLifecycleInputResponseId === id, "Native Enter was not delivered");
  };
  const setName = async (value: string) => {
    const input = query<HTMLInputElement>('input[aria-label="文件夹名称"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise(done => setTimeout(done, 0));
    return input;
  };
  const click = (label: string) => query<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click();
  const startFolder = async () => {
    click("添加");
    const command = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="添加到目录"] [role="menuitem"]')]
      .find(item => item.textContent?.trim() === "新建文件夹" && item.checkVisibility());
    await wait(command, "Directory menu did not offer folder creation");
    command()!.click();
  };
  const formGone = () => !query("form");
  function Fixture() {
    const [tree, setTree] = useState(() => structuredClone(source));
    const [folderId, selectFolder] = useState<string | null>(null);
    refreshTree = () => setTree(structuredClone(source));
    return <NotebookIndex options={options} tree={tree} rows={[]} noteCount={0} canAdd addCommands={addCommands} busy={false} search="" choose={() => {}}
      onNotify={notice => notices.push(notice)} folderId={folderId} selectFolder={selectFolder} refresh={async () => {
        refreshes++;
        const delay = refreshDelay;
        refreshDelay = undefined;
        await delay;
        if (refreshFails) throw new Error("刷新暂时不可用");
        refreshTree();
      }} />;
  }
  try {
    root.render(<OverlayProvider><Fixture /></OverlayProvider>);
    await wait(() => row("parent"), "Recovery tree did not render");
    row("parent")!.focus();
    key(row("parent")!, "ArrowRight");
    await wait(() => row("child"), "Recovery child missing");
    key(row("parent")!, "ArrowDown");
    await wait(() => document.activeElement === row("child"), "ArrowDown did not focus child");
    key(row("child")!, "F2");
    await wait(() => query("input") === document.activeElement, "F2 did not focus rename");
    const input = await setName("Renamed child");
    const beforeComposition = calls;
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    key(input, "Escape", true);
    if (key(input, "Enter", true)) throw new Error("Composing Enter did not suppress implicit form submission");
    query<HTMLFormElement>("form")!.requestSubmit();
    await new Promise(done => setTimeout(done, 0));
    if (!query("form") || calls !== beforeComposition) throw new Error("Composition canceled or submitted directory operation");
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    failure = "transient";
    await enter();
    await wait(() => notices.length === 1 && notices[0].summary.includes("暂时不可用") && !query('[role="alert"]') &&
      !query<HTMLButtonElement>('[aria-label="确认重命名"]')?.disabled, "Transient rename failure did not settle");
    if (query<HTMLInputElement>("input")?.value !== "Renamed child") throw new Error("Transient failure lost entered name");
    await enter();
    await wait(() => formGone() && document.activeElement === row("child") && row("child")?.getAttribute("aria-label") === "Renamed child", "Rename retry did not restore row focus");
    key(document.activeElement as HTMLElement, "ArrowDown");
    await wait(() => document.activeElement === row("row-0"), "Rename broke keyboard navigation continuity");
    key(document.activeElement as HTMLElement, "F2");
    await wait(() => query("input") === document.activeElement, "Following F2 failed");
    key(document.activeElement as HTMLElement, "Escape");
    await wait(() => formGone() && document.activeElement === row("row-0"), "Cancel did not return to originating row");

    // Polling new data must not replay a completed focus request.
    const outside = document.body.appendChild(document.createElement("button"));
    outside.textContent = "External focus";
    outside.focus(); refreshTree();
    await new Promise(done => setTimeout(done, 30));
    if (document.activeElement !== outside) throw new Error("Directory refresh stole focus");
    outside.remove();

    row("child")!.click();
    await wait(() => query('[aria-label="移动到文件夹"]'), "Move action missing");
    click("移动到文件夹");
    await wait(() => query("select"), "Move form missing");
    const destination = query<HTMLSelectElement>("select")!;
    destination.value = "row-69";
    destination.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise(done => setTimeout(done, 0));
    failure = "transient";
    click("确认移动");
    await wait(() => notices.length === 2 && !query('[role="alert"]') && !query<HTMLButtonElement>('[aria-label="确认移动"]')?.disabled, "Move failure did not settle");
    if (query<HTMLSelectElement>("select")?.value !== "row-69") throw new Error("Move failure lost selected destination");
    click("确认移动");
    await wait(() => formGone() && document.activeElement === row("child") && row("row-69"), "Offscreen move target did not mount/focus");
    if (query("nav")!.scrollTop < 1000) throw new Error("Virtualized move destination was not revealed");
    key(row("child")!, "F2");
    await wait(() => query("input"), "Moved row rename unavailable");
    query<HTMLButtonElement>('form button[type="button"][aria-label="取消"]')!.click();
    await wait(() => formGone() && document.activeElement === row("child"), "Cancel button did not restore moved row focus");

    click("删除空文件夹");
    await wait(() => query('[aria-label="确认删除空文件夹"]'), "Delete form missing");
    click("确认删除空文件夹");
    await wait(() => formGone() && !row("child") && document.activeElement === row("row-69"), "Delete did not focus parent");
    click("删除空文件夹");
    await wait(() => query('[aria-label="确认删除空文件夹"]'), "Root-child delete form missing");
    click("确认删除空文件夹");
    await wait(() => formGone() && document.activeElement === query('[aria-label="选择根目录"]'), "Root-child delete did not focus root");

    await startFolder();
    await wait(() => query("input"), "Create form missing");
    await setName("Z Created");
    failure = "duplicate";
    click("确认新建文件夹");
    await wait(() => query('form [role="alert"]')?.textContent === "同级已有同名文件夹。" && notices.length === 2 &&
      !query<HTMLButtonElement>('[aria-label="确认新建文件夹"]')?.disabled, "Duplicate name error was missing from its field or duplicated in notifications");
    if (query<HTMLInputElement>("input")?.value !== "Z Created") throw new Error("Duplicate name lost the input");
    click("确认新建文件夹");
    await wait(() => formGone() && document.activeElement === row("created-1"), "Create did not focus the new offscreen row");
    key(row("created-1")!, "F2");
    await wait(() => query("input"), "Conflict rename form missing");
    await setName("Local name");
    failure = "conflict";
    const beforeConflict = calls;
    click("确认重命名");
    await wait(() => formGone() && document.activeElement === row("created-1") && row("created-1")?.getAttribute("aria-label") === "Updated elsewhere", "Conflict did not close/reconcile obsolete operation");
    if (calls !== beforeConflict + 1) throw new Error("Conflict blindly retried a mutation");
    key(row("created-1")!, "F2");
    await wait(() => query("input"), "Fresh rename after conflict missing");
    await setName("Confirmed latest");
    click("确认重命名");
    await wait(() => formGone() && row("created-1")?.getAttribute("aria-label") === "Confirmed latest", "Fresh rename did not use current revision");

    key(row("created-1")!, "F2");
    await wait(() => query("input"), "Deleted target form missing");
    failure = "deleted";
    click("确认重命名");
    await wait(() => formGone() && document.activeElement === query('[aria-label="选择根目录"]'), "Deleted target did not reconcile to root");
    await startFolder();
    await wait(() => query("input"), "Context form missing");
    await setName("Context changed");
    failure = "context";
    click("确认新建文件夹");
    await wait(() => formGone() && notices.length === 5 && notices.at(-1)?.summary.includes("已切换") && !query('[role="alert"]') &&
      row("parent")?.disabled === false && document.activeElement === query('[aria-label="选择根目录"]'),
      "Changed context did not settle on the refreshed root directory");

    // A transient failure can become obsolete while the user is deciding to retry.
    row("parent")!.focus();
    if (document.activeElement !== row("parent")) throw new Error("Parent folder could not receive keyboard input");
    key(row("parent")!, "F2");
    await wait(() => query("input"), "Stale retry form missing");
    await setName("Old decision");
    failure = "transient";
    click("确认重命名");
    await wait(() => notices.length === 6 && !query<HTMLButtonElement>('[aria-label="确认重命名"]')?.disabled, "Stale retry failure missing");
    const parent = source.folders.find((folder) => folder.id === "parent")!;
    parent.revision++; parent.name = "New parent name";
    refreshTree();
    await wait(() => row("parent")?.getAttribute("aria-label") === parent.name, "Remote revision did not refresh");
    const beforeStaleRetry = calls;
    click("确认重命名");
    await wait(() => formGone() && notices.length === 7 && notices.at(-1)?.summary.includes("目录已更改") &&
      document.activeElement === row("parent"), "Stale retry did not report and return to current row");
    if (calls !== beforeStaleRetry) throw new Error("Retry sent an obsolete revision after refresh");

    // Leaving the tree while the mutation is pending relinquishes its DOM focus.
    const otherControl = document.body.appendChild(document.createElement("input"));
    otherControl.setAttribute("aria-label", "Body editing fixture");
    try {
      key(row("parent")!, "F2");
      await wait(() => query("input"), "Delayed rename form missing");
      await setName("Delayed rename");
      let releaseRequest!: () => void;
      requestDelay = new Promise<void>(resolve => { releaseRequest = resolve; });
      const beforeDelayedRequest = calls;
      click("确认重命名");
      await wait(() => calls === beforeDelayedRequest + 1 && query<HTMLInputElement>("input")?.readOnly, "Pending rename input was still editable");
      otherControl.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      otherControl.focus();
      releaseRequest();
      await wait(() => formGone() && row("parent")?.getAttribute("aria-label") === "Delayed rename" && !row("parent")?.disabled, "Delayed rename did not finish");
      if (document.activeElement !== otherControl) throw new Error("Mutation completion stole body focus");

      // Also cover leaving after a write succeeds while its refresh is pending.
      row("parent")!.focus();
      click("移动到文件夹");
      await wait(() => query("select"), "Delayed move form missing");
      const select = query<HTMLSelectElement>("select")!;
      select.value = "row-68";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise(done => setTimeout(done, 0));
      let releaseMove!: () => void;
      requestDelay = new Promise<void>(resolve => { releaseMove = resolve; });
      let releaseRefresh!: () => void;
      refreshDelay = new Promise<void>(resolve => { releaseRefresh = resolve; });
      const beforeDelayedRefresh = refreshes;
      click("确认移动");
      await wait(() => query<HTMLSelectElement>("select")?.disabled, "Pending move destination was still editable");
      releaseMove();
      await wait(() => formGone() && refreshes === beforeDelayedRefresh + 1, "Delayed move refresh did not start");
      otherControl.focus();
      releaseRefresh();
      await wait(() => row("parent")?.getAttribute("aria-level") === "2" && !row("parent")?.disabled, "Delayed refresh did not reveal moved row");
      if (document.activeElement !== otherControl) throw new Error("Refresh/virtual row completion stole body focus");
    } finally { otherControl.remove(); }

    // A successful write followed by a failed refresh must never become retryable.
    await startFolder();
    await wait(() => query("input"), "Post-write refresh test form missing");
    await setName("Committed once");
    refreshFails = true;
    const beforeRefreshFailure = calls;
    click("确认新建文件夹");
    await wait(() => formGone() && notices.length === 8 && notices.at(-1)?.summary.includes("已完成") &&
      notices.at(-1)?.detail === "刷新暂时不可用" && !query('[role="alert"]'), "Refresh failure was missing or offered a duplicate write");
    if (calls !== beforeRefreshFailure + 1 || !refreshes) throw new Error("Unexpected retry/refresh count");
  } finally {
    root.unmount(); host.remove();
    window.fetch = nativeFetch; window.mangooDesktop = desktop;
    localStorage.removeItem("mangoo.notebook.expanded:" + options.libraryId);
  }
}
