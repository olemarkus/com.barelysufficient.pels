/* eslint-disable functional/immutable-data -- Edges, distances and flow are local to one solve. */

// P[to] - P[from] <= limit, where P is cumulative useful kWh at a boundary.
export type EnergyConstraint = { from: number; to: number; limit: number };
export type GoalWindow = { start: number; end: number; reserveStart: number; needKWh: number };

const FLOAT_EPSILON = 1e-10;

type GraphEdge = EnergyConstraint & { headroom: number };

function shortestPaths(nodes: number, edges: readonly GraphEdge[], source: number): number[] | undefined {
  const distances = Array<number>(nodes).fill(Number.POSITIVE_INFINITY);
  distances[source] = 0;
  for (let pass = 0; pass < nodes; pass += 1) {
    let changed = false;
    for (const { from, to, limit, headroom } of edges) {
      if (headroom <= FLOAT_EPSILON) continue;
      const distance = distances[from]! + limit;
      if (distance + FLOAT_EPSILON >= distances[to]!) continue;
      distances[to] = distance;
      changed = true;
    }
    if (!changed) return distances;
  }
  return undefined;
}

const differenceEdges = (constraints: readonly EnergyConstraint[]): GraphEdge[] => (
  constraints.map((edge) => ({ ...edge, headroom: Number.POSITIVE_INFINITY }))
);

function fixBestProgress(
  nodes: number,
  edges: GraphEdge[],
  goal: GoalWindow,
  end: number,
): boolean {
  const paths = shortestPaths(nodes, edges, goal.start);
  if (!paths) return false;
  const achievable = Math.max(0, Math.min(goal.needKWh, paths[end]!));
  edges.push({ from: end, to: goal.start, limit: -achievable, headroom: Number.POSITIVE_INFINITY });
  return true;
}

type FlowRoute = { edgeIds: number[]; headroom: number };

function findFlowRoute(
  edges: readonly GraphEdge[], predecessor: readonly (number | undefined)[], source: number, sink: number,
): FlowRoute | undefined {
  const edgeIds: number[] = [];
  let headroom = Number.POSITIVE_INFINITY;
  let at = sink;
  while (at !== source) {
    const id = predecessor[at];
    if (id === undefined || edgeIds.length >= sink) return undefined;
    const edge = edges[id]!;
    edgeIds.push(id);
    headroom = Math.min(headroom, edge.headroom);
    at = edge.from;
  }
  return { edgeIds, headroom };
}

type FlowGraph = { edges: GraphEdge[]; outgoing: readonly number[][]; potentials: number[] };

function flowGraph(edges: GraphEdge[], source: number, sink: number): FlowGraph | undefined {
  // Difference constraints can contain negative limits. One initial shortest
  // path pass gives a potential under which every available edge is nonnegative.
  const paths = shortestPaths(sink + 1, edges, source);
  if (!paths) return undefined;
  const outgoing = Array.from({ length: sink + 1 }, (): number[] => []);
  for (const [id, edge] of edges.entries()) outgoing[edge.from]!.push(id);
  return { edges, outgoing, potentials: paths };
}

type QueueEntry = { node: number; distance: number };

class DistanceQueue {
  private readonly heap: QueueEntry[] = [];

  push(entry: QueueEntry): void {
    const { heap } = this;
    let index = heap.length;
    heap.push(entry);
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (heap[parent]!.distance <= entry.distance) break;
      heap[index] = heap[parent]!;
      index = parent;
    }
    heap[index] = entry;
  }

  popNearest(distances: readonly number[]): QueueEntry | undefined {
    let entry = this.pop();
    while (entry && entry.distance > distances[entry.node]! + FLOAT_EPSILON) entry = this.pop();
    return entry;
  }

  private pop(): QueueEntry | undefined {
    const { heap } = this;
    const first = heap[0];
    const last = heap.pop();
    if (last === undefined || heap.length === 0) return first;
    let index = 0;
    for (let child = 1; child < heap.length; child = index * 2 + 1) {
      if (child + 1 < heap.length && heap[child + 1]!.distance < heap[child]!.distance) child += 1;
      if (last.distance <= heap[child]!.distance) break;
      heap[index] = heap[child]!;
      index = child;
    }
    heap[index] = last;
    return first;
  }
}

// Cap all distances at the settled sink distance to preserve feasible potentials.
// Subtracting the same cap everywhere leaves all reduced costs unchanged,
// so only nodes strictly nearer than the sink need a potential adjustment.
function updatePotentials(potentials: number[], distances: readonly number[], cap: number): void {
  for (let i = 0; i < distances.length; i += 1) {
    const distance = distances[i]!;
    // eslint-disable-next-line no-param-reassign -- The residual graph owns this array for the duration of the solve.
    if (distance < cap) potentials[i]! += distance - cap;
  }
}

function shortestFlowRoute(graph: FlowGraph, source: number, sink: number): FlowRoute | undefined {
  const { edges, outgoing, potentials } = graph;
  const queue = new DistanceQueue();
  const distances = Array<number>(sink + 1).fill(Number.POSITIVE_INFINITY);
  const predecessor = Array<number | undefined>(sink + 1).fill(undefined);
  distances[source] = 0;
  queue.push({ node: source, distance: 0 });
  for (let entry = queue.popNearest(distances); entry; entry = queue.popNearest(distances)) {
    const { node: from } = entry;
    if (from === sink) {
      updatePotentials(potentials, distances, entry.distance);
      return findFlowRoute(edges, predecessor, source, sink);
    }
    for (const id of outgoing[from]!) {
      const edge = edges[id]!;
      if (edge.headroom <= FLOAT_EPSILON) continue;
      const reduced = edge.limit + potentials[from]! - potentials[edge.to]!;
      if (reduced < -FLOAT_EPSILON) return undefined;
      const distance = distances[from]! + Math.max(0, reduced);
      if (distance + FLOAT_EPSILON >= distances[edge.to]!) continue;
      distances[edge.to] = distance;
      predecessor[edge.to] = id;
      queue.push({ node: edge.to, distance });
    }
  }
  return undefined;
}

function addFlowEdge(edges: GraphEdge[], edge: GraphEdge): void {
  const { from, to, limit, headroom } = edge;
  edges.push({ from, to, limit, headroom }, { from: to, to: from, limit: -limit, headroom: 0 });
}

function minCostFace(
  nodes: number,
  constraints: GraphEdge[],
  costs: readonly number[],
): boolean {
  // The cost on slice i multiplies P[i+1] - P[i]. A boundary with
  // coefficient c therefore supplies c units in the dual (outgoing - incoming).
  const source = nodes;
  const sink = nodes + 1;
  const edges: GraphEdge[] = [];
  for (const edge of constraints) addFlowEdge(edges, edge);
  const constrainedEdgeCount = edges.length;
  let flowLeft = 0;
  for (let i = 0; i < nodes; i += 1) {
    const balance = (costs[i - 1] ?? 0) - (costs[i] ?? 0);
    if (balance > FLOAT_EPSILON) {
      addFlowEdge(edges, { from: source, to: i, limit: 0, headroom: balance });
      flowLeft += balance;
    } else if (balance < -FLOAT_EPSILON) {
      addFlowEdge(edges, { from: i, to: sink, limit: 0, headroom: -balance });
    }
  }
  if (flowLeft <= FLOAT_EPSILON) return true;
  const graph = flowGraph(edges, source, sink);
  if (!graph) return false;
  while (flowLeft > FLOAT_EPSILON) {
    const route = shortestFlowRoute(graph, source, sink);
    if (!route) return false;
    for (const id of route.edgeIds) {
      edges[id]!.headroom -= route.headroom;
      edges[id ^ 1]!.headroom += route.headroom;
    }
    flowLeft -= route.headroom;
  }
  // Complementary slackness. Every constraint carrying flow is tight for all
  // optima. Append its reverse inequality to restrict the next objective to
  // the optimal face without approximating priorities with numeric weights.
  for (let i = 1; i < constrainedEdgeCount; i += 2) {
    const reverse = edges[i]!;
    if (reverse.headroom > FLOAT_EPSILON) {
      constraints.push({
        from: reverse.from, to: reverse.to, limit: reverse.limit, headroom: Number.POSITIVE_INFINITY,
      });
    }
  }
  return true;
}

// Once the all-ones cost has fixed total energy, strictly increasing costs
// prefer every earlier prefix to be as large as possible. The final distances
// already give those simultaneous maxima, so this tie-break needs no flow runs.
function costsRequiringFlow(ordered: readonly (readonly number[])[]): readonly (readonly number[])[] {
  const last = ordered.at(-1);
  if (!last?.every((cost, i) => i === 0 || cost > last[i - 1]!)) return ordered;
  const earlier = ordered.slice(0, -1);
  return earlier.some((costs) => costs.every((cost) => cost === 1)) ? earlier : ordered;
}

/**
 * Slices cap physical work. Ranked lower bounds lock goal attainment, then its
 * pre-reserve attainment. Each cost vector narrows the feasible set to an
 * optimal face. The result is cumulative energy at each boundary.
 */
export function optimizeGoalWindows(
  capacities: readonly number[],
  goals: readonly GoalWindow[],
  envelope: readonly EnergyConstraint[],
  orderedCosts: readonly (readonly number[])[],
): readonly number[] | undefined {
  const nodes = capacities.length + 1;
  const constraints = differenceEdges(envelope);
  for (const [from, limit] of capacities.entries()) {
    constraints.push(
      { from, to: from + 1, limit, headroom: Number.POSITIVE_INFINITY },
      { from: from + 1, to: from, limit: 0, headroom: Number.POSITIVE_INFINITY },
    );
  }
  for (const goal of goals) if (!fixBestProgress(nodes, constraints, goal, goal.end)) return undefined;
  for (const goal of goals) if (!fixBestProgress(nodes, constraints, goal, goal.reserveStart)) return undefined;
  for (const costs of costsRequiringFlow(orderedCosts)) if (!minCostFace(nodes, constraints, costs)) return undefined;
  const result = shortestPaths(nodes, constraints, 0);
  // Verify the exact domains of all locked inequalities after floating-point
  // flow arithmetic. An invalid numerical result must confer no reservation.
  return result && constraints.every(({ from, to, limit }) => result[to]! - result[from]! <= limit + FLOAT_EPSILON)
    ? result : undefined;
}
