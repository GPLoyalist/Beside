// Firefox content-modal prompts only; no window/tab auth or unload prompts.
export function createPageDialog({ contentModal, setTimeout, clearTimeout }) {
  return async function pageDialog(control, p) {
    const fail = reason => ({ error: 'management_failed', reason });
    if (!p || Object.keys(p).some(k => !['tab','action','dialog','value','deadline'].includes(k)) ||
        !['status','accept','cancel'].includes(p.action ?? 'status') || !Number.isFinite(p.deadline) ||
        p.value !== undefined && (typeof p.value !== 'string' || p.value.length > 4096) ||
        p.dialog !== undefined && (typeof p.dialog !== 'string' || p.dialog.length > 128)) return fail('unsupported');
    const found = control.findTab(p.tab);
    if (!found) return fail('not_found');
    const {win,tab} = found, browser = tab.linkedBrowser, bc = browser.browsingContext, wgp = bc?.currentWindowGlobal;
    const alive = () => !win.closed && control.findTab(p.tab)?.tab === tab && control.findTab(p.tab)?.win === win &&
      win.gBrowser.selectedTab === tab && tab.linkedBrowser === browser && browser.browsingContext === bc && bc.currentWindowGlobal === wgp;
    if (!alive() || !/^https?:/.test(browser.currentURI?.spec ?? '') || !bc?.isContent) return fail('unsupported');
    // Inspect only the native box already created by PromptParent. A status
    // query must not construct a new dialog stack/content manager.
    const manager = browser.tabDialogBox?._contentDialogManager;
    const dialogs = manager?.dialogs ?? [];
    if (!Array.isArray(dialogs) || dialogs.length > 16) return fail('unsupported');
    const sub = dialogs[0], promptWin = sub?._frame?.contentWindow, dialog = promptWin?.Dialog, args = dialog?.args;
    if (!sub) return p.action && p.action !== 'status' ? fail('not_found') : {tab:p.tab,dialog:null,type:null,status:'none',accepted:null};
    // owningBrowsingContext is set by PromptParent, never supplied by a page.
    if (sub._openedURL !== 'chrome://global/content/commonDialog.xhtml' || sub._isClosing ||
        args?.modalType !== contentModal || args.owningBrowsingContext !== bc || args.inPermitUnload ||
        !['alert','alertCheck','confirm','confirmCheck','prompt'].includes(args.promptType) || !args.promptPrincipal?.isContentPrincipal ||
        args.promptPrincipal.addonPolicy || args.channel || args.authOrigin ||
        typeof sub.promptID !== 'string' || !/^id\{[0-9a-f-]{36}\}$/i.test(sub.promptID)) return fail('unsupported');
    const id = sub.promptID, nativeType = args.promptType;
    const type = nativeType === 'alertCheck' ? 'alert' : nativeType === 'confirmCheck' ? 'confirm' : nativeType;
    const answer = (status,accepted=null) => ({tab:p.tab,dialog:id,type,status,accepted});
    if ((p.action ?? 'status') === 'status') return answer('open');
    if (p.dialog !== id) return fail('not_found');
    if (p.value !== undefined && (type !== 'prompt' || p.action !== 'accept') || type === 'alert' && p.action === 'cancel') return fail('unsupported');
    if (Date.now() >= p.deadline || !alive()) return fail('unknown');
    // DOMModalDialogClosed occurs after PromptParent copies the native return
    // bag. It does not prove the remote page resumed its JavaScript.
    return new Promise(resolve => {
      let timer, done = false;
      const finish = value => { if(done)return; done=true; win.removeEventListener('DOMModalDialogClosed',closed,true); clearTimeout(timer); resolve(value); };
      const closed = event => {
        if (event.target !== browser || event.detail?.owningBrowsingContext !== bc || event.detail?.promptType !== nativeType) return;
        // alert/alertCheck have no return value: Prompter omits `ok`, and
        // propBagToObject copies only the caller's original fields. Thus
        // PromptParent's close event has undefined areLeaving for alerts.
        // CommonDialog still records the actual accept in its own args.ok.
        const nativeReturnMatches = type === 'alert' ? event.detail.areLeaving === undefined : event.detail.areLeaving === args.ok;
        if (!alive() || !sub._isClosing || args.promptAborted || typeof args.ok !== 'boolean' ||
            !nativeReturnMatches || args.ok !== (p.action === 'accept')) return finish(fail('unknown'));
        finish(answer('closed',args.ok));
      };
      win.addEventListener('DOMModalDialogClosed',closed,true);
      timer = setTimeout(() => finish(fail('unknown')),Math.max(1,p.deadline-Date.now()));
      try {
        if (!alive() || manager.dialogs[0] !== sub || sub._isClosing) return finish(fail('unknown'));
        const root = promptWin.document.getElementById('commonDialog');
        const button = root.getButton(p.action === 'accept' ? 'accept' : 'cancel');
        if (!button || button.disabled || button.hidden) return finish(fail('unsupported'));
        if (p.value !== undefined) dialog.ui.loginTextbox.value = p.value;
        if (p.action === 'accept') root.acceptDialog(); else root.cancelDialog();
      } catch { finish(fail('unknown')); }
    });
  };
}

export function handlePageDialog(control,params) {
  const {setTimeout,clearTimeout} = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  return createPageDialog({contentModal:Ci.nsIPrompt.MODAL_TYPE_CONTENT,setTimeout,clearTimeout})(control,params);
}
