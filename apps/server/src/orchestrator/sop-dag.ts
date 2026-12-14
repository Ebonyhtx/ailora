import type { SopSpec } from '@ailora/protocol';

/**
 * Verifies an SOP step DAG contains zero cycles using topological Kahn traversal.
 *
 * SOPs are still a durable execution shape (scheduler, routines, explicit run commands),
 * but they are no longer selected by phrase matching inside a conversation. The one
 * Agent Core decides when to delegate; `ADR-0021`.
 */
export function verifySopDagAcyclic(spec: SopSpec): boolean {
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const s of spec.steps) {
    inDegree.set(s.step_id, 0);
    dependents.set(s.step_id, []);
  }
  for (const s of spec.steps) {
    for (const dep of s.depends_on) {
      if (!inDegree.has(dep)) return false;
      inDegree.set(s.step_id, (inDegree.get(s.step_id) ?? 0) + 1);
      dependents.get(dep)!.push(s.step_id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const nxt of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(nxt) ?? 0) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  return visited === spec.steps.length;
}
