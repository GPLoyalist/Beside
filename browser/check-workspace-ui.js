// Exercise the packaged full conversation and stable native new-tab document.
const action = arguments[0], endpoint = arguments[1], done = arguments[arguments.length - 1];
const win = Services.wm.getMostRecentWindow('navigator:browser'), doc = win.document;
const { Beside } = ChromeUtils.importESModule('resource:///modules/Beside.sys.mjs');
const { homeForActor } = ChromeUtils.importESModule('resource:///modules/BesideHomeParent.sys.mjs');
const panel = Beside.panels.get(win), browser = panel.browser;
const pause = ms => new Promise(resolve => win.setTimeout(resolve, ms));
const content = (target, source) => new Promise((resolve, reject) => {
  const manager = target.messageManager, topic = 'Beside:Workspace:' + Services.uuid.generateUUID().toString();
  const timer = win.setTimeout(() => { manager.removeMessageListener(topic, listener); reject(new Error('Content timeout')); }, 6000);
  const listener = message => { win.clearTimeout(timer); manager.removeMessageListener(topic, listener); message.data?.error ? reject(new Error(message.data.error)) : resolve(message.data); };
  manager.addMessageListener(topic, listener);
  manager.loadFrameScript('data:application/javascript;charset=utf-8,' + encodeURIComponent(`(() => { const doc=content.document; try { sendAsyncMessage(${JSON.stringify(topic)}, (()=>{${source}})()); } catch(error) { sendAsyncMessage(${JSON.stringify(topic)}, {error:String(error)}); } })();`), false);
});
const until = async check => { const limit = Date.now() + 10000; while (!await check()) { if (Date.now() > limit) throw new Error('Workspace state timeout'); await pause(50); } };
let phase = 'start';
(async () => {
  if (action === 'newtab') {
    panel.setOpen(false, false);
    let tab = [...win.gBrowser.tabs].find(tab => tab.getAttribute('beside-verification-home') === 'true');
    if (!tab) { const existing = new Set(win.gBrowser.tabs); doc.getElementById('beside-new-tab').click(); await until(() => !existing.has(win.gBrowser.selectedTab)); tab = win.gBrowser.selectedTab; tab.setAttribute('beside-verification-home', 'true'); }
    win.gBrowser.selectedTab = tab;
    phase = 'home-load';
    await until(() => tab.linkedBrowser.currentURI.spec === 'about:newtab' && !tab.linkedBrowser.webProgress.isLoadingDocument);
    phase = 'home-cards';
    await until(async () => await content(tab.linkedBrowser, 'return !!doc.getElementById("query") && doc.querySelectorAll(".card").length >= 2;'));
    const actor = tab.linkedBrowser.browsingContext.currentWindowGlobal.getActor('BesideHome');
    const owned = !!homeForActor(actor);
    const mode = await content(tab.linkedBrowser, 'doc.getElementById("ask-mode").click(); const ask=doc.getElementById("ask-mode").getAttribute("aria-pressed")==="true"; doc.getElementById("search-mode").click(); return ask;');
    phase = 'home-card-open';
    const title = await content(tab.linkedBrowser, 'const card=doc.querySelector(".card"); const title=card.querySelector("strong").textContent; card.click(); return title;');
    await until(async () => panel.mode === 'full' && (await content(browser, 'return doc.getElementById("chat-title").textContent;')) === title);
    tab.click(); await until(() => !panel.open);
    phase = 'background-home';
    const background = win.gBrowser.addTrustedTab('about:newtab', {inBackground:true,skipAnimation:true});
    background.setAttribute('beside-verification-home', 'true');
    await until(() => background.linkedBrowser.currentURI.spec === 'about:newtab' && !background.linkedBrowser.webProgress.isLoadingDocument);
    await content(background.linkedBrowser, 'content.dispatchEvent(new content.CustomEvent("BesideHomeRequest",{detail:JSON.stringify({type:"history"})})); return true;');
    await pause(150);
    const backgroundRejected = !panel.open;
    win.gBrowser.removeTab(background);
    phase = 'home-search';
    await content(tab.linkedBrowser, 'doc.getElementById("query").value=' + JSON.stringify(endpoint) + '; doc.getElementById("search").requestSubmit(); return true;');
    await until(() => tab.linkedBrowser.currentURI.spec === endpoint && !tab.linkedBrowser.webProgress.isLoadingDocument);
    const search = await content(tab.linkedBrowser, 'return doc.title === "Beside page read fixture";');
    tab.linkedBrowser.loadURI(Services.io.newURI('about:newtab'), {triggeringPrincipal:Services.scriptSecurityManager.getSystemPrincipal()});
    await until(async () => await content(tab.linkedBrowser, 'return doc.querySelectorAll(".card").length >= 2;'));
    const palette = await content(tab.linkedBrowser, 'return content.getComputedStyle(doc.documentElement).backgroundColor === "rgb(255, 255, 255)" && content.getComputedStyle(doc.querySelector(".card")).boxShadow !== "none";');
    return { ok: owned && mode && search && backgroundRejected && palette && !panel.open, owned, mode, search, backgroundRejected, palette };

  }
  const global = browser.browsingContext.currentWindowGlobal;
  if (action === 'full') {
    panel.command('new');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.connectionState === "ready" && !!doc.getElementById("welcome");'));
    await content(browser, 'doc.getElementById("prompt").value="화면 전환 검사"; return true;');
    doc.getElementById('beside-panel-button').doCommand();
    await until(() => panel.mode === 'side' && panel.open);
    await content(browser, 'doc.getElementById("panel-expand").click(); return true;');
    await until(() => panel.mode === 'full');
    const draft = await content(browser, 'const same=doc.getElementById("prompt").value==="화면 전환 검사"; doc.getElementById("prompt").value=""; return same;');
    phase = 'bookmark-drop';
    const {PlacesUtils} = ChromeUtils.importESModule('resource://gre/modules/PlacesUtils.sys.mjs');
    const bookmarkURL = endpoint + 'bookmark-ui';
    const transfer = new win.DataTransfer(); transfer.setData('text/plain', bookmarkURL);
    doc.getElementById('beside-bookmarks-all').parentElement.dispatchEvent(new win.DragEvent('drop', {bubbles:true,dataTransfer:transfer}));
    let saved;
    await until(async () => { saved=await PlacesUtils.bookmarks.fetch({url:bookmarkURL}); return !!saved && !!doc.getElementById('beside-bookmark-' + saved.guid); });
    await PlacesUtils.bookmarks.remove(saved.guid);
    await until(() => !doc.getElementById('beside-bookmarks-all').hidden);
    const pane = doc.getElementById('beside-conversation-pane'), rect = pane.getBoundingClientRect();
    // Pages stay laid out beneath the conversation so background task tabs keep loading.
    const pages = doc.getElementById('tabbrowser-tabbox').getBoundingClientRect().width;
    const covered = pane.contains(doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    return { ok: draft && browser.browsingContext.currentWindowGlobal === global && rect.width > 800 && pages > 250 && covered, sameDocument:browser.browsingContext.currentWindowGlobal === global, width:rect.width, pages, covered };
  }
  if (action === 'hub') {
    panel.command('history');
    await until(async () => await content(browser, 'return !doc.getElementById("conversation-hub").hidden && doc.querySelectorAll(".conversation-card").length >= 2;'));
    const filtered = await content(browser, 'const input=doc.getElementById("hub-search"); input.value="없는 검색어 1982"; input.dispatchEvent(new content.Event("input")); const empty=doc.querySelectorAll(".conversation-card").length===0; input.value=""; input.dispatchEvent(new content.Event("input")); return empty;');
    return {ok:filtered && panel.mode === 'full'};
  }
  if (action === 'settings') {
    panel.command('settings');
    await until(async () => await content(browser, 'return doc.getElementById("settings-dialog").open;'));
    return await content(browser, 'doc.querySelector("[data-settings-section=api-settings]").click(); const api=!doc.getElementById("api-settings").hidden && doc.getElementById("chatgpt-settings").hidden; doc.querySelector("[data-settings-section=chatgpt-settings]").click(); const rect=doc.querySelector(".settings-nav").getBoundingClientRect(); return {ok:api && rect.width>180,navWidth:rect.width};');
  }
  if (action === 'passwords') {
    // Firefox's login store behind Aside's Password page; no value reaches the conversation.
    const { BesidePasswords } = ChromeUtils.importESModule('resource:///modules/BesidePasswords.sys.mjs');
    const origin = new URL(endpoint).origin, password = 'beside-check-password';
    const token = Cc['@mozilla.org/security/internalkeytoken;1'].createInstance(Ci.nsIPKCS11Token);
    const remember = Services.prefs.getBoolPref('signon.rememberSignons');
    // Marionette turns login saving off by default in its test profile.
    Services.prefs.setBoolPref('signon.rememberSignons', true);
    const info = Cc['@mozilla.org/login-manager/loginInfo;1'].createInstance(Ci.nsILoginInfo);
    info.init(origin, origin, null, 'beside-settings-user', 'SETTINGS_SECRET_MARKER', '', '');
    const saved = await Services.logins.addLoginAsync(info);
    try {
      // The settings command toggles; the previous action may have left it open.
      if (!await content(browser, 'return doc.getElementById("settings-dialog").open;')) panel.command('settings');
      await until(async () => await content(browser, 'return doc.getElementById("settings-dialog").open;'));
      phase = 'password-page';
      await content(browser, 'doc.getElementById("password-nav").click(); return true;');
      await until(async () => await content(browser, 'return !doc.getElementById("password-settings").hidden && !doc.getElementById("pw-sections").hidden && /로그인 [1-9]/.test(doc.getElementById("pw-count").textContent);'));
      const leaked = await content(browser, 'const html=doc.documentElement.outerHTML; return html.includes("SETTINGS_SECRET_MARKER") || html.includes("beside-settings-user");');
      phase = 'password-switch';
      const autofill = Services.prefs.getBoolPref('signon.autofillForms');
      await content(browser, 'doc.getElementById("pw-autofill").click(); return true;');
      await until(() => Services.prefs.getBoolPref('signon.autofillForms') !== autofill);
      // The returned state, not the click, hides the follow-up rows.
      await until(async () => await content(browser, 'return doc.getElementById("pw-submit-row").hidden === ' + autofill + ';'));
      const hidesSubmit = true;
      await content(browser, 'doc.getElementById("pw-autofill").click(); return true;');
      await until(() => Services.prefs.getBoolPref('signon.autofillForms') === autofill);
      await content(browser, 'const select=doc.getElementById("pw-agent"); select.value="never"; select.dispatchEvent(new content.Event("change")); return true;');
      await until(() => Services.prefs.getStringPref('beside.passwords.agentAccess', '') === 'never');
      Services.prefs.clearUserPref('beside.passwords.agentAccess');
      phase = 'password-exclude';
      await content(browser, 'doc.getElementById("pw-excluded-details").open=true; doc.getElementById("pw-exclude-input").value="Excluded.Example"; doc.getElementById("pw-exclude-form").requestSubmit(); return true;');
      await until(() => !Services.logins.getLoginSavingEnabled('https://excluded.example'));
      await until(async () => await content(browser, 'return [...doc.querySelectorAll("#pw-excluded li")].some(li => li.textContent === "excluded.example");'));
      const blocked = BesidePasswords.blocked('https://excluded.example', null) === 'site-excluded' && BesidePasswords.blocked(origin, null) === null;
      await content(browser, 'doc.querySelector("#pw-excluded li button").click(); return true;');
      await until(() => Services.logins.getLoginSavingEnabled('https://excluded.example'));
      await content(browser, 'doc.getElementById("pw-exclude-input").value="https://example.com/path"; doc.getElementById("pw-exclude-form").requestSubmit(); return true;');
      await until(async () => await content(browser, 'return doc.getElementById("pw-status").textContent.includes("example.com");'));
      const invalidKept = Services.logins.getAllDisabledHosts().every(host => !host.includes('example.com'));
      phase = 'password-lock';
      await token.changePassword('', password);
      await BesidePasswords.lock();
      await until(async () => await content(browser, 'return !doc.getElementById("pw-locked").hidden && doc.getElementById("pw-sections").hidden;'));
      // Counting the plain index must not raise the unlock prompt while locked.
      const lockedCount = (await BesidePasswords.state()).count >= 1 && !Services.logins.uiBusy;
      Cc['@mozilla.org/security/sdr;1'].getService(Ci.nsISecretDecoderRing).login(password);
      Services.obs.notifyObservers(null, 'passwordmgr-crypto-login');
      await until(async () => await content(browser, 'return doc.getElementById("pw-locked").hidden && !doc.getElementById("pw-sections").hidden && !doc.getElementById("pw-autolock-row").hidden && !doc.getElementById("pw-password-change").hidden;'));
      const scheduled = BesidePasswords.lockTimer !== null;
      await token.changePassword(password, '');
      Services.obs.notifyObservers(null, 'passwordmgr-primary-pw-changed');
      await until(async () => await content(browser, 'return doc.getElementById("pw-autolock-row").hidden && !doc.getElementById("pw-password-set").hidden;'));
      // A new empty tab and an already selected about:logins do not dispatch
      // TabSelect when Firefox reuses them. Both must uncover the native page.
      phase = 'password-list';
      const originalTab = win.gBrowser.selectedTab;
      const listTab = win.gBrowser.addTrustedTab('about:blank', {skipAnimation:true});
      let listVisible = false, reusedListVisible = false, reusedListState = null;
      try {
        win.gBrowser.selectedTab = listTab;
        panel.setMode('full'); panel.setOpen(true, false);
        await content(browser, 'doc.getElementById("pw-open-list").click(); return true;');
        await until(() => listTab.linkedBrowser.currentURI.spec.startsWith('about:logins') &&
          listTab.linkedBrowser.currentURI.ref && !listTab.linkedBrowser.webProgress.isLoadingDocument);
        const selectedLogin = listTab.linkedBrowser.currentURI.ref;
        const tabCount = win.gBrowser.tabs.length;
        const visible = () => !panel.open && doc.documentElement.getAttribute('beside-view') === 'web' &&
          win.gBrowser.selectedTab === listTab && !doc.getElementById('beside-conversation-pane').getBoundingClientRect().width;
        listVisible = visible();
        panel.setMode('full'); panel.setOpen(true, false);
        await content(browser, 'doc.getElementById("pw-open-list").click(); return true;');
        await until(() => !panel.open);
        reusedListVisible = visible() && win.gBrowser.tabs.length === tabCount &&
          listTab.linkedBrowser.currentURI.ref === selectedLogin;
        reusedListState = { open:panel.open, view:doc.documentElement.getAttribute('beside-view'),
          sameTab:win.gBrowser.selectedTab === listTab, width:doc.getElementById('beside-conversation-pane').getBoundingClientRect().width };
      } finally {
        win.gBrowser.selectedTab = originalTab;
        win.gBrowser.removeTab(listTab);
        panel.setMode('full'); panel.setOpen(true, false);
      }
      return { ok: !leaked && hidesSubmit && blocked && invalidKept && lockedCount && scheduled && listVisible && reusedListVisible && panel.mode === 'full',
        leaked, hidesSubmit, blocked, invalidKept, lockedCount, scheduled, listVisible, reusedListVisible, reusedListState };
    } finally {
      if (token.hasPassword) await token.changePassword(password, '').catch(() => {});
      Services.prefs.setBoolPref('signon.rememberSignons', remember);
      Services.prefs.clearUserPref('beside.passwords.agentAccess');
      for (const host of Services.logins.getAllDisabledHosts()) if (host.includes('excluded.example')) Services.logins.setLoginSavingEnabled(host, true);
      await Services.logins.removeLoginAsync(saved).catch(() => {});
    }
  }
  if (action === 'mentions') {
    // @ attaches one exact open tab: chooser, chips across views, staleness and a single-use read.
    const { BesidePages } = ChromeUtils.importESModule('resource:///modules/BesidePages.sys.mjs');
    const attachedTab = win.gBrowser.addTrustedTab(endpoint + 'mention', { inBackground: true, skipAnimation: true });
    attachedTab.setAttribute('beside-verification-home', 'true'); // Removed by cleanup.
    const loaded = (path, title) => attachedTab.linkedBrowser.currentURI.spec === endpoint + path &&
      !attachedTab.linkedBrowser.webProgress.isLoadingDocument && attachedTab.linkedBrowser.contentTitle === title;
    phase = 'mention-load';
    await until(() => loaded('mention', 'Beside mention fixture'));
    // The parent side: listing, a conversation-owned pick, one capture, then nothing.
    phase = 'mention-parent';
    const session = Services.uuid.generateUUID().toString().replace(/[{}]/g, '');
    const context = [...BesidePages.windows].find(([, value]) => value === win)[0];
    const listed = await BesidePages.mentionRequest(win, { action: 'list' });
    const internalExcluded = listed.tabs.length > 0 && listed.tabs.every(item => /^https?:\/\//.test(item.url));
    const row = listed.tabs.find(item => item.name === 'Beside mention fixture');
    const own = (await BesidePages.mentionRequest(win, { action: 'attach', ref: row?.ref, owner: session })).tab;
    const captured = await BesidePages.handle({ op: 'attach-capture', scope: context, args: { owner: session, tabs: [own?.id] } });
    const read = await BesidePages.handle({ op: 'attach-read', scope: captured.scope, args: { page: '1' } });
    const replay = await BesidePages.handle({ op: 'attach-capture', scope: context, args: { owner: session, tabs: [own?.id] } });
    for (const scope of [captured.scope, replay.scope]) await BesidePages.handle({ op: 'attach-release', scope });
    const serialized = JSON.stringify(read);
    const parentRead = read.text.includes('MENTION_VISIBLE_MARKER') && !serialized.includes('MENTION_HIDDEN_MARKER') &&
      !serialized.includes('MENTION_PASSWORD_MARKER') && replay.pages[0].available === false;
    phase = 'mention-menu';
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    panel.command('new');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.connectionState === "ready" && !!doc.getElementById("welcome");'));
    const type = value => content(browser, `const p=doc.getElementById("prompt"); p.focus(); p.value=${JSON.stringify(value)}; p.dispatchEvent(new content.Event("input")); return true;`);
    const enter = () => content(browser, 'doc.getElementById("prompt").dispatchEvent(new content.KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true})); return true;');
    const option = name => `return !doc.getElementById("tab-menu").hidden && [...doc.querySelectorAll("#tab-menu .tab-option .tab-name")].some(node => node.textContent === ${JSON.stringify(name)});`;
    const chips = 'return [...doc.querySelectorAll("#composer-attachments .attachment-chip")].map(chip => ({name:chip.querySelector(".attachment-name").textContent, host:chip.querySelector(".attachment-host").textContent, state:chip.dataset.state}));';
    await type('비교 @mention');
    await until(async () => await content(browser, option('Beside mention fixture')));
    const hint = await content(browser, 'return doc.getElementById("prompt").placeholder.includes("@");');
    phase = 'mention-pick';
    await enter();
    await until(async () => (await content(browser, chips)).length === 1);
    const pickedChips = await content(browser, chips), pickedValue = await content(browser, 'return doc.getElementById("prompt").value;');
    const picked = pickedValue === '비교 @Beside mention fixture ' && pickedChips[0].name === 'Beside mention fixture' &&
      pickedChips[0].host === '127.0.0.1' && pickedChips[0].state === 'ready' && await content(browser, 'return doc.getElementById("tab-menu").hidden;');
    // The draft and its attachment survive side panel, collapse and the wide conversation.
    phase = 'mention-views';
    panel.setMode('side'); panel.setOpen(true, false); await pause(100);
    panel.setOpen(false, false); await pause(100);
    panel.setOpen(true, false); panel.setMode('full'); await pause(100);
    const kept = (await content(browser, 'return doc.getElementById("prompt").value;')) === pickedValue && (await content(browser, chips)).length === 1;
    // Navigation ends the reference; the chip asks for a new pick instead of following the tab.
    phase = 'mention-stale';
    attachedTab.linkedBrowser.loadURI(Services.io.newURI(endpoint + 'mention-next'), { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
    await until(async () => (await content(browser, chips))[0]?.state === 'stale');
    await until(() => loaded('mention-next', 'Beside next fixture'));
    const draftRefs = () => [...BesidePages.mentions.values()].filter(mention => mention.win === win && mention.owner === 'new');
    const stale = draftRefs().length === 1 && draftRefs()[0].stale === true;
    await content(browser, 'doc.querySelector("#composer-attachments .attachment-remove").click(); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("composer-attachments").hidden && doc.getElementById("prompt").value === "비교 ";'));
    await until(() => draftRefs().length === 0);
    // A new pick lists the tab as it is now.
    phase = 'mention-repick';
    await type('비교 @next');
    await until(async () => await content(browser, option('Beside next fixture')));
    await enter();
    await until(async () => (await content(browser, chips)).length === 1);
    const repicked = (await content(browser, chips))[0].name === 'Beside next fixture' && draftRefs().length === 1 && !draftRefs()[0].stale;
    await content(browser, 'doc.getElementById("prompt").blur(); return true;');
    return { ok: internalExcluded && parentRead && hint && picked && kept && stale && repicked && panel.mode === 'full',
      internalExcluded, parentRead, hint, picked, kept, stale, repicked };
  }
  if (action === 'files') {
    // Files dropped on the composer: real upload, byte checks, and the PDF's text
    // read by Firefox's own pdf.js in its hidden reader browser.
    const pdf = (text => {
      const stream = `BT /F1 18 Tf 24 72 Td (${text}) Tj ET`;
      const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
      let out = '%PDF-1.4\n';
      const offsets = objects.map((body, index) => { const at = out.length; out += `${index + 1} 0 obj\n${body}\nendobj\n`; return at; });
      const xref = out.length;
      out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.map(at => String(at).padStart(10, '0') + ' 00000 n \n').join('');
      return out + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    })('BESIDE PDF FIXTURE');
    const png = [...win.atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==')].map(char => char.charCodeAt(0));
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    panel.command('new');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.connectionState === "ready" && !!doc.getElementById("welcome");'));
    phase = 'files-drop';
    // Construct the event and Files in the content principal. Chrome-created
    // DataTransfers hide their payload from the actual panel drop handler.
    const dropScript = `(function() { const bytes = list => new Uint8Array(list);
      const transfer = new DataTransfer();
      for (const file of [new File([${JSON.stringify(pdf)}], 'fixture.pdf', {type:'application/pdf'}),
        new File([bytes(${JSON.stringify(png)})], 'pixel.png', {type:'image/png'}),
        new File(['FILE_TEXT_MARKER 한글 본문'], 'notes.md', {type:'text/markdown'}),
        new File([bytes([0xff, 0xfe, 0x00, 0x01])], 'binary.txt', {type:'text/plain'}),
        new File([bytes([137,80,78,71,13,10,26,10])], 'broken.png', {type:'image/png'})]) transfer.items.add(file);
      document.getElementById('composer').dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:transfer}));
      return true; })()`;
    await content(browser, 'const sandbox=Components.utils.Sandbox(content, {sandboxPrototype:content,wantXrays:false}); return Components.utils.evalInSandbox(' + JSON.stringify(dropScript) + ',sandbox);');
    const chips = 'return [...doc.querySelectorAll("#composer-attachments .file-chip")].map(chip => ({name:chip.querySelector(".attachment-name").textContent, detail:chip.querySelector(".attachment-host").textContent, state:chip.dataset.state, thumb:chip.querySelector("img.attachment-thumb")?.src.slice(0, 22) || ""}));';
    // The PDF waits for the hidden reader; allow it more than the default wait.
    const limit = Date.now() + 45000;
    let files = await content(browser, chips);
    while (files.length !== 5 || files.some(file => file.state === 'uploading')) {
      if (Date.now() > limit) throw new Error('File uploads did not settle: ' + JSON.stringify(files));
      await pause(100); files = await content(browser, chips);
    }
    const named = name => files.find(file => file.name === name) || {};
    const pdfRead = named('fixture.pdf').state === 'ready' && /^PDF · \d+자$/.test(named('fixture.pdf').detail);
    const imageReady = named('pixel.png').state === 'ready' && named('pixel.png').thumb === 'data:image/png;base64,';
    const textReady = named('notes.md').state === 'ready' && named('notes.md').detail === 'MD · 22자';
    const binaryRefused = named('binary.txt').state === 'stale' && named('binary.txt').detail.includes('UTF-8');
    const corruptImageRefused = named('broken.png').state === 'stale' && named('broken.png').detail.includes('이미지');
    const noticeShown = await content(browser, 'return /binary.txt|broken.png/.test(doc.getElementById("status").textContent);');
    phase = 'files-remove';
    await content(browser, 'for(const chip of doc.querySelectorAll("#composer-attachments .file-chip")) if (["binary.txt", "broken.png"].includes(chip.querySelector(".attachment-name").textContent)) chip.querySelector(".attachment-remove").click(); return true;');
    await until(async () => (await content(browser, chips)).length === 3);
    const noticeCleared = await content(browser, 'return doc.getElementById("status").textContent === "";');
    const sendable = await content(browser, 'return !doc.getElementById("composer-attachments").hidden;');
    return { ok: pdfRead && imageReady && textReady && binaryRefused && corruptImageRefused && noticeShown && noticeCleared && sendable,
      pdfRead, imageReady, textReady, binaryRefused, corruptImageRefused, noticeShown, noticeCleared, files };
  }
  if (action === 'edit') {
    // Edit a sent question inline on a seeded conversation. Its API model has no key
    // in this profile, so sending is refused before history changes: the editor and
    // the user's text must stay, and the original question must be untouched.
    const question = '두 연결 방식을 표로 비교하고 예시 코드를 보여줘.';
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    panel.command('history');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.view === "hub" && [...doc.querySelectorAll(".conversation-card strong")].some(node => node.textContent === "UI 검사 · 표와 코드");'));
    await content(browser, '[...doc.querySelectorAll(".conversation-card")].find(card => card.querySelector("strong").textContent === "UI 검사 · 표와 코드").click(); return true;');
    const bubble = `return [...doc.querySelectorAll(".user-turn .message.user")].some(node => node.textContent === ${JSON.stringify(question)}) && !doc.querySelector(".user-turn.editing");`;
    await until(async () => await content(browser, bubble));
    phase = 'edit-open';
    const editor = 'const input=doc.querySelector(".user-turn.editing .edit-input"); return input ? {value:input.value, visible:doc.documentElement.dataset.view === "chat" && input.getBoundingClientRect().height > 0, send:!doc.querySelector(".user-turn.editing .edit-send").disabled, sending:doc.querySelector(".user-turn.editing").dataset.state} : null;';
    const openEditor = () => content(browser, 'doc.querySelector(".user-turn .edit-action").click(); return true;');
    await openEditor();
    await until(async () => (await content(browser, editor))?.value === question);
    await content(browser, 'doc.querySelector(".user-turn.editing .edit-input").dispatchEvent(new content.KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true})); return true;');
    await until(async () => await content(browser, bubble));
    const cancelled = true;
    phase = 'edit-views';
    await openEditor();
    await until(async () => !!(await content(browser, editor)));
    await content(browser, 'const input=doc.querySelector(".user-turn.editing .edit-input"); input.value="수정 검사 질문"; input.dispatchEvent(new content.Event("input")); return true;');
    panel.setMode('side'); panel.setOpen(true, false); await pause(100);
    panel.setOpen(false, false); await pause(100); panel.setOpen(true, false); panel.setMode('full'); await pause(100);
    const kept = (await content(browser, editor))?.value === '수정 검사 질문';
    phase = 'edit-refused';
    await content(browser, 'doc.querySelector(".user-turn.editing .edit-input").dispatchEvent(new content.KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true})); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("status").textContent.includes("수정한 질문은 아직 보내지 않았어요");'));
    const after = await content(browser, editor);
    const refusedKept = after?.value === '수정 검사 질문' && after.visible && after.send && after.sending === 'editing';
    // The service left the conversation as it was; reopen the editor for the capture.
    await content(browser, 'doc.querySelector(".user-turn.editing .edit-cancel").click(); return true;');
    await until(async () => await content(browser, bubble));
    const original = await content(browser, 'return doc.querySelectorAll(".user-turn").length === 1;');
    await openEditor();
    await until(async () => (await content(browser, editor))?.value === question);
    return { ok: cancelled && kept && refusedKept && original && panel.mode === 'full', cancelled, kept, refusedKept, original, after };
  }
  if (action === 'compact') {
    // Manual compaction on a seeded long conversation. Its API model has no key in
    // this profile, so the service refuses before summarizing: the transcript, its
    // rows and a typed /compact must all stay as they were.
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    panel.command('history');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.view === "hub" && [...doc.querySelectorAll(".conversation-card strong")].some(node => node.textContent === "UI 검사 · 긴 대화");'));
    await content(browser, '[...doc.querySelectorAll(".conversation-card")].find(card => card.querySelector("strong").textContent === "UI 검사 · 긴 대화").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.view === "chat" && doc.getElementById("prompt").getBoundingClientRect().height > 0 && doc.querySelectorAll(".user-turn").length === 25 && !doc.getElementById("composer-compact").disabled;'));
    phase = 'compact-menu';
    await content(browser, 'doc.getElementById("composer-plus").click(); doc.getElementById("composer-compact").click(); return true;');
    const refused = 'return doc.getElementById("status").textContent === "모델 연결을 확인해 주세요. 대화는 그대로예요.";';
    await until(async () => await content(browser, refused));
    const unchanged = 'return doc.querySelectorAll(".user-turn").length === 25 && !doc.querySelector(".compaction-row") && !doc.querySelector("[data-context=summarized]") && !doc.querySelector(".compaction-pending");';
    const menuRefused = await content(browser, unchanged);
    phase = 'compact-slash';
    await content(browser, 'doc.getElementById("status").textContent = ""; const p=doc.getElementById("prompt"); p.value="/compact 결정만"; p.dispatchEvent(new content.Event("input")); doc.getElementById("composer").requestSubmit(); return true;');
    await until(async () => await content(browser, refused));
    const slashRefused = await content(browser, unchanged) && await content(browser, 'return doc.getElementById("prompt").value === "/compact 결정만";');
    await content(browser, 'const p=doc.getElementById("prompt"); p.value=""; p.dispatchEvent(new content.Event("input")); return true;');
    return { ok: menuRefused && slashRefused && panel.mode === 'full', menuRefused, slashRefused };
  }
  if (action === 'branch') {
    // Branch a seeded conversation at its finished answer: the new one opens with
    // a divider naming the source and no further Branch; the source is unchanged.
    const title = 'UI 검사 · 표와 코드';
    const cardsForTitle = `[...doc.querySelectorAll(".conversation-card")].filter(card => card.querySelector("strong")?.textContent === ${JSON.stringify(title)})`;
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    panel.command('history');
    await until(async () => await content(browser, `return doc.documentElement.dataset.view === "hub" && [...doc.querySelectorAll(".conversation-card strong")].filter(node => node.textContent === ${JSON.stringify(title)}).length === 1;`));
    const sourceId = await content(browser, `const card = ${cardsForTitle}[0]; if (!card.dataset.sessionId || card.querySelector(".branch-tag")) throw new Error("Branch source card differs"); card.click(); return card.dataset.sessionId;`);
    await until(async () => await content(browser, 'return doc.documentElement.dataset.view === "chat" && doc.getElementById("prompt").getBoundingClientRect().height > 0 && !!doc.querySelector(".message.assistant .branch-action") && doc.querySelectorAll(".user-turn").length === 1;'));
    phase = 'branch-create';
    await content(browser, 'doc.querySelector(".message.assistant .branch-action").click(); return true;');
    await until(async () => await content(browser, 'return !!doc.querySelector(".branch-row .branch-parent");'));
    const branchView = await content(browser, `return {parent:doc.querySelector(".branch-row .branch-parent").textContent, visible:doc.documentElement.dataset.view === "chat" && doc.querySelector(".branch-row").getBoundingClientRect().height > 0, again:!!doc.querySelector(".branch-action"), turns:doc.querySelectorAll(".user-turn").length, status:doc.getElementById("status").textContent};`);
    const opened = branchView.visible && branchView.parent === title && !branchView.again && branchView.turns === 1 && branchView.status.includes('원래 대화는 그대로');
    phase = 'branch-back';
    await content(browser, 'doc.querySelector(".branch-row .branch-parent").click(); return true;');
    await until(async () => await content(browser, 'return !doc.querySelector(".branch-row") && !!doc.querySelector(".message.assistant .branch-action");'));
    const source = await content(browser, 'return doc.querySelectorAll(".user-turn").length === 1 && doc.querySelectorAll(".message.assistant").length === 1;');
    panel.command('history');
    await until(async () => await content(browser, `return doc.documentElement.dataset.view === "hub" && [...doc.querySelectorAll(".conversation-card strong")].filter(node => node.textContent === ${JSON.stringify(title)}).length === 2;`));
    // Other fixtures also have branches. Check and reopen only this source/branch pair.
    const labeled = await content(browser, `
      const cards = ${cardsForTitle}, source = cards.find(card => card.dataset.sessionId === ${JSON.stringify(sourceId)});
      const branch = cards.find(card => card.dataset.sessionId !== ${JSON.stringify(sourceId)});
      return cards.length === 2 && !!source && !!branch?.dataset.sessionId && source.querySelectorAll(".branch-tag").length === 0 && branch.querySelectorAll(".branch-tag").length === 1;
    `);
    await content(browser, `const card = ${cardsForTitle}.find(card => card.dataset.sessionId !== ${JSON.stringify(sourceId)} && card.querySelector(".branch-tag")); card.click(); return true;`);
    await until(async () => await content(browser, `return doc.documentElement.dataset.view === "chat" && doc.getElementById("chat-title").textContent === ${JSON.stringify(title)} && doc.querySelector(".branch-row .branch-parent")?.textContent === ${JSON.stringify(title)};`));
    await until(() => [...win.document.querySelectorAll('.beside-chat-row')].some(row => row.textContent.includes('분기 · ' + title)));
    const navLabeled = true;
    const home = [...win.gBrowser.tabs].find(tab => tab.getAttribute('beside-verification-home') === 'true');
    await until(async () => await content(home.linkedBrowser, `return [...doc.querySelectorAll(".card strong")].some(node => node.textContent === ${JSON.stringify('분기 · ' + title)});`));
    const homeLabeled = true;
    return { ok: opened && source && labeled && navLabeled && homeLabeled && panel.mode === 'full', opened, source, labeled, navLabeled, homeLabeled, branchView };
  }
  if (action === 'reasoning') {
    // The seeded conversations use a model without reasoning levels: no level
    // button, and the model menu says why. A draft on a reasoning model offers
    // only its levels (no off/minimal), starts at high and takes a number key.
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    panel.command('history');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.view === "hub" && [...doc.querySelectorAll(".conversation-card strong")].some(node => node.textContent === "UI 검사 · 긴 대화");'));
    await content(browser, '[...doc.querySelectorAll(".conversation-card")].find(card => card.querySelector("strong").textContent === "UI 검사 · 긴 대화").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.view === "chat" && doc.querySelectorAll(".user-turn").length === 25 && doc.getElementById("model-label").textContent !== "모델 선택";'));
    phase = 'reasoning-none';
    await content(browser, 'doc.getElementById("model-toggle").click(); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("model-picker").open;'));
    const none = await content(browser, 'const note=doc.getElementById("reasoning-note"); return doc.getElementById("reasoning-toggle").hidden && !note.hidden && note.getBoundingClientRect().height > 0 && note.textContent === "이 모델은 추론 강도를 고를 수 없어요.";');
    await content(browser, 'doc.getElementById("model-picker").close(); doc.getElementById("new").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.connectionState === "ready" && doc.getElementById("chat-title").dataset.empty === "true";'));
    phase = 'reasoning-pick-model';
    await content(browser, 'doc.getElementById("model-toggle").click(); const search=doc.getElementById("model-search"); search.value="gpt-5.4"; search.dispatchEvent(new content.Event("input")); return true;');
    await until(async () => await content(browser, 'return !!doc.querySelector("#model-list [data-provider=openai][data-id=\'gpt-5.4\']");'));
    await content(browser, 'doc.querySelector("#model-list [data-provider=openai][data-id=\'gpt-5.4\']").click(); return true;');
    await until(async () => await content(browser, 'return !doc.getElementById("reasoning-toggle").hidden;'));
    const picked = await content(browser, 'const button=doc.getElementById("reasoning-toggle").getBoundingClientRect(); return doc.getElementById("reasoning-label").textContent === "높음" && button.height > 0 && button.right <= doc.documentElement.clientWidth;');
    phase = 'reasoning-menu';
    await content(browser, 'doc.getElementById("reasoning-toggle").click(); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("reasoning-picker").open;'));
    const menu = await content(browser, 'const rect=doc.getElementById("reasoning-picker").getBoundingClientRect(); return {items:[...doc.querySelectorAll("#reasoning-list [role=menuitemradio]")].map(node => node.textContent + (node.getAttribute("aria-checked") === "true" ? "*" : "")), inside: rect.top >= 0 && rect.left >= 0 && rect.right <= doc.documentElement.clientWidth && rect.bottom <= doc.getElementById("composer").getBoundingClientRect().top};');
    const offered = JSON.stringify(menu.items) === JSON.stringify(['낮음', '중간', '높음*', '매우 높음']) && menu.inside;
    await content(browser, 'doc.getElementById("reasoning-picker").dispatchEvent(new content.KeyboardEvent("keydown", {key:"1", bubbles:true})); return true;');
    await until(async () => await content(browser, 'return !doc.getElementById("reasoning-picker").open;'));
    const keyed = await content(browser, 'return doc.getElementById("reasoning-label").textContent === "낮음";');
    // Left open for the capture.
    await content(browser, 'doc.getElementById("reasoning-toggle").click(); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("reasoning-picker").open && doc.querySelector("#reasoning-list [aria-checked=true]").textContent === "낮음";'));
    // Keep the menu open while the same document becomes a 300px side panel,
    // then a full conversation again. A stale full-view right offset used to
    // put most of the menu outside the side panel.
    // At 300px the composer has an 8px margin while menus keep 12px; the
    // intentional 4px inset must not be mistaken for an obsolete full-view offset.
    const fits = () => content(browser, 'const rect=doc.getElementById("reasoning-picker").getBoundingClientRect(), composer=doc.getElementById("composer").getBoundingClientRect(); return doc.getElementById("reasoning-picker").open && rect.width > 0 && rect.left >= 0 && rect.top >= 0 && rect.right <= doc.documentElement.clientWidth && rect.bottom <= composer.top && Math.abs(rect.right-composer.right) <= 8;');
    phase = 'reasoning-narrow';
    panel.setMode('side'); panel.setOpen(true, false); panel.resize(300);
    await until(async () => await content(browser, 'return doc.documentElement.clientWidth <= 300;'));
    phase = 'reasoning-narrow-menu';
    await until(fits);
    const narrow = true;
    phase = 'reasoning-full-again';
    panel.resize(420); panel.setMode('full');
    await until(async () => await content(browser, 'return doc.documentElement.clientWidth > 800;'));
    await until(fits);
    const expanded = true;
    return { ok: none && picked && offered && keyed && narrow && expanded && panel.mode === 'full', none, picked, offered, keyed, narrow, expanded, menu };
  }
  if (action === 'followups') {
    // Aside's follow-ups on the packaged panel and the local fixture model: while
    // a response runs, Stop shows until there is text; the message then waits
    // above the input and goes after the response, as its own turn. A stopped
    // response pauses what is left, which stays for the capture at 300px.
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    phase = 'followups-setting';
    const setting = await content(browser, 'const select=doc.getElementById("follow-up"); return select.options.length === 2 && select.value === "queue";');
    phase = 'followups-connect';
    await content(browser, `doc.getElementById("settings-toggle").click(); doc.getElementById("local-note").textContent=""; doc.getElementById("local-url").value=${JSON.stringify(endpoint + 'v1')}; doc.getElementById("local-model").value="beside-fixture"; doc.getElementById("local-key").value=""; doc.getElementById("local-form").requestSubmit(); return true;`);
    await until(async () => await content(browser, 'return doc.getElementById("local-note").textContent.includes("모델을 추가");'));
    await content(browser, 'doc.querySelector("[data-close=settings-dialog]").click(); doc.getElementById("new").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.connectionState === "ready" && doc.getElementById("chat-title").dataset.empty === "true";'));
    // Earlier probes intentionally keep a new-chat draft with an image, PDF
    // and tab. This text-only fixture model must start with its own clean draft.
    await content(browser, 'for(const button of [...doc.querySelectorAll("#composer-attachments .attachment-remove")]) button.click(); const p=doc.getElementById("prompt"); p.value=""; p.dispatchEvent(new content.Event("input")); return true;');
    await content(browser, 'doc.getElementById("model-toggle").click(); const search=doc.getElementById("model-search"); search.value=""; search.dispatchEvent(new content.Event("input")); return true;');
    await until(async () => await content(browser, 'return !!doc.querySelector("#model-list [data-provider=beside-local]");'));
    await content(browser, 'doc.querySelector("#model-list [data-provider=beside-local]").click(); return true;');
    const type = text => content(browser, `const p=doc.getElementById("prompt"); p.value=${JSON.stringify(text)}; p.dispatchEvent(new content.Event("input")); return true;`);
    const submit = () => content(browser, 'doc.getElementById("composer").requestSubmit(); return true;');
    const runningStop = 'return doc.documentElement.dataset.run === "busy" && !doc.getElementById("stop").hidden && doc.getElementById("send").hidden;';
    phase = 'followups-running';
    await type('SLOW_PROBE 첫 질문'); await submit();
    await until(async () => await content(browser, runningStop));
    await type('대기열 검사 질문');
    const sendShown = await content(browser, 'const send=doc.getElementById("send"); return !send.hidden && !send.disabled && doc.getElementById("stop").hidden && send.title === "대기열에 추가 (↵)";');
    await submit();
    await until(async () => await content(browser, 'return !doc.getElementById("queue").hidden && doc.querySelectorAll("#queue-list .queue-row[data-state=queue]").length === 1;'));
    const queued = await content(browser, 'const card=doc.getElementById("queue").getBoundingClientRect(), composer=doc.getElementById("composer").getBoundingClientRect(); return doc.getElementById("prompt").value === "" && card.height > 0 && card.bottom <= composer.top + 1 && card.left >= composer.left - 8 && card.right <= composer.right + 8 && doc.querySelector("#queue-list .queue-text").textContent === "대기열 검사 질문" && !!doc.querySelector("#queue-list .queue-action") && !doc.getElementById("stop").hidden;');
    phase = 'followups-delivered';
    await until(async () => await content(browser, 'return doc.getElementById("queue").hidden && doc.documentElement.dataset.run === "idle" && [...doc.querySelectorAll(".user-turn")].some(turn => turn.textContent.includes("대기열 검사 질문")) && doc.querySelectorAll(".message.assistant").length === 2;'));
    const delivered = true;
    phase = 'followups-paused';
    await type('SLOW_PROBE 둘째 질문'); await submit();
    await until(async () => await content(browser, runningStop));
    await type('멈춘 뒤 남는 질문'); await submit();
    await until(async () => await content(browser, 'return doc.querySelectorAll("#queue-list .queue-row[data-state=queue]").length === 1 && !doc.getElementById("stop").hidden;'));
    await content(browser, 'doc.getElementById("stop").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.run === "idle" && !doc.getElementById("queue-held").hidden && doc.getElementById("queue-held-text").textContent === "응답을 중단해서 대기 목록을 멈췄어요." && !doc.getElementById("queue-resume").disabled;'));
    await pause(300);
    const paused = await content(browser, 'return doc.querySelectorAll("#queue-list .queue-row").length === 1 && [...doc.querySelectorAll(".user-turn")].every(turn => !turn.textContent.includes("멈춘 뒤 남는 질문"));');
    phase = 'followups-narrow';
    panel.setMode('side'); panel.setOpen(true, false); panel.resize(300);
    await until(async () => await content(browser, 'return doc.documentElement.clientWidth <= 300;'));
    await until(async () => await content(browser, 'const card=doc.getElementById("queue").getBoundingClientRect(), row=doc.querySelector("#queue-list .queue-row").getBoundingClientRect(), resume=doc.getElementById("queue-resume").getBoundingClientRect(); return card.width > 0 && card.right <= doc.documentElement.clientWidth && row.right <= card.right + 1 && resume.right <= card.right && doc.documentElement.scrollWidth <= doc.documentElement.clientWidth + 1;'));
    const narrow = true;
    // A full queue must leave the input and Resume visible. Use the actual UI
    // and service limit, then check that the last queued item remains reachable.
    phase = 'followups-full-queue';
    await content(browser, 'doc.querySelector("#queue-list .queue-remove").click(); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("queue").hidden;'));
    await type('SLOW_PROBE 긴 대기 목록'); await submit();
    await until(async () => await content(browser, runningStop));
    await content(browser, 'const p=doc.getElementById("prompt"), form=doc.getElementById("composer"); for(let i=1;i<=20;i++){p.value="대기 질문 "+i; p.dispatchEvent(new content.Event("input")); form.requestSubmit();} doc.getElementById("stop").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.run === "idle" && !doc.getElementById("queue-held").hidden && doc.querySelectorAll("#queue-list .queue-row").length === 20;'));
    const bounded = await content(browser, 'const list=doc.getElementById("queue-list"), composer=doc.getElementById("composer").getBoundingClientRect(), resume=doc.getElementById("queue-resume").getBoundingClientRect(); list.scrollTop=list.scrollHeight; const last=list.lastElementChild.getBoundingClientRect(), box=list.getBoundingClientRect(); return list.scrollHeight > list.clientHeight && composer.top >= 0 && composer.bottom <= content.innerHeight && resume.top >= 0 && last.top >= box.top && last.bottom <= box.bottom+1;');
    return { ok: setting && sendShown && queued && delivered && paused && narrow && bounded, setting, sendShown, queued, delivered, paused, narrow, bounded };
  }
  if (action === 'models') {
    // Aside's model change in a conversation, on the packaged panel and the
    // local fixture server: its menu offers every model, and a second model
    // takes the conversation over from the next question, earlier turns and all.
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    panel.resize(420); panel.setMode('full');
    await until(async () => await content(browser, 'return doc.documentElement.clientWidth > 800;'));
    phase = 'models-connect';
    await content(browser, `doc.getElementById("settings-toggle").click(); doc.getElementById("local-note").textContent=""; doc.getElementById("local-url").value=${JSON.stringify(endpoint + 'v1')}; doc.getElementById("local-model").value="beside-fixture-b"; doc.getElementById("local-key").value=""; doc.getElementById("local-form").requestSubmit(); return true;`);
    await until(async () => await content(browser, 'return doc.getElementById("local-note").textContent.includes("모델을 추가");'));
    await content(browser, 'doc.querySelector("[data-close=settings-dialog]").click(); doc.getElementById("new").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.connectionState === "ready" && doc.getElementById("chat-title").dataset.empty === "true";'));
    await content(browser, 'for(const button of [...doc.querySelectorAll("#composer-attachments .attachment-remove")]) button.click(); const p=doc.getElementById("prompt"); p.value=""; p.dispatchEvent(new content.Event("input")); return true;');
    const pick = name => content(browser, `doc.getElementById("model-toggle").click(); const search=doc.getElementById("model-search"); search.value=""; search.dispatchEvent(new content.Event("input")); const option=[...doc.querySelectorAll("#model-list [data-provider=beside-local]")].find(node => node.querySelector(".model-name").textContent === ${JSON.stringify(name)}); if (!option || option.disabled) return false; option.click(); return true;`);
    const ask = async (text, answers) => {
      await content(browser, `const p=doc.getElementById("prompt"); p.value=${JSON.stringify(text)}; p.dispatchEvent(new content.Event("input")); doc.getElementById("composer").requestSubmit(); return true;`);
      await until(async () => await content(browser, `return doc.documentElement.dataset.run === "idle" && doc.querySelectorAll(".message.assistant").length === ${answers};`));
    };
    phase = 'models-first';
    if (!await pick('beside-fixture')) throw new Error('First fixture model missing');
    await ask('모델 변경 첫 질문', 1);
    phase = 'models-menu';
    // In a conversation the menu offers the other model, enabled, and no new-chat detour.
    await content(browser, 'doc.getElementById("model-toggle").click(); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("model-picker").open;'));
    const offered = await content(browser, 'const options=[...doc.querySelectorAll("#model-list [role=menuitemradio]")], current=options.find(node => node.getAttribute("aria-checked") === "true"); return current?.querySelector(".model-name").textContent === "beside-fixture" && options.some(node => node.querySelector(".model-name").textContent === "beside-fixture-b" && !node.disabled) && !doc.getElementById("model-search").disabled && !doc.getElementById("model-new");');
    await content(browser, 'doc.getElementById("model-picker").close(); return true;');
    phase = 'models-change';
    if (!await pick('beside-fixture-b')) throw new Error('Second fixture model missing');
    await until(async () => await content(browser, 'return doc.getElementById("model-label").textContent === "beside-fixture-b" && doc.getElementById("status").textContent.includes("다음 질문부터 beside-fixture-b 모델로");'));
    const switched = true;
    phase = 'models-next';
    await ask('모델 변경 둘째 질문', 2);
    const continued = await content(browser, 'const answers=doc.querySelectorAll(".message.assistant"); return answers[0].textContent.includes("로컬 연결 확인") && answers[1].textContent.includes("다른 모델 기록 이어받음") && doc.querySelectorAll(".user-turn").length === 2;');
    // Left open for the capture, with the new model checked.
    phase = 'models-menu-after';
    await content(browser, 'doc.getElementById("model-toggle").click(); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("model-picker").open;'));
    const shown = await content(browser, 'const rect=doc.getElementById("model-picker").getBoundingClientRect(), current=doc.querySelector("#model-list [aria-checked=true] .model-name"); return current?.textContent === "beside-fixture-b" && rect.top >= 0 && rect.left >= 0 && rect.right <= doc.documentElement.clientWidth && rect.bottom <= doc.getElementById("composer").getBoundingClientRect().top;');
    return { ok: offered && switched && continued && shown, offered, switched, continued, shown };
  }
  if (action === 'autocompact') {
    // Aside's automatic compaction on the packaged panel at 300px. The seeded
    // conversations are on the verifier's API test model (a small known window
    // their next question passes); its key goes in through Settings like any
    // other. Stopping the summary keeps everything as it was; the next question
    // is summarized first, then answered from the summary; a refused summary
    // sends nothing and says so. The test server records what each request carried.
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    phase = 'autocompact-key';
    await content(browser, 'doc.getElementById("settings-toggle").click(); doc.querySelector("[data-settings-section=api-settings]").click(); doc.getElementById("key-note").textContent=""; doc.getElementById("key-provider").value="groq"; doc.getElementById("key").value="beside-verify-key"; doc.getElementById("key-form").requestSubmit(); return true;');
    await until(async () => await content(browser, 'return doc.getElementById("key-note").textContent === "테스트 모드: 키를 메모리에만 저장했어요.";'));
    await content(browser, 'doc.querySelector("[data-close=settings-dialog]").click(); return true;');
    const open = async title => {
      panel.command('history');
      await until(async () => await content(browser, `return doc.documentElement.dataset.view === "hub" && [...doc.querySelectorAll(".conversation-card strong")].some(node => node.textContent === ${JSON.stringify(title)});`));
      await content(browser, `[...doc.querySelectorAll(".conversation-card")].find(card => card.querySelector("strong").textContent === ${JSON.stringify(title)}).click(); return true;`);
      await until(async () => await content(browser, `return doc.documentElement.dataset.view === "chat" && doc.getElementById("chat-title").textContent === ${JSON.stringify(title)} && doc.querySelectorAll(".user-turn").length === 6;`));
      panel.setMode('side'); panel.setOpen(true, false); panel.resize(300);
      await until(async () => await content(browser, 'return doc.documentElement.clientWidth <= 300;'));
      await content(browser, 'for(const button of [...doc.querySelectorAll("#composer-attachments .attachment-remove")]) button.click(); const p=doc.getElementById("prompt"); p.value=""; p.dispatchEvent(new content.Event("input")); return true;');
    };
    const ask = text => content(browser, `const p=doc.getElementById("prompt"); p.value=${JSON.stringify(text)}; p.dispatchEvent(new content.Event("input")); doc.getElementById("composer").requestSubmit(); return true;`);
    // Inside the running response, the only progress row; nothing wider than the panel.
    const progress = 'const row=doc.querySelector(".compaction-pending"); return !!row && row.textContent === "대화가 길어 자동으로 요약하는 중" && doc.getElementById("status").textContent === "대화가 길어 자동으로 요약하는 중" && !doc.getElementById("stop").hidden && doc.querySelectorAll(".pending").length === 1;';
    const fits = 'const root=doc.documentElement, rows=[...doc.querySelectorAll(".compaction-row, .compaction-pending")]; return root.clientWidth <= 300 && root.scrollWidth <= root.clientWidth + 1 && rows.every(node => node.getBoundingClientRect().height > 0) && [...rows, ...doc.querySelectorAll(".message, #status")].every(node => { const rect=node.getBoundingClientRect(); return rect.left >= -1 && rect.right <= root.clientWidth + 1; });';
    phase = 'autocompact-stop';
    await open('UI 검사 · 자동 요약');
    await ask('AUTO_STOP_PROBE 질문');
    await until(async () => await content(browser, progress));
    const narrowProgress = await content(browser, fits);
    await pause(500); // The summary request has reached the test server, which holds it.
    await content(browser, 'doc.getElementById("stop").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.run === "idle" && !doc.querySelector(".compaction-pending");'));
    const stopped = await content(browser, 'const turns=[...doc.querySelectorAll(".user-turn")]; return !doc.querySelector(".compaction-row") && !doc.querySelector("[data-context=summarized]") && doc.getElementById("status").textContent === "응답을 중단했어요." && turns.length === 7 && turns.at(-1).textContent.includes("AUTO_STOP_PROBE");');
    phase = 'autocompact-run';
    await ask('AUTO_COMPACT_PROBE 질문');
    await until(async () => await content(browser, progress));
    phase = 'autocompact-answer';
    await until(async () => await content(browser, 'return doc.documentElement.dataset.run === "idle" && !!doc.querySelector(".compaction-row:not(.compaction-failed)");'));
    const compacted = await content(browser, 'const row=doc.querySelector(".compaction-row:not(.compaction-failed) summary"), answers=[...doc.querySelectorAll(".message.assistant")], turns=[...doc.querySelectorAll(".user-turn")]; return !!row && row.textContent.startsWith("대화를 자동으로 요약했어요 · 약 ") && answers.at(-1).textContent.includes("요약 이어받음") && turns.length === 8 && turns[0].textContent.includes("AUTO_FIRST_TURN") && turns.at(-1).textContent.includes("AUTO_COMPACT_PROBE") && doc.querySelectorAll("[data-context=summarized]").length > 0 && !doc.querySelector(".compaction-failed") && doc.getElementById("status").textContent === "";');
    const narrowCompacted = await content(browser, fits);
    phase = 'autocompact-fail';
    await open('UI 검사 · 자동 요약 실패');
    await ask('AUTO_FAIL_QUESTION 질문');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.run === "idle" && !!doc.querySelector(".compaction-failed");'));
    const refusal = '대화가 모델이 한 번에 받을 수 있는 길이에 가까워졌는데 자동 요약을 만들지 못해 이 질문을 모델에 보내지 않았어요. 대화와 질문은 그대로 남아 있어요. 다시 보내면 요약을 다시 시도해요.';
    const failed = await content(browser, `const answer=[...doc.querySelectorAll(".message.assistant")].at(-1), turns=[...doc.querySelectorAll(".user-turn")]; return doc.querySelector(".compaction-failed").textContent === "자동 요약에 실패했어요" && answer.textContent.includes(${JSON.stringify(refusal)}) && ![...answer.querySelectorAll("button")].some(button => button.textContent === "연결 설정") && doc.getElementById("status").textContent === ${JSON.stringify(refusal)} && turns.length === 7 && turns[0].textContent.includes("AUTO_FAIL_PROBE") && turns.at(-1).textContent.includes("AUTO_FAIL_QUESTION") && !doc.querySelector(".compaction-row:not(.compaction-failed)");`);
    // Left at 300px for the capture: the failed row and the refusal, with the question kept.
    const narrowFailed = await content(browser, fits);
    return { ok: narrowProgress && stopped && compacted && narrowCompacted && failed && narrowFailed, narrowProgress, stopped, compacted, narrowCompacted, failed, narrowFailed };
  }
  if (action === 'search') {
    // Conversation search on the packaged hub. The service matches the stored
    // text of the seeded conversation (an early answer, a late question); each
    // excerpt opens the conversation at that exact message, marked, in view and
    // with the match highlighted, at full width and in the 300px panel. The
    // verifier also checks that no query or text reached its model endpoints.
    const title = 'UI 검사 · 본문 검색';
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    const hub = async () => {
      panel.command('history');
      await until(async () => await content(browser, 'return doc.documentElement.dataset.view === "hub" && !doc.getElementById("conversation-hub").hidden;'));
    };
    const type = query => content(browser, `const input=doc.getElementById("hub-search"); input.value=${JSON.stringify(query)}; input.dispatchEvent(new content.Event("input")); return true;`);
    const results = 'return [...doc.querySelectorAll(".conversation-card.search-result")].map(card => ({title:card.querySelector(".search-title").textContent, matches:[...card.querySelectorAll(".search-match")].map(match => ({text:match.textContent, marks:[...match.querySelectorAll("mark")].map(node => node.textContent)}))}));';
    const landed = 'const row=doc.querySelector("[data-found=true]"), list=doc.getElementById("messages"); if (!row || doc.documentElement.dataset.view !== "chat") return null; const r=row.getBoundingClientRect(), l=list.getBoundingClientRect(), marks=[]; content.CSS.highlights.get("beside-search")?.forEach(range => marks.push(range.toString())); return {text:row.textContent, user:row.classList.contains("user-turn"), inside:r.top >= l.top - 1 && r.top < l.bottom - 20, latest:list.scrollTop + list.clientHeight >= list.scrollHeight - 80, title:doc.getElementById("chat-title").textContent, marks, status:doc.getElementById("status").textContent, count:doc.querySelectorAll("[data-found=true]").length};';
    const fits = 'const root=doc.documentElement; return root.clientWidth <= 300 && root.scrollWidth <= root.clientWidth + 1 && [...doc.querySelectorAll(".conversation-card, .search-match, .message, .user-turn, #status")].filter(node => node.getBoundingClientRect().height > 0).every(node => { const rect=node.getBoundingClientRect(); return rect.left >= -1 && rect.right <= root.clientWidth + 1; });';
    phase = 'search-none';
    await hub();
    await type('SEARCH_PROBE 없는 표식 §');
    await until(async () => await content(browser, 'const empty=doc.getElementById("hub-empty"); return !empty.hidden && empty.textContent === "검색 결과가 없어요." && !doc.querySelector(".conversation-card");'));
    const none = true;
    phase = 'search-results';
    // Lower case, Korean, digits and syntax characters, matched as typed.
    await type('search_probe (50%+α) [끝]');
    await until(async () => (await content(browser, results)).length > 0);
    const listed = await content(browser, results);
    const found = listed.length === 1 && listed[0].title === title && listed[0].matches.length === 1 &&
      listed[0].matches[0].text.startsWith('답변') && JSON.stringify(listed[0].matches[0].marks) === JSON.stringify(['SEARCH_PROBE (50%+α) [끝]']);
    phase = 'search-open';
    await content(browser, 'doc.querySelector(".search-result .search-match").click(); return true;');
    await until(async () => (await content(browser, landed))?.inside);
    const opened = await content(browser, landed);
    const exact = opened.count === 1 && !opened.user && opened.text.includes('찾을 문장') && !opened.latest &&
      opened.title === title && JSON.stringify(opened.marks) === JSON.stringify(['SEARCH_PROBE', ' (50%+α) [끝]']) && opened.status === '';
    phase = 'search-narrow';
    await hub();
    panel.setMode('side'); panel.setOpen(true, false); panel.resize(300);
    await until(async () => await content(browser, 'return doc.documentElement.clientWidth <= 300 && doc.documentElement.dataset.view === "hub";'));
    await type('search_ask_probe');
    await until(async () => (await content(browser, results)).some(card => card.matches.some(match => match.marks.includes('SEARCH_ASK_PROBE'))));
    const narrowListed = await content(browser, results);
    const narrowFound = narrowListed.length === 1 && narrowListed[0].matches.length === 1 && narrowListed[0].matches[0].text.startsWith('질문') && await content(browser, fits);
    await content(browser, 'doc.querySelector(".search-result .search-match").click(); return true;');
    await until(async () => (await content(browser, landed))?.inside);
    const narrowOpened = await content(browser, landed);
    const narrowExact = narrowOpened.count === 1 && narrowOpened.user && narrowOpened.text.includes('본문 검색 질문 10 · 이동 표식 SEARCH_ASK_PROBE') &&
      JSON.stringify(narrowOpened.marks) === JSON.stringify(['SEARCH_ASK_PROBE']) && narrowOpened.status === '' && await content(browser, fits);
    // Left at 300px for the capture, on the message the result opened; the hub's query is cleared.
    await content(browser, 'const input=doc.getElementById("hub-search"); input.value=""; input.dispatchEvent(new content.Event("input")); return true;');
    return { ok: none && found && exact && narrowFound && narrowExact, none, found, exact, narrowFound, narrowExact, listed, opened, narrowOpened };
  }
  if (action === 'searchtext') {
    // Search reads what the panel shows. Each phrase is typed as the seeded
    // answer reads on screen; its result opens that answer with exactly the
    // rendered text highlighted, one range per text node: literal code and
    // pipes, emphasis without its marks, image syntax as written, phrases that
    // run across a table's cells, list items and paragraphs, and text stored
    // decomposed (NFD) under a composed query. A link's hidden target is not
    // found. In an answer taller than the list, and in a code line wider than
    // it, the match itself comes into view, at full width and at 300px.
    const title = 'UI 검사 · 표시 검색';
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); return true;');
    const hub = async () => {
      panel.command('history');
      await until(async () => await content(browser, 'return doc.documentElement.dataset.view === "hub" && !doc.getElementById("conversation-hub").hidden;'));
    };
    const narrow = async () => {
      await hub(); panel.setMode('side'); panel.setOpen(true, false); panel.resize(300);
      await until(async () => await content(browser, 'return doc.documentElement.clientWidth <= 300 && doc.documentElement.dataset.view === "hub";'));
    };
    const type = query => content(browser, `const input=doc.getElementById("hub-search"); input.value=${JSON.stringify(query)}; input.dispatchEvent(new content.Event("input")); return true;`);
    const card = `[...doc.querySelectorAll(".conversation-card.search-result")].find(card => card.querySelector(".search-title").textContent === ${JSON.stringify(title)})`;
    const focused = 'const row=doc.querySelector("[data-found=true]"), list=doc.getElementById("messages"); if (!row || doc.documentElement.dataset.view !== "chat") return null; const ranges=[]; content.CSS.highlights.get("beside-search")?.forEach(range => ranges.push(range)); const l=list.getBoundingClientRect(), first=ranges[0]?.getBoundingClientRect(); return {marks:ranges.map(range => range.toString().normalize("NFC")), visible:!!first && first.height > 0 && first.top >= l.top - 1 && first.bottom <= l.bottom + 1 && first.left >= l.left - 1 && first.right <= l.right + 1, first:first?.toJSON(), list:l.toJSON(), taller:row.getBoundingClientRect().height > list.clientHeight, count:doc.querySelectorAll("[data-found=true]").length, status:doc.getElementById("status").textContent};';
    const probe = async (query, marks, taller = false) => {
      phase = 'searchtext ' + query;
      await type(query);
      await until(async () => await content(browser, `return !!${card}?.querySelector(".search-match");`));
      await content(browser, `${card}.querySelector(".search-match").click(); return true;`);
      await until(async () => !!await content(browser, focused));
      const seen = await content(browser, focused);
      return { query, ...seen, ok: JSON.stringify(seen.marks) === JSON.stringify(marks) && seen.visible && seen.taller === taller && seen.count === 1 && seen.status === '' };
    };
    const shown = [['p7|q7', ['p7|q7']], ['검사문 바로 뒤', ['검사문', ' 바로 뒤']], ['keep__shown', ['KEEP__SHOWN']], ['image_shown_probe', ['IMAGE_SHOWN_PROBE']],
      ['x9|y9', ['x9|y9']], ['안전한 링크도', ['안전한 링크', '도']], ['a|b c|d 끝셀', ['a|b', 'c|d', ' 끝셀']], ['첫째 항목 목록 둘째', ['첫째 항목', '목록 둘째']],
      ['끝말 둘째 문단', ['끝말', '둘째 문단']], ['분해된 한글', ['분해된 한글']]];
    const into = [['tall-target-probe', ['TALL-TARGET-PROBE'], true], ['wide-code-probe', ['WIDE-CODE-PROBE'], false]];
    const results = [];
    for (const [query, marks, taller] of [...shown, ...into]) { await hub(); results.push(await probe(query, marks, taller)); }
    phase = 'searchtext-hidden';
    await hub();
    await type('hidden-dest-probe');
    await until(async () => await content(browser, 'const empty=doc.getElementById("hub-empty"); return !empty.hidden && empty.textContent === "검색 결과가 없어요." && !doc.querySelector(".conversation-card");'));
    const hidden = true;
    // Left at 300px for the capture, on the long answer's highlighted match.
    const narrowResults = [];
    for (const [query, marks, taller] of [into[1], into[0]]) { await narrow(); narrowResults.push(await probe(query, marks, taller)); }
    await content(browser, 'const input=doc.getElementById("hub-search"); input.value=""; input.dispatchEvent(new content.Event("input")); return true;');
    return { ok: hidden && [...results, ...narrowResults].every(result => result.ok), hidden, results, narrowResults };
  }
  if (action === 'cleanup') {
    // An empty draft drops its @ attachments and files and releases their references.
    await content(browser, 'for(const dialog of doc.querySelectorAll("dialog[open]")) dialog.close(); doc.querySelector(".user-turn.editing .edit-cancel")?.click(); doc.getElementById("new").click(); return true;');
    await until(async () => await content(browser, 'return doc.documentElement.dataset.connectionState === "ready";'));
    await content(browser, 'for (const button of doc.querySelectorAll("#composer-attachments .file-chip .attachment-remove")) button.click(); const p=doc.getElementById("prompt"); p.value=""; p.dispatchEvent(new content.Event("input")); return true;');
    for (const tab of [...win.gBrowser.tabs]) if (tab.getAttribute('beside-verification-home') === 'true') win.gBrowser.removeTab(tab);
    panel.setMode('side'); panel.setOpen(true, false); return {ok:true};
  }
  throw new Error('Unknown action');
})().then(result => { win.setTimeout(() => done(result), 200); }).catch(async error => {
  let page = null, ownership = null, panelLayout = null;
  if (action === 'reasoning') {
    try { panelLayout = await content(browser, 'const menu=doc.getElementById("reasoning-picker"), composer=doc.getElementById("composer"); return {width:content.innerWidth,clientWidth:doc.documentElement.clientWidth,height:content.innerHeight,open:menu.open,menu:menu.getBoundingClientRect().toJSON(),composer:composer.getBoundingClientRect().toJSON(),right:menu.style.right,bottom:menu.style.getPropertyValue("--picker-bottom")};'); } catch (failure) { panelLayout = String(failure); }
  }
  try { page = await content(win.gBrowser.selectedBrowser, 'return {url:content.location.href,title:doc.title,query:!!doc.getElementById("query"),cards:doc.querySelectorAll(".card").length,text:doc.body?.textContent.slice(0,500),styles:doc.styleSheets.length,handler:typeof doc.getElementById("ask-mode")?.wrappedJSObject?.onclick,emptyHidden:doc.getElementById("empty")?.hidden};'); } catch (failure) {page=String(failure);}
  try { const actor=win.gBrowser.selectedBrowser.browsingContext.currentWindowGlobal.getActor('BesideHome'); ownership={owned:!!homeForActor(actor),uri:actor.manager.documentURI.spec,principal:actor.manager.documentPrincipal.origin,isSystem:actor.manager.documentPrincipal.isSystemPrincipal}; } catch(failure) {ownership=String(failure);}
  const consoleErrors = Services.console.getMessageArray().filter(item => item instanceof Ci.nsIScriptError && (item.sourceName.includes('BesideHome') || item.sourceName.startsWith('about:'))).map(item => ({source:item.sourceName,message:item.errorMessage})).slice(-8);
  done({consoleErrors,ok:false,action,phase,error:String(error),page,ownership,panelLayout});
});
