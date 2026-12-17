/* eslint-disable functional/immutable-data -- Edges, distances and flow are local to one solve. */

// P[to] - P[from] <= limit, where P is cumulative useful kWh at a boundary.
export type EnergyConstraint = { from: number; to: number; limit: number };
export type GoalWindow = { start: number; end: number; reserveStart: number; needKWh: number };

const FLOAT_EPSILON = 1e-10;

type GraphEdge = EnergyConstraint & { headroom: number };
type ShortestPaths = { distances: number[]; predecessor: (number | undefined)[] };

function shortestPaths(nodes: number, edges: readonly GraphEdge[], source: number): ShortestPaths | undefined {
  const distances = Array<number>(nodes).fill(Number.POSITIVE_INFINITY);
  const predecessor = Array<number | undefined>(nodes).fill(undefined);
  distances[source] = 0;
  for (let pass = 0; pass < nodes; pass += 1) {
    let changed = false;
    for (const [index, { from, to, limit, headroom }] of edges.entries()) {
      if (headroom <= FLOAT_EPSILON) continue;
      const distance = distances[from]! + limit;
      if (distance + FLOAT_EPSILON >= distances[to]!) continue;
      distances[to] = distance;
      predecessor[to] = index;
      changed = true;
    }
    if (!changed) return { distances, predecessor };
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
  const achievable = Math.max(0, Math.min(goal.needKWh, paths.distances[end]!));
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
  return { edges, outgoing, potentials: paths.distances };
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

  pop(): QueueEntry | undefined {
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

function updatePotentials(potentials: number[], distances: readonly number[]): void {
  for (const [i, distance] of distances.entries()) {
    // eslint-disable-next-line no-param-reassign -- The residual graph owns this array for the duration of the solve.
    if (Number.isFinite(distance)) potentials[i]! += distance;
  }
}

function shortestFlowRoute(graph: FlowGraph, source: number, sink: number): FlowRoute | undefined {
  const { edges, outgoing, potentials } = graph;
  const queue = new DistanceQueue();
  const distances = Array<number>(sink + 1).fill(Number.POSITIVE_INFINITY);
  const predecessor = Array<number | undefined>(sink + 1).fill(undefined);
  distances[source] = 0;
  queue.push({ node: source, distance: 0 });
  for (let entry = queue.pop(); entry !== undefined; entry = queue.pop()) {
    const { node: from } = entry;
    if (entry.distance > distances[from]! + FLOAT_EPSILON) continue;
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
  updatePotentials(potentials, distances);
  return findFlowRoute(edges, predecessor, source, sink);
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
  for (const costs of orderedCosts) if (!minCostFace(nodes, constraints, costs)) return undefined;
  const result = shortestPaths(nodes, constraints, 0)?.distances;
  // Verify the exact domains of all locked inequalities after floating-point
  // flow arithmetic. An invalid numerical result must confer no reservation.
  return result && constraints.every(({ from, to, limit }) => result[to]! - result[from]! <= limit + FLOAT_EPSILON)
    ? result : undefined;
}
