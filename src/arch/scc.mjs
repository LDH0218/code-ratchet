function neighborsOf(adj, v) {
  const raw = adj.get(v);
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [...raw];
}

function popTarjanComponent(sccStack, onStack, root) {
  const comp = [];
  while (sccStack.length > 0) {
    const n = sccStack.pop();
    onStack.delete(n);
    comp.push(n);
    if (n === root) break;
  }
  return comp;
}

export function findTarjanSccs(adj) {
  const nodes = [...adj.keys()].sort();
  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const sccStack = [];
  const sccs = [];
  const pushNode = v => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex++);
    sccStack.push(v);
    onStack.add(v);
  };

  for (const start of nodes) {
    if (indices.has(start)) continue;
    pushNode(start);
    const callStack = [{ v: start, neighbors: neighborsOf(adj, start), i: 0 }];
    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (frame.i < frame.neighbors.length) {
        const w = frame.neighbors[frame.i++];
        if (!indices.has(w)) {
          pushNode(w);
          callStack.push({ v: w, neighbors: neighborsOf(adj, w), i: 0 });
        } else if (onStack.has(w)) {
          lowlink.set(frame.v, Math.min(lowlink.get(frame.v), indices.get(w)));
        }
        continue;
      }
      callStack.pop();
      if (lowlink.get(frame.v) === indices.get(frame.v)) {
        const comp = popTarjanComponent(sccStack, onStack, frame.v);
        if (comp.length >= 2) sccs.push(comp.sort());
      }
      if (callStack.length > 0) {
        const p = callStack[callStack.length - 1];
        lowlink.set(p.v, Math.min(lowlink.get(p.v), lowlink.get(frame.v)));
      }
    }
  }
  return sccs;
}

function summarizeComponent(nodes, adj, folderForNode, maxHubs) {
  const compSet = new Set(nodes);
  const inDeg = new Map(nodes.map(n => [n, 0]));
  const outDeg = new Map(nodes.map(n => [n, 0]));
  let internalEdges = 0;

  for (const u of nodes) {
    const seen = new Set();
    for (const v of neighborsOf(adj, u)) {
      if (v === u || !compSet.has(v) || seen.has(v)) continue;
      seen.add(v);
      internalEdges += 1;
      outDeg.set(u, outDeg.get(u) + 1);
      inDeg.set(v, inDeg.get(v) + 1);
    }
  }

  const hubs = nodes
    .map(node => ({ node, inDeg: inDeg.get(node), outDeg: outDeg.get(node) }))
    .sort((a, b) => (b.inDeg + b.outDeg) - (a.inDeg + a.outDeg) || b.inDeg - a.inDeg || a.node.localeCompare(b.node))
    .slice(0, maxHubs);

  const folders = [];
  if (folderForNode) {
    const folderSet = new Set();
    for (const n of nodes) {
      const f = folderForNode(n);
      if (f && f !== '.') folderSet.add(f);
    }
    folders.push(...[...folderSet].sort());
  }

  return { size: nodes.length, internalEdges, hubs, folders, nodes };
}

export function summarizeTarjanSccs(adj, options = {}) {
  const folderForNode = typeof options.folderForNode === 'function' ? options.folderForNode : null;
  const maxHubs = options.maxHubs ?? 5;
  return findTarjanSccs(adj)
    .map(nodes => summarizeComponent(nodes, adj, folderForNode, maxHubs))
    .sort((a, b) => b.size - a.size || b.internalEdges - a.internalEdges || a.nodes[0].localeCompare(b.nodes[0]));
}
