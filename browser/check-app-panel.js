// Probe the compiled-in panel without injecting it or making a provider request.
const done = arguments[arguments.length - 1];
const win = Services.wm.getMostRecentWindow('navigator:browser');
const browser = win?.document.getElementById('beside-conversation-browser');
if (!browser?.messageManager) {
  done({ ready: false, reason: 'panel_missing' });
} else {
  const manager = browser.messageManager;
  const topic = 'Beside:AppCheck:' + Services.uuid.generateUUID().toString();
  const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  const listener = message => {
    manager.removeMessageListener(topic, listener);
    clearTimeout(timer);
    done({ ...message.data, remote: browser.isRemoteBrowser, content: browser.browsingContext.isContent });
  };
  manager.addMessageListener(topic, listener);
  const timer = setTimeout(() => {
    manager.removeMessageListener(topic, listener);
    done({ ready: false, reason: 'panel_timeout' });
  }, 20000);
  const source = `(() => {
    const deadline = Date.now() + 15000;
    const timer = content.setInterval(() => {
      const doc = content.document;
      const models = doc.querySelectorAll('#model-list [role="menuitemradio"]').length;
      const ready = models > 0 && doc.documentElement.dataset.connectionState === 'ready';
      if (ready || Date.now() > deadline) {
        content.clearInterval(timer);
        sendAsyncMessage(${JSON.stringify(topic)}, {ready, models,
          tokenRemovedFromURL: !content.location.hash,
          hasComposer: !!doc.getElementById('composer'),
          keychainDisabled: doc.getElementById('auth-login')?.disabled === true});
      }
    }, 100);
  })();`;
  manager.loadFrameScript('data:application/javascript,' + encodeURIComponent(source), false);
}
