// Local development check only. Reads readiness, never keys or conversation text.
const formattingSource = arguments[0];
const done = arguments[arguments.length - 1];
const win = Services.wm.getMostRecentWindow('navigator:browser');
const browser = win.document.getElementById('beside-conversation-browser');
const manager = browser.messageManager;
const topic = 'Beside:PanelCheck:' + Services.uuid.generateUUID().toString();
let timer;
const listener = message => {
  manager.removeMessageListener(topic, listener);
  clearTimeout(timer);
  done(message.data);
};
manager.addMessageListener(topic, listener);
timer = setTimeout(() => {
  manager.removeMessageListener(topic, listener);
  done({ ready: false, timeout: true });
}, 18000);
const source = `(() => {
  ${formattingSource.replaceAll('export ', '')}
  const probe = content.document.createElement('article');
  appendMessageText(probe, '# Heading\\n**bold** and [safe](https://example.org)\\n- list\\n<img src=x onerror=alert(1)>\\n[bad](javascript:alert(1))');
  const formatted = probe.querySelector('h1')?.textContent === 'Heading' &&
    probe.querySelector('strong')?.textContent === 'bold' && probe.querySelector('li') &&
    probe.querySelectorAll('a').length === 1 && !probe.querySelector('img,script') &&
    probe.textContent.includes('<img');
  const deadline = Date.now() + 15000;
  const timer = content.setInterval(() => {
    const doc = content.document;
    const count = doc.querySelectorAll('#model-list [role="menuitemradio"]').length;
    const ready = count > 0 && doc.documentElement.dataset.connectionState === 'ready' &&
      doc.getElementById('auth-login')?.disabled === true;
    if (ready || Date.now() > deadline) {
      content.clearInterval(timer);
      sendAsyncMessage(${JSON.stringify(topic)}, {
        ready: ready && !!formatted, formatted: !!formatted, models: count, tokenRemovedFromURL: !content.location.hash,
        hasComposer: !!doc.getElementById('composer'),
        hasChatGPTSettings: !!doc.getElementById('chatgpt-settings'),
        chatGPTLoginDisabledWithoutVault: doc.getElementById('auth-login')?.disabled === true,
        hasUsageLink: doc.querySelector('#plan-usage a')?.href === 'https://chatgpt.com/settings/usage'
      });
    }
  }, 100);
})();`;
manager.loadFrameScript('data:application/javascript,' + encodeURIComponent(source), false);
