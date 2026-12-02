/**
 * Layout for <sprs-view>: the tree of node instances a decoded document
 * describes, and the two ways of drawing it. Pure: no DOM.
 *
 * Positions are in document time horizontally (the element maps them to
 * pixels with its zoom) and in pixels vertically.
 */
import type { NodeLayout } from '../codec/runtime';

export interface TreeNode {
    layout: NodeLayout;
    path: string;
    parent: TreeNode | null;
    children: TreeNode[];
    /** From the document's root */
    depth: number;
    start: number;
    end: number;
    /** How many leaves are under it (1 for a leaf) */
    leafCount: number;
}

/** Orders JSON Pointers by document position (numeric segments numerically) */
const comparePaths = (a: string, b: string): number => {
    const x = a.split('/');
    const y = b.split('/');
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
        if (x[i] === y[i]) continue;
        const [m, n] = [Number(x[i]), Number(y[i])];
        return Number.isNaN(m) || Number.isNaN(n) ? x[i]!.localeCompare(y[i]!) : m - n;
    }
    return x.length - y.length;
};

/** The instance tree: each node's parent is the nearest node whose path is a prefix of its own */
export const buildTree = (nodes: NodeLayout[]): { root: TreeNode | null; byPath: Map<string, TreeNode> } => {
    const byPath = new Map<string, TreeNode>();
    for (const layout of [...nodes].sort((a, b) => comparePaths(a.path, b.path))) {
        byPath.set(layout.path, {
            layout,
            path: layout.path,
            parent: null,
            children: [],
            depth: 0,
            start: layout.start_seconds,
            end: layout.start_seconds + layout.duration_seconds,
            leafCount: 0,
        });
    }
    let root: TreeNode | null = null;
    // sorted by path, so a parent always comes before its children
    for (const node of byPath.values()) {
        let p = node.path;
        while (p.lastIndexOf('/') > 0) {
            p = p.slice(0, p.lastIndexOf('/'));
            const parent = byPath.get(p);
            if (parent) {
                node.parent = parent;
                node.depth = parent.depth + 1;
                parent.children.push(node);
                break;
            }
        }
        if (!node.parent && (!root || node.path === '/root')) root = node;
    }
    const count = (n: TreeNode): number => (n.leafCount = n.children.length ? n.children.reduce((s, c) => s + count(c), 0) : 1);
    if (root) count(root);
    // in time order, for packing
    for (const n of byPath.values()) n.children.sort((a, b) => a.start - b.start || comparePaths(a.path, b.path));
    return { root, byPath };
};

/** Every leaf under `node`, in time order */
export const leavesOf = (node: TreeNode): TreeNode[] => {
    const out: TreeNode[] = [];
    const walk = (n: TreeNode) => (n.children.length ? n.children.forEach(walk) : out.push(n));
    walk(node);
    return out.sort((a, b) => a.start - b.start);
};

/** From the root to `node` */
export const ancestry = (node: TreeNode): TreeNode[] => {
    const out: TreeNode[] = [];
    for (let n: TreeNode | null = node; n; n = n.parent) out.unshift(n);
    return out;
};

/**
 * Greedy lanes: each item goes in the first lane that's free by the time it
 * starts; past `maxLanes`, in the lane that frees up soonest (and overlaps).
 */
const packLanes = <T extends { start: number; end: number }>(items: T[], maxLanes: number): T[][] => {
    const ends: number[] = [];
    const lanes: T[][] = [];
    const epsilon = 1e-9;
    for (const item of items) {
        let lane = ends.findIndex((end) => end <= item.start + epsilon);
        if (lane === -1) lane = ends.length < maxLanes ? ends.length : ends.indexOf(Math.min(...ends));
        ends[lane] = Math.max(ends[lane] ?? -Infinity, item.end);
        (lanes[lane] ??= []).push(item);
    }
    return lanes;
};

/** One thing to draw */
export interface Box {
    node: TreeNode;
    /** pattern: a node whose children are shown; collapsed: one past max-depth; leaf: an event */
    kind: 'pattern' | 'collapsed' | 'leaf';
    /** Levels below the focused node */
    level: number;
    /** Pixels */
    y: number;
    h: number;
    /** The box its edge comes from (graph mode) */
    parent: Box | null;
}

export interface Layout {
    boxes: Box[];
    /** Pixels */
    height: number;
}

// -- treemap ------------------------------------------------------------------------

export const TREEMAP = {
    header: 18,
    leaf: 14,
    /** A collapsed pattern's strip of tick marks, one per leaf */
    preview: 10,
    gap: 3,
    padding: 4,
    maxLanes: 24,
};

/**
 * Nested boxes: each pattern is a box spanning its time, with a header, and
 * its children packed in lanes inside it. Patterns `maxDepth` levels below
 * `focus` are drawn collapsed.
 */
export const treemapLayout = (focus: TreeNode, maxDepth: number): Layout => {
    const boxes: Box[] = [];
    const place = (node: TreeNode, level: number, y: number, parent: Box | null): number => {
        if (!node.children.length) {
            boxes.push({ node, kind: 'leaf', level, y, h: TREEMAP.leaf, parent });
            return TREEMAP.leaf;
        }
        const collapsed = level >= maxDepth;
        const box: Box = { node, kind: collapsed ? 'collapsed' : 'pattern', level, y, h: 0, parent };
        boxes.push(box);
        if (collapsed) return (box.h = TREEMAP.header + TREEMAP.preview + TREEMAP.padding);
        let cy = y + TREEMAP.header;
        for (const lane of packLanes(node.children, TREEMAP.maxLanes)) {
            let h = 0;
            for (const child of lane) h = Math.max(h, place(child, level + 1, cy, box));
            cy += h + TREEMAP.gap;
        }
        return (box.h = cy - y - TREEMAP.gap + TREEMAP.padding);
    };
    const height = place(focus, 0, 0, null);
    return { boxes, height };
};

// -- graph --------------------------------------------------------------------------

export const GRAPH = {
    pattern: 18,
    leaf: 12,
    lane: 22,
    /** Between rows, where the edges run */
    rowGap: 44,
    maxLanes: 12,
};

/**
 * A layered graph: the focused node at the top, each level below it a row
 * (with lanes where its nodes overlap in time), down to `maxDepth` levels;
 * edges run from each node to its children.
 */
export const graphLayout = (focus: TreeNode, maxDepth: number): Layout => {
    const boxes: Box[] = [];
    let row: Box[] = [
        { node: focus, kind: focus.children.length ? (maxDepth > 0 ? 'pattern' : 'collapsed') : 'leaf', level: 0, y: 0, h: 0, parent: null },
    ];
    let y = 0;
    for (let level = 0; row.length; level++) {
        const lanes = packLanes(
            row.map((b) => ({ box: b, start: b.node.start, end: b.node.end })).sort((a, b) => a.start - b.start),
            GRAPH.maxLanes
        );
        lanes.forEach((lane, i) => {
            for (const { box } of lane) {
                box.h = box.kind === 'leaf' ? GRAPH.leaf : GRAPH.pattern;
                box.y = y + i * GRAPH.lane + (GRAPH.lane - box.h) / 2;
                boxes.push(box);
            }
        });
        y += lanes.length * GRAPH.lane + GRAPH.rowGap;
        const next: Box[] = [];
        for (const box of row) {
            if (box.kind !== 'pattern') continue;
            for (const child of box.node.children) {
                const kind = child.children.length ? (level + 1 >= maxDepth ? 'collapsed' : 'pattern') : 'leaf';
                next.push({ node: child, kind, level: level + 1, y: 0, h: 0, parent: box });
            }
        }
        row = next;
    }
    return { boxes, height: Math.max(0, y - GRAPH.rowGap) };
};
