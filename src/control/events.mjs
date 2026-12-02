// The broker's event log: one instance's events in order, each with the
// instance id and an increasing sequence. Kept in memory only, bounded by count
// and age, so a client that reconnects to the same instance can continue after
// its cursor. Nothing here is written to disk, private windows included.
import { cursorOf } from './protocol.mjs';

export class EventLog {
  constructor(instanceId, { events, age, now = Date.now }) {
    this.instanceId = instanceId;
    this.capacity = events;
    this.age = age;
    this.now = now;
    this.seq = 0;
    this.entries = [];
  }

  prune() {
    const oldest = this.now() - this.age;
    while (this.entries.length > this.capacity || (this.entries.length && this.entries[0].time < oldest)) this.entries.shift();
  }

  append(topic, name, data) {
    const time = this.now();
    const seq = ++this.seq;
    const event = Object.freeze({ instanceId: this.instanceId, seq, cursor: cursorOf(this.instanceId, seq), at: new Date(time).toISOString(), topic, name, data });
    this.entries.push({ seq, time, event });
    this.prune();
    return event;
  }

  // The sequence of the oldest event still kept (seq + 1 when none is).
  first() { return this.entries.length ? this.entries[0].seq : this.seq + 1; }

  get(seq) {
    const index = seq - this.first();
    return index >= 0 && index < this.entries.length ? this.entries[index].event : null;
  }

  // Can a client continue after `seq`? 'ok', 'ahead' (never issued) or
  // 'expired' (events after it are no longer kept).
  check(seq) {
    this.prune();
    if (seq > this.seq) return 'ahead';
    return seq >= this.first() - 1 ? 'ok' : 'expired';
  }
}
