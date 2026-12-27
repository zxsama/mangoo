import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeActiveStickyAncestors } from "../../src/features/library/sidebarSticky.ts";

describe("sidebarSticky ancestor stacking", () => {
  it("pins only the active scrolled ancestor chain and ignores scrolled-out siblings", () => {
    const pinned = computeActiveStickyAncestors(
      [
        {
          branch: "root-a",
          parentBranch: null,
          branchTop: -320,
          branchBottom: 260,
          height: 32,
          row: "row-root-a"
        },
        {
          branch: "a-1",
          parentBranch: "root-a",
          branchTop: -280,
          branchBottom: 20,
          height: 28,
          row: "row-a-1"
        },
        {
          branch: "a-2",
          parentBranch: "root-a",
          branchTop: 20,
          branchBottom: 240,
          height: 28,
          row: "row-a-2"
        },
        {
          branch: "a-2-1",
          parentBranch: "a-2",
          branchTop: 50,
          branchBottom: 180,
          height: 28,
          row: "row-a-2-1"
        },
        {
          branch: "root-b",
          parentBranch: null,
          branchTop: 270,
          branchBottom: 520,
          height: 32,
          row: "row-root-b"
        }
      ],
      0
    );

    assert.deepEqual(
      pinned.map((item) => [item.row, item.actualTop, item.actualBottom]),
      [
        ["row-root-a", 0, 32],
        ["row-a-2", 32, 60],
        ["row-a-2-1", 60, 88]
      ]
    );
  });

  it("smoothly pushes an exiting child ancestor behind its parent without overlapping its next sibling", () => {
    const pinned = computeActiveStickyAncestors(
      [
        {
          branch: "root-a",
          parentBranch: null,
          branchTop: -200,
          branchBottom: 380,
          height: 32,
          row: "row-root-a"
        },
        {
          branch: "a-1",
          parentBranch: "root-a",
          branchTop: -166,
          branchBottom: 46,
          height: 28,
          row: "row-a-1"
        },
        {
          branch: "a-2",
          parentBranch: "root-a",
          branchTop: 46,
          branchBottom: 360,
          height: 28,
          row: "row-a-2"
        }
      ],
      0
    );

    assert.deepEqual(
      pinned.map((item) => [item.row, item.actualTop, item.actualBottom]),
      [
        ["row-root-a", 0, 32],
        ["row-a-1", 18, 46]
      ]
    );
  });

  it("never pins an expanded branch that has no rendered child height", () => {
    const pinned = computeActiveStickyAncestors(
      [
        {
          branch: "root-empty",
          parentBranch: null,
          branchTop: -12,
          branchBottom: 20,
          height: 32,
          row: "row-root-empty"
        }
      ],
      0
    );
    assert.deepEqual(pinned, []);
  });
});
