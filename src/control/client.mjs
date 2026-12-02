// Client side of the control protocol, used by the `beside` CLI: find running
// instances, authenticate both ways and send requests.
import { createConnection } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { ControlError, ERRORS, FrameReader, PROTOCOL, PROTOCOL_VERSION, RESPONSE_FRAME_LIMIT, encode, proof, requestHash, sameProof } from './protocol.mjs';
import { readRecords } from './discovery.mjs';

export const discover = directory => readRecords(directory);

// An error frame from the app. A code this client does not know (a newer app)
// stays visible in details and is handled as a non-retryable failure.
export function remoteError(body) {
  const code = typeof body?.code === 'string' ? body.code : 'internal_error';
  if (Object.hasOwn(ERRORS, code)) return new ControlError(code, typeof body.message === 'string' ? body.message.slice(0, 1000) : undefined, body.details);
  return new ControlError('internal_error', undefined, { remoteCode: code.slice(0, 40) });
}

const abortReason = signal => signal.reason instanceof ControlError ? signal.reason : new ControlError('cancelled');

// One connection's requests, keyed by requestId. The app answers a requestId
// once per connection, so a second call with the same requestId on the same
// connection never sends another frame: with the same method, target and params
// it joins the first call and gets the same answer; with different content it is
// refused with request_id_conflict. The first call is never displaced.
class Connection {
  constructor(socket, record) {
    this.socket = socket; this.record = record; this.pending = new Map(); this.streams = new Map(); this.closed = false;
  }
  receive(frame) {
    const stream = typeof frame.requestId === 'string' ? this.streams.get(frame.requestId) : undefined;
    if (stream) return this.receiveStream(stream, frame);
    if (frame.type === 'response' && this.pending.has(frame.requestId)) {
      const entry = this.pending.get(frame.requestId);
      this.pending.delete(frame.requestId);
      const settle = frame.ok === true ? { result: frame.result, replayed: frame.replayed === true } : remoteError(frame.error);
      for (const waiter of entry.waiters) frame.ok === true ? waiter.resolve(settle) : waiter.reject(settle);
    } else if (frame.type === 'error') this.fail(remoteError(frame.error));
  }
  receiveStream(stream, frame) {
    if (!stream.started) {
      if (frame.type !== 'response') return;
      if (frame.ok !== true) { this.streams.delete(frame.requestId); stream.reject(remoteError(frame.error)); return; }
      // onStart runs before any later frame of the same chunk: the caller
      // sees the answer first, then its events, then the end, in wire order.
      stream.started = true; stream.onStart?.(frame.result); stream.resolve(frame.result);
    } else if (frame.type === 'event') stream.onEvent(frame.event);
    else if (frame.type === 'end') {
      this.streams.delete(frame.requestId);
      stream.onEnd({ error: remoteError(frame.error), cursor: typeof frame.cursor === 'string' ? frame.cursor : null });
    }
  }
  fail(error) {
    const entries = [...this.pending.values()], streams = [...this.streams.values()];
    this.pending.clear(); this.streams.clear();
    for (const entry of entries) for (const waiter of entry.waiters) waiter.reject(error);
    for (const stream of streams) stream.started ? stream.onEnd({ error, cursor: null }) : stream.reject(error);
    this.close();
  }
  // A subscription (events.subscribe). onStart(result) with the app's first
  // answer, then onEvent(event) for each event and onEnd({ error, cursor })
  // once, when the app ends it or the connection is lost (cursor null). These
  // three are called synchronously in the order the frames arrive, however the
  // transport splits or joins them. The Promise resolves with the same answer
  // (later, as a microtask: never use it to order output). An abort before the
  // answer cancels it; afterwards close() the connection to stop.
  subscribe(method, { params, requestId = randomUUID(), target = { instance: this.record.instanceId } } = {}, { signal, onStart, onEvent, onEnd } = {}) {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.closed) return Promise.reject(new ControlError('control_unavailable'));
    if (this.pending.has(requestId) || this.streams.has(requestId)) return Promise.reject(new ControlError('request_id_conflict', undefined, { requestId }));
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.streams.has(requestId) || this.streams.get(requestId).started) return;
        this.streams.delete(requestId);
        if (!this.socket.destroyed) this.socket.write(encode({ type: 'cancel', requestId }));
        reject(abortReason(signal));
      };
      const done = () => signal?.removeEventListener('abort', onAbort);
      this.streams.set(requestId, { started: false, onStart, onEvent, onEnd,
        resolve: value => { done(); resolve(value); }, reject: error => { done(); reject(error); } });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.socket.write(encode({ type: 'request', requestId, method, ...(target ? { target } : {}), ...(params ? { params } : {}) }));
    });
  }
  // Stop reading (the app then holds back events for this connection), and continue.
  pause() { this.socket.pause(); }
  resume() { this.socket.resume(); }
  // Resolves to { result, replayed }. An abort rejects that call with the
  // signal's reason (an already aborted signal sends nothing); `cancel` is sent
  // when no call on this connection waits for the request any more, and the app
  // stops it only when no other client waits on it either.
  request(method, { params, requestId = randomUUID(), target = { instance: this.record.instanceId } } = {}, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.closed) return Promise.reject(new ControlError('control_unavailable'));
    if (this.streams.has(requestId)) return Promise.reject(new ControlError('request_id_conflict', undefined, { requestId }));
    const hash = requestHash(method, target, params);
    let entry = this.pending.get(requestId);
    if (entry && entry.hash !== hash) return Promise.reject(new ControlError('request_id_conflict', undefined, { requestId }));
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: value => { signal?.removeEventListener('abort', onAbort); resolve(value); },
        reject: error => { signal?.removeEventListener('abort', onAbort); reject(error); },
      };
      const onAbort = () => {
        const current = this.pending.get(requestId);
        if (!current?.waiters.delete(waiter)) return;
        if (!current.waiters.size) {
          this.pending.delete(requestId);
          if (!this.socket.destroyed) this.socket.write(encode({ type: 'cancel', requestId }));
        }
        reject(abortReason(signal));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (entry) { entry.waiters.add(waiter); return; }
      entry = { hash, waiters: new Set([waiter]) };
      this.pending.set(requestId, entry);
      this.socket.write(encode({ type: 'request', requestId, method, ...(target ? { target } : {}), ...(params ? { params } : {}) }));
    });
  }
  close() { if (this.closed) return; this.closed = true; this.socket.destroy(); }
}

// Connects to one record's socket and completes the two-way proof. Rejects
// with a ControlError: control_unavailable (nothing listens: a stale record),
// unauthenticated (the app refused this record's credential), protocol_mismatch,
// or control_untrusted (the listener could not prove it owns the record).
export function connect(record, { timeout = 5000, signal, client = { name: 'beside-cli' } } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(record.socket);
    const reader = new FrameReader(RESPONSE_FRAME_LIMIT);
    const clientNonce = randomBytes(32).toString('hex');
    let stage = 'hello', connection = null, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
      if (error) { socket.destroy(); reject(error); } else resolve(value);
    };
    const onAbort = () => finish(abortReason(signal));
    const timer = setTimeout(() => finish(new ControlError('wait_timeout')), timeout);
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setEncoding('utf8');
    socket.on('error', error => {
      const code = ['ECONNREFUSED', 'ENOENT'].includes(error.code) ? 'control_unavailable' : error.code === 'EACCES' ? 'control_untrusted' : 'control_unavailable';
      if (!settled) finish(new ControlError(code, undefined, { instanceId: record.instanceId }));
      else connection?.fail(new ControlError('control_unavailable'));
    });
    socket.on('close', () => {
      if (!settled) finish(new ControlError(stage === 'welcome' ? 'unauthenticated' : 'control_unavailable', undefined, { instanceId: record.instanceId }));
      else connection?.fail(new ControlError('control_unavailable'));
    });
    socket.on('data', chunk => {
      let frames;
      try { frames = reader.push(chunk); } catch { finish(new ControlError('control_untrusted')); connection?.fail(new ControlError('control_untrusted')); return; }
      for (const frame of frames) {
        if (connection) { connection.receive(frame); continue; }
        if (frame.type === 'error') { finish(remoteError(frame.error)); return; }
        if (stage === 'hello') {
          if (frame.type !== 'hello' || frame.protocol !== PROTOCOL) { finish(new ControlError('control_untrusted')); return; }
          const versions = Array.isArray(frame.supportedVersions) ? frame.supportedVersions.filter(Number.isSafeInteger).slice(0, 16) : [];
          if (!versions.includes(PROTOCOL_VERSION)) { finish(new ControlError('protocol_mismatch', undefined, { appVersions: versions, cliVersion: PROTOCOL_VERSION })); return; }
          if (frame.instanceId !== record.instanceId || typeof frame.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(frame.nonce)) { finish(new ControlError('control_untrusted')); return; }
          stage = 'welcome';
          socket.serverNonce = frame.nonce;
          socket.write(encode({ type: 'auth', protocolVersion: PROTOCOL_VERSION, clientNonce,
            proof: proof(record.credential, 'client', record.instanceId, frame.nonce, clientNonce), client }));
        } else if (stage === 'welcome') {
          if (frame.type !== 'welcome' || frame.instanceId !== record.instanceId ||
              !sameProof(frame.proof, proof(record.credential, 'server', record.instanceId, socket.serverNonce, clientNonce))) {
            finish(new ControlError('control_untrusted')); return;
          }
          connection = new Connection(socket, record);
          finish(null, connection);
        }
      }
    });
  });
}
