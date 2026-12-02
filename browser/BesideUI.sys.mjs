// Existing chrome panel owns all state; this adapter only invokes its GUI API.
export async function handleUI(control, action, args) {
  let applied = false;
  try {
    const allowed = action === 'panel' ? ['window','open','mode','width','deadline'] : ['window','view','id','deadline'];
    if (!args || Object.keys(args).some(k => !allowed.includes(k)) || !Number.isSafeInteger(args.deadline) ||
        typeof args.window !== 'string' || !['panel','conversation'].includes(action)) return { error: 'invalid_params' };
    if (action === 'panel' && (args.open !== undefined && typeof args.open !== 'boolean' || args.mode !== undefined && !['side','full'].includes(args.mode) || args.width !== undefined && (!Number.isInteger(args.width) || args.width < 300 || args.width > 800))) return { error: 'invalid_params' };
    if (action === 'conversation' && (!['session','history','new','settings'].includes(args.view) || (args.view === 'session' ? !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(args.id ?? '') : args.id !== undefined))) return { error: 'invalid_params' };
    const win = control.findWindow(args.window);
    if (!win) return { error: 'window_not_found' };
    const { Beside } = ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs');
    const panel = Beside.panels.get(win);
    if (!panel) return { error: 'batch_unavailable' };
    if (win.closed || control.findWindow(args.window) !== win || Services.startup.shuttingDown || control.quitting || Date.now() >= args.deadline) return { error: 'batch_refused' };
    if (action === 'conversation') {
      // command may queue while the shell connects; this is dispatch, not load ACK.
      applied = true; panel.command(args.view, args.id);
    } else {
      if (args.mode !== undefined) { applied = true; panel.setMode(args.mode); }
      if (args.open !== undefined) { applied = true; panel.setOpen(args.open); }
      if (args.width !== undefined) { applied = true; panel.resize(args.width, true); }
    }
    return { window: args.window, open: panel.open, mode: panel.mode,
      width: Number(win.document.getElementById('beside-conversation-splitter').getAttribute('aria-valuenow')),
      delivery: action === 'conversation' ? 'requested' : 'observed' };
  } catch { return { error: applied ? 'outcome_unknown' : 'batch_unavailable' }; }
}
