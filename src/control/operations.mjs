// One instance's long-running operations (operations list/inspect/wait/cancel),
// owned by its control broker and kept in its memory only: nothing is written
// to disk, so after the instance ends its operation ids name nothing.
//
// An operation changes only forward: accepted -> running / interaction_required
// -> a final state. Every change raises `version` and is passed to onChange
// (the broker publishes it as operation.changed), so the list, one inspect and
// the event stream always show the same state.
import { ControlError, OPERATION_LIMITS, errorBody } from './protocol.mjs';
import { FINAL_STATES } from './registry.mjs';

export const isFinal = operation => FINAL_STATES.includes(operation.state);

export class Operations {
  constructor(instanceId, { kept = OPERATION_LIMITS.kept, age = OPERATION_LIMITS.age, now = Date.now, onChange = () => {} } = {}) {
    this.instanceId = instanceId;
    this.kept = kept; this.age = age; this.now = now; this.onChange = onChange;
    this.seq = 0;
    this.entries = new Map();
  }

  // Finished operations older than `age` go; then the oldest finished ones
  // until `room` more fit within `kept`. Unfinished ones are never dropped.
  prune(room = 0) {
    const oldest = this.now() - this.age;
    for (const [id, entry] of this.entries) if (isFinal(entry.value) && entry.finishedAt < oldest) this.entries.delete(id);
    for (const [id, entry] of this.entries) { if (this.entries.size + room <= this.kept) break; if (isFinal(entry.value)) this.entries.delete(id); }
  }

  // Refused with busy when `kept` operations are all still running.
  // target: what a close operation closes ({ window } or { tab }).
  create(kind, step, target = undefined) {
    this.prune(1);
    if (this.entries.size >= this.kept) throw new ControlError('busy');
    const at = new Date(this.now()).toISOString();
    const value = { id: `op_${this.instanceId}_${++this.seq}`, instanceId: this.instanceId, kind, state: 'accepted', step, cancellable: true,
      version: 1, createdAt: at, updatedAt: at, error: null, ...(target ? { target: { ...target } } : {}) };
    this.entries.set(value.id, { value, finishedAt: null });
    this.onChange(this.get(value.id));
    return this.get(value.id);
  }

  get(id) {
    const entry = this.entries.get(id);
    return entry ? structuredClone(entry.value) : null;
  }

  // Newest first.
  list() { this.prune(); return [...this.entries.values()].reverse().map(entry => structuredClone(entry.value)); }

  // The one operation of `kind` (and of `target`, when given) that has not finished, if any.
  active(kind, target = undefined) {
    const key = target === undefined ? null : JSON.stringify(target);
    for (const entry of this.entries.values()) {
      if (entry.value.kind === kind && !isFinal(entry.value) && (key === null || JSON.stringify(entry.value.target ?? null) === key)) return structuredClone(entry.value);
    }
    return null;
  }

  // Moves an unfinished operation on. A final one never changes again (the
  // first final state wins); a change that changes nothing is not reported.
  update(id, { state, step, cancellable, error }) {
    const entry = this.entries.get(id);
    if (!entry || isFinal(entry.value)) return null;
    const value = entry.value;
    const next = { ...value, ...(state ? { state } : {}), ...(step ? { step } : {}), ...(cancellable !== undefined ? { cancellable } : {}),
      ...(error !== undefined ? { error: error && errorBody(error) } : {}) };
    if (FINAL_STATES.includes(next.state)) next.cancellable = false;
    if (JSON.stringify(next) === JSON.stringify(value)) return structuredClone(value);
    next.version = value.version + 1;
    next.updatedAt = new Date(this.now()).toISOString();
    entry.value = next;
    if (isFinal(next)) entry.finishedAt = this.now();
    this.onChange(structuredClone(next));
    return structuredClone(next);
  }
}
