// Headless packaged-app check. Fixture transcripts only; no model invocation.
const action = arguments[0], endpoint = arguments[1], done = arguments[arguments.length - 1];
const win = Services.wm.getMostRecentWindow('navigator:browser');
const browser = win.document.getElementById('beside-conversation-browser');
const manager = browser.messageManager;
const topic = 'Beside:UI:' + Services.uuid.generateUUID().toString();
const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
const timer = setTimeout(() => { manager.removeMessageListener(topic, listener); done({ ok: false, reason: 'timeout' }); }, 15000);
const listener = message => { clearTimeout(timer); manager.removeMessageListener(topic, listener); done(message.data); };
manager.addMessageListener(topic, listener);
const source = `(() => {
  const action = ${JSON.stringify(action)}, doc = content.document, $ = id => doc.getElementById(id);
  let phase = 'start';
  const pause = ms => new Promise(resolve => content.setTimeout(resolve, ms));
  const until = async check => { const limit = Date.now() + 8000; while (!check()) { if (Date.now() > limit) throw new Error('state timeout'); await pause(40); } };
  (async () => {
    if (action === 'short' || action === 'long') {
      phase = 'history';
      $('history-toggle').click();
      const title = action === 'short' ? 'UI 검사 · 표와 코드' : 'UI 검사 · 긴 대화';
      await until(() => [...$('history').querySelectorAll('button')].some(button => button.textContent === title));
      [...$('history').querySelectorAll('button')].find(button => button.textContent === title).click();
      phase = 'messages';
      await until(() => action === 'short' ? !!doc.querySelector('.markdown table') : $('messages').querySelectorAll('.message').length === 50);
      await pause(100);
      if (action === 'short') {
        const list = $('messages'); list.scrollTop = 0;
        return { ok: doc.querySelectorAll('tbody tr').length === 2 && !!doc.querySelector('.code-copy') && !!doc.querySelector('.page-source a'), rows: doc.querySelectorAll('tbody tr').length };
      }
      const list = $('messages'); list.scrollTop = Math.min(250, list.scrollHeight / 2);
      await pause(100);
      const buttonShown = !$('jump-latest').hidden;
      $('jump-latest').click();
      await until(() => list.scrollHeight - list.scrollTop - list.clientHeight < 80);
      return { ok: buttonShown && $('jump-latest').hidden, buttonShown };
    }
    if (action === 'menus') {
      $('settings-toggle').click(); await pause(100);
      const settings = $('settings-dialog').open && !$('settings').hidden && !!$('local-form') && !!$('key-remove');
      $('settings-models').click(); await pause(100);
      const models = $('model-picker').open && !$('settings-dialog').open;
      doc.querySelector('[data-close="model-picker"]')?.click();
      $('model-picker').close();
      return { ok: settings && models, settings, models };
    }
    if (action === 'local') {
      phase = 'local-settings';
      $('settings-toggle').click(); await pause(100);
      $('local-url').value = ${JSON.stringify(endpoint)};
      $('local-model').value = 'beside-fixture'; $('local-key').value = '';
      $('local-form').requestSubmit();
      await until(() => $('local-note').textContent.includes('모델을 추가'));
      doc.querySelector('[data-close="settings-dialog"]').click();
      $('new').click();
      await until(() => doc.documentElement.dataset.connectionState === 'ready');
      $('model-toggle').click();
      await until(() => !!doc.querySelector('[data-provider="beside-local"]'));
      doc.querySelector('[data-provider="beside-local"]').click();
      phase = 'local-response';
      $('prompt').value = 'UI 연결 검사'; $('composer').requestSubmit();
      await until(() => $('messages').textContent.includes('로컬 연결 확인') && $('stop').hidden);
      const completed = $('prompt').value === '' && !$('send').disabled;
      $('settings-toggle').click();
      await until(() => !!$('local-connections').querySelector('button'));
      $('local-connections').querySelector('button').click();
      await until(() => !$('local-connections').querySelector('button') && $('send').disabled);
      doc.querySelector('[data-close="settings-dialog"]').click();
      return { ok: completed && $('send').disabled, completed, removed: $('send').disabled };
    }
    if (action === 'layout') {
      await pause(100);
      const footer = doc.querySelector('.chat-footer').getBoundingClientRect(), composer = $('composer').getBoundingClientRect();
      const box = $('messages').getBoundingClientRect();
      const noOverflow = doc.documentElement.scrollWidth <= content.innerWidth + 1;
      return { ok: noOverflow && footer.bottom <= content.innerHeight + 1 && box.bottom <= footer.top + 1 && composer.width > 200,
        noOverflow, width: content.innerWidth, height: content.innerHeight,
        dark: content.matchMedia('(prefers-color-scheme: dark)').matches,
        background: content.getComputedStyle(doc.body).backgroundColor,
        foreground: content.getComputedStyle(doc.body).color,
        sourceColor: content.getComputedStyle(doc.querySelector('.page-source')).color };
    }
    throw new Error('unknown action');
  })().then(result => sendAsyncMessage(${JSON.stringify(topic)}, result))
    .catch(error => sendAsyncMessage(${JSON.stringify(topic)}, { ok: false, reason: String(error), phase,
      historyButtons: $('history').querySelectorAll('button').length, messages: $('messages').querySelectorAll('.message').length,
      status: $('status').textContent, title: $('chat-title').textContent, tables: doc.querySelectorAll('table').length }));
})();`;
manager.loadFrameScript('data:application/javascript;charset=utf-8,' + encodeURIComponent(source), false);
