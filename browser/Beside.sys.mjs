// Parent-process module compiled into the Beside browser. Never exposed to pages.
import { Subprocess } from 'resource://gre/modules/Subprocess.sys.mjs';
import { AsyncShutdown } from 'resource://gre/modules/AsyncShutdown.sys.mjs';
import { setTimeout, clearTimeout } from 'resource://gre/modules/Timer.sys.mjs';
import { attachPanel } from 'resource:///modules/BesidePanel.sys.mjs';
import { BesidePages } from 'resource:///modules/BesidePages.sys.mjs';
import { BesidePasswords } from 'resource:///modules/BesidePasswords.sys.mjs';
import { BesideControl, PipeWriter } from 'resource:///modules/BesideControl.sys.mjs';

export const Beside = {
  initialized: false,
  stopping: false,
  process: null,
  launchId: null,
  // The service pipe's only writer (BesideControl.PipeWriter), while it is read.
  writer: null,
  startup: null,
  panels: new Map(),

  init() {
    if (this.initialized) return;
    this.initialized = true;
    // `beside app start` names its launch; only this boot's service reports
    // it, so it is cleared for anything this process starts later (a restart).
    const launch = Services.env.get('BESIDE_LAUNCH_ID');
    this.launchId = /^[a-f0-9]{24}$/.test(launch) ? launch : null;
    if (launch) Services.env.set('BESIDE_LAUNCH_ID', '');
    BesidePages.init();
    BesidePasswords.init();
    Services.obs.addObserver(this, 'browser-delayed-startup-finished');
    Services.obs.addObserver(this, 'quit-application-granted');
    AsyncShutdown.profileBeforeChange.addBlocker('Beside: close conversation service', () => this.shutdown());
    for (const win of Services.wm.getEnumerator('navigator:browser')) {
      if (win.gBrowserInit?.delayedStartupFinished) this.attach(win);
    }
  },

  observe(win, topic) {
    if (topic === 'browser-delayed-startup-finished') this.attach(win);
    if (topic === 'quit-application-granted') {
      for (const scope of [...BesidePages.tasks.keys()]) void BesidePages.handle({ op: 'task-release', scope }).catch(() => {});
    }
  },

  attach(win) {
    if (this.stopping || this.panels.has(win)) return;
    const panel = attachPanel(win);
    const context = BesidePages.attach(win);
    this.panels.set(win, panel);
    win.addEventListener('unload', () => this.panels.delete(win), { once: true });
    this.startup ||= this.startService();
    this.startup.then(connection => {
      if (!win.closed && !this.stopping) panel.connect({ ...connection, context });
    }).catch(() => {
      if (!win.closed) panel.fail();
    });
  },

  async startService() {
    const executable = Services.dirsvc.get('XREExeF', Ci.nsIFile).path;
    const resources = PathUtils.join(PathUtils.parent(PathUtils.parent(executable)), 'Resources', 'beside');
    const root = PathUtils.join(PathUtils.profileDir, 'beside');
    const home = PathUtils.join(root, 'runtime-home');
    const temp = PathUtils.join(root, 'tmp');
    const data = PathUtils.join(root, 'sessions');
    for (const path of [root, home, temp, data]) {
      await IOUtils.makeDirectory(path, { permissions: 0o700, ignoreExisting: true, createAncestors: true });
    }
    if (this.stopping) throw new Error('Beside is shutting down');
    const node = PathUtils.join(resources, 'runtime', 'node', 'bin', 'node');
    // Only the dedicated verification profile enables this. Normal app launches
    // initialize the signed Keychain helper; verification never opens accounts.
    const verification = Services.prefs.getBoolPref('beside.verifyApp', false);
    const proc = await Subprocess.call({
      command: node,
      arguments: [PathUtils.join(resources, 'src', 'app-entry.mjs'), ...(verification ? ['--verify-app'] : [])],
      workdir: resources,
      environmentAppend: false,
      environment: {
        HOME: home, TMPDIR: temp, LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin',
        BESIDE_DATA_DIR: data,
        // Identity the control socket announces for this profile (BesideControl).
        BESIDE_PROFILE_ID: BesideControl.profileId(), BESIDE_APP_VERSION: Services.appinfo.version,
        ...(this.launchId ? { BESIDE_LAUNCH_ID: this.launchId } : {}),
        WS_NO_BUFFER_UTIL: '1', WS_NO_UTF_8_VALIDATE: '1',
        OPENAI_LOG: 'off', ANTHROPIC_LOG: 'off', AWS_EC2_METADATA_DISABLED: 'true',
      },
      stderr: 'pipe',
    });
    this.process = proc;
    // Drain stderr without retaining raw provider or native diagnostics.
    const drain = async pipe => {
      try { while (await pipe.readString()) { /* intentionally discarded */ } }
      catch { /* pipe closes with process */ }
      finally { await pipe.close().catch(() => {}); }
    };
    void drain(proc.stderr);
    void proc.wait().then(() => {
      if (!this.stopping) for (const panel of this.panels.values()) panel.fail();
    }).catch(() => {});
    let timer;
    const ready = async () => {
      let buffer = '';
      while (!buffer.includes('\n')) {
        const chunk = await proc.stdout.readString();
        if (!chunk) throw new Error('Beside service exited during startup');
        buffer += chunk;
        if (buffer.length > 8192) throw new Error('Invalid Beside startup message');
      }
      const result = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
      if (result.type === 'failed' && result.control === true) {
        // The conversation service could not start, but its control socket is
        // up: keep the process and answer its control requests. Panels fail.
        void this.readCommands(proc, buffer.slice(buffer.indexOf('\n') + 1));
        throw Object.assign(new Error('Beside conversation service unavailable'), { degraded: true });
      }
      if (result.type !== 'ready' || !/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(result.origin) ||
          !/^[a-f0-9]{64}$/.test(result.token)) throw new Error('Invalid Beside connection');
      void this.readCommands(proc, buffer.slice(buffer.indexOf('\n') + 1));
      // The only origin whose one-use PDF links the browser's reader may open.
      BesidePages.serviceOrigin = result.origin;
      return { origin: result.origin, token: result.token };
    };
    try {
      if (this.stopping) throw new Error('Beside is shutting down');
      return await Promise.race([ready(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Beside startup timed out')), 20000);
      })]);
    } catch (error) {
      if (!error.degraded) {
        await proc.kill(3000);
        await proc.stdout.close().catch(() => {});
      }
      throw error;
    } finally { clearTimeout(timer); }
  },

  async readCommands(proc, buffer) {
    // Every line to the service goes through one writer, in order: answers,
    // and window events for the control broker as their own message type,
    // only once the service has sent its first line.
    const writer = new PipeWriter(data => proc.stdin.write(data));
    this.writer?.close();
    this.writer = writer;
    BesideControl.connect(writer);
    const respond = async request => {
      // control-* requests come from the control broker and are answered in
      // order with the events (BesideControl.respond); everything else is the AI's page access.
      if (typeof request.op === 'string' && request.op.startsWith('control-')) { BesideControl.respond(request); return; }
      let response;
      try { response = { ok: true, value: await BesidePages.handle(request) }; }
      catch { response = { ok: false }; }
      writer.send({ type: 'browser-result', id: request.id, ...response });
    };
    try {
      while (!this.stopping) {
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          if (end > 8192) throw new Error('Invalid browser command');
          const request = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
          if (request.type !== 'browser-request' || typeof request.id !== 'string' || request.id.length > 64) throw new Error('Invalid browser command');
          // Independent bounded reads must not block releases or other windows.
          void respond(request);
        }
        if (buffer.length > 8192) throw new Error('Invalid browser command');
        const chunk = await proc.stdout.readString();
        if (!chunk) break;
        buffer += chunk;
      }
    } catch { if (!this.stopping) await proc.kill(3000); }
    finally {
      BesideControl.disconnect(writer);
      // The reader is gone (shutdown drains and closes the writer itself); a
      // write still in progress finishes or fails on its own.
      if (!this.stopping) {
        writer.close();
        if (this.writer === writer) this.writer = null;
      }
    }
  },

  async shutdown() {
    this.stopping = true;
    for (const scope of [...BesidePages.tasks.keys()]) {
      await BesidePages.handle({ op: 'task-release', scope }).catch(() => {});
    }
    Services.obs.removeObserver(this, 'browser-delayed-startup-finished');
    Services.obs.removeObserver(this, 'quit-application-granted');
    // Await a concurrent spawn so it cannot escape the shutdown barrier.
    await this.startup?.catch(() => {});
    // Window listeners go before the pipe closes. What is queued is written
    // for at most a second; a service that stops reading gets its pipe closed
    // anyway (force: the unfinished write is dropped, not waited for).
    BesideControl.disconnect();
    const flushed = this.writer ? await this.writer.drain(1000) : true;
    this.writer?.close();
    this.writer = null;
    if (this.process) {
      await this.process.stdin.close(!flushed).catch(() => {});
      await this.process.kill(5000);
      await this.process.stdout.close().catch(() => {});
      await this.process.stderr.close().catch(() => {});
    }
    this.panels.clear();
  },
};
