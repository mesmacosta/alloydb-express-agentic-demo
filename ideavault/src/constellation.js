function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function zeroMeanUnit(vec, orthoVec = null) {
  const n = vec.length;
  if (n === 0) return [];
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += vec[i];
  const mean = sum / n;
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) out[i] = vec[i] - mean;

  if (orthoVec) {
    let dot = 0;
    for (let i = 0; i < n; i += 1) dot += out[i] * orthoVec[i];
    for (let i = 0; i < n; i += 1) out[i] -= dot * orthoVec[i];
  }

  let normSq = 0;
  for (let i = 0; i < n; i += 1) normSq += out[i] * out[i];
  const norm = Math.sqrt(normSq);
  if (norm < 1e-12) return null;
  for (let i = 0; i < n; i += 1) out[i] /= norm;
  return out;
}

function buildDeterministicSeed(n, axisIdx, orthoVec = null) {
  const raw = Array.from({ length: n }, (_, i) =>
    Math.cos((i + 1) * 1.61803398875 + axisIdx * 2.71828182846)
  );
  const seeded = zeroMeanUnit(raw, orthoVec);
  if (seeded) return seeded;

  // Deterministic fallback linearly independent of [1,...,1] and orthoVec
  const alt = Array.from({ length: n }, (_, i) => (i === (axisIdx % n) ? 1 : -1 / n));
  return zeroMeanUnit(alt, orthoVec) || new Array(n).fill(0);
}

function matVecMul(matrix, n, vec) {
  const out = new Array(n).fill(0);
  for (let i = 0; i < n; i += 1) {
    const rowOffset = i * n;
    let acc = 0;
    for (let j = 0; j < n; j += 1) {
      acc += matrix[rowOffset + j] * vec[j];
    }
    out[i] = acc;
  }
  return out;
}

function dotProd(a, b) {
  let acc = 0;
  for (let i = 0; i < a.length; i += 1) acc += a[i] * b[i];
  return acc;
}

function extractTopEigenpair(matrix, n, axisIdx, orthoVec = null) {
  let v = buildDeterministicSeed(n, axisIdx, orthoVec);
  if (!v) return { lambda: 0, vec: new Array(n).fill(0), unitVec: null };

  for (let iter = 0; iter < 80; iter += 1) {
    const w = matVecMul(matrix, n, v);
    const nextUnit = zeroMeanUnit(w, orthoVec);
    if (!nextUnit) {
      return { lambda: 0, vec: new Array(n).fill(0), unitVec: null };
    }

    const align = dotProd(nextUnit, v);
    if (align < 0) {
      for (let i = 0; i < n; i += 1) nextUnit[i] = -nextUnit[i];
    }

    let diffSq = 0;
    for (let i = 0; i < n; i += 1) {
      const d = nextUnit[i] - v[i];
      diffSq += d * d;
    }
    v = nextUnit;
    if (Math.sqrt(diffSq) < 1e-6) break;
  }

  const bv = matVecMul(matrix, n, v);
  const lambda = Math.max(0, dotProd(v, bv));
  if (lambda <= 1e-9) {
    return { lambda: 0, vec: new Array(n).fill(0), unitVec: null };
  }

  const scale = Math.sqrt(lambda);
  const coords = v.map((val) => val * scale);
  return { lambda, vec: coords, unitVec: v };
}

function applySignFixAndNormalize(coords, ascendingIdIndices) {
  const n = coords.length;
  if (n === 0) return [];

  let anchorIdx = ascendingIdIndices.find((idx) => Math.abs(coords[idx]) > 1e-6);
  if (anchorIdx === undefined) {
    let bestMag = 0;
    for (let i = 0; i < n; i += 1) {
      const mag = Math.abs(coords[i]);
      if (mag > bestMag) {
        bestMag = mag;
        anchorIdx = i;
      }
    }
  }

  const working =
    anchorIdx !== undefined && coords[anchorIdx] < 0
      ? coords.map((c) => -c)
      : coords.slice();

  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < n; i += 1) {
    if (working[i] < minVal) minVal = working[i];
    if (working[i] > maxVal) maxVal = working[i];
  }

  const span = maxVal - minVal;
  if (span < 1e-9) {
    return new Array(n).fill(0.5);
  }
  return working.map((val) => Number((0.08 + ((val - minVal) / span) * 0.84).toFixed(4)));
}

function sanitizeNode(node, x, y) {
  return {
    id: node.id,
    title: node.title || "",
    status: node.status || "seed",
    source: node.source || "web",
    tags: Array.isArray(node.tags) ? node.tags.slice(0, 10) : [],
    createdAt: node.created_at || node.createdAt || null,
    x,
    y,
  };
}

/**
 * Pure Classical MDS projection transforming bounded SQL cosine similarities (`N <= 100`)
 * into deterministic normalized `[0.08, 0.92]` 2D coordinates without exposing 768-float vectors.
 */
export function computeClassicalMds(nodesInput = [], pairsInput = [], { totalCount = null } = {}) {
  const nodes = Array.isArray(nodesInput) ? nodesInput : [];
  const pairs = Array.isArray(pairsInput) ? pairsInput : [];
  const n = nodes.length;
  const resolvedTotal = totalCount != null ? Number(totalCount) : n;
  const truncated = resolvedTotal > n;

  if (n === 0) {
    return {
      totalCount: resolvedTotal,
      truncated: false,
      nodeCount: 0,
      nodes: [],
      edges: [],
    };
  }

  if (n === 1) {
    return {
      totalCount: resolvedTotal,
      truncated,
      nodeCount: 1,
      nodes: [sanitizeNode(nodes[0], 0.5, 0.5)],
      edges: [],
    };
  }

  const simByPair = new Map();
  for (const p of pairs) {
    const a = String(p.id_a);
    const b = String(p.id_b);
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    const sim = clamp(Number(p.similarity ?? 0), -1, 1);
    simByPair.set(key, sim);
  }

  function getSim(i, j) {
    if (i === j) return 1;
    const a = String(nodes[i].id);
    const b = String(nodes[j].id);
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    return simByPair.get(key) ?? 0;
  }

  if (n === 2) {
    const sim01 = getSim(0, 1);
    const halfSpan = Number((0.08 + 0.34 * clamp(1 - sim01, 0, 1)).toFixed(4));
    const aFirst = String(nodes[0].id) <= String(nodes[1].id);
    const leftIdx = aFirst ? 0 : 1;
    const rightIdx = aFirst ? 1 : 0;
    const projected = new Array(2);
    projected[leftIdx] = sanitizeNode(nodes[leftIdx], Number((0.5 - halfSpan).toFixed(4)), 0.5);
    projected[rightIdx] = sanitizeNode(nodes[rightIdx], Number((0.5 + halfSpan).toFixed(4)), 0.5);
    const edges =
      sim01 >= 0.5
        ? [
            {
              a: String(nodes[leftIdx].id),
              b: String(nodes[rightIdx].id),
              similarity: Number(sim01.toFixed(4)),
            },
          ]
        : [];
    return {
      totalCount: resolvedTotal,
      truncated,
      nodeCount: 2,
      nodes: projected,
      edges,
    };
  }

  // N >= 3: Squared distance matrix D^2 and double-centered Gram matrix B
  const d2 = new Float64Array(n * n);
  const rowMean = new Float64Array(n);
  let totalSum = 0;

  for (let i = 0; i < n; i += 1) {
    let rowSum = 0;
    for (let j = 0; j < n; j += 1) {
      const val = i === j ? 0 : Math.max(0, 2 * (1 - getSim(i, j)));
      d2[i * n + j] = val;
      rowSum += val;
    }
    rowMean[i] = rowSum / n;
    totalSum += rowMean[i];
  }
  const grandMean = totalSum / n;

  const bMat = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      bMat[i * n + j] = -0.5 * (d2[i * n + j] - rowMean[i] - rowMean[j] + grandMean);
    }
  }

  const eigen1 = extractTopEigenpair(bMat, n, 0, null);
  const deflated = new Float64Array(bMat);
  if (eigen1.lambda > 1e-9 && eigen1.unitVec) {
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        deflated[i * n + j] -= eigen1.lambda * eigen1.unitVec[i] * eigen1.unitVec[j];
      }
    }
  }
  const eigen2 = extractTopEigenpair(deflated, n, 1, eigen1.unitVec);

  const ascendingIdIndices = nodes
    .map((node, idx) => ({ id: String(node.id), idx }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((item) => item.idx);

  const xs = applySignFixAndNormalize(eigen1.vec, ascendingIdIndices);
  const ys = applySignFixAndNormalize(eigen2.vec, ascendingIdIndices);

  const projectedNodes = nodes.map((node, idx) => sanitizeNode(node, xs[idx], ys[idx]));

  // Top k = 3 neighbors >= 0.50 per node merged as undirected deduplicated edges
  const edgeMap = new Map();
  for (let i = 0; i < n; i += 1) {
    const neighbors = [];
    for (let j = 0; j < n; j += 1) {
      if (i === j) continue;
      const sim = getSim(i, j);
      if (sim >= 0.5) {
        neighbors.push({ j, sim, id: String(nodes[j].id) });
      }
    }
    neighbors.sort((a, b) => b.sim - a.sim || (a.id < b.id ? -1 : 1));
    for (const nbr of neighbors.slice(0, 3)) {
      const id1 = String(nodes[i].id);
      const id2 = String(nodes[nbr.j].id);
      const [a, b] = id1 < id2 ? [id1, id2] : [id2, id1];
      const key = `${a}|${b}`;
      if (!edgeMap.has(key)) {
        edgeMap.set(key, { a, b, similarity: Number(nbr.sim.toFixed(4)) });
      }
    }
  }

  return {
    totalCount: resolvedTotal,
    truncated,
    nodeCount: n,
    nodes: projectedNodes,
    edges: Array.from(edgeMap.values()),
  };
}

/**
 * Coordinates single-flight Constellation rebuilds and cache updates.
 */
export function createConstellationService({ db, cache }) {
  let inflightRebuild = null;

  return {
    async rebuildConstellation({ actor = "web", emitTelemetry = false } = {}) {
      if (inflightRebuild) {
        return inflightRebuild;
      }

      inflightRebuild = (async () => {
        const inputs = await db.fetchConstellationInputs({
          limit: 100,
          actor,
          emitTelemetry,
        });
        const projected = computeClassicalMds(inputs.nodes, inputs.pairs, {
          totalCount: inputs.totalCount,
        });
        const snapshot = {
          updatedAt: new Date().toISOString(),
          ...projected,
        };
        return cache.saveConstellation(snapshot);
      })();

      try {
        return await inflightRebuild;
      } finally {
        inflightRebuild = null;
      }
    },

    async patchStatus(ideaId, status) {
      return cache.patchNodeStatus(ideaId, status);
    },

    async syncStatuses(ideas) {
      return cache.syncNodeStatusesFromIdeas(ideas);
    },

    async getCached() {
      return cache.getConstellation();
    },
  };
}
