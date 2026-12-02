// Firefox full-page translation only. Native engine readiness is not whole-page completion.
export async function handleTranslate(control, args) {
  let sent = false;
  try {
    const action = args?.action ?? 'status';
    const tag = value => typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value);
    if (!args || Object.keys(args).some(k => !['tab','action','from','to','deadline'].includes(k)) ||
        !['status','translate','restore'].includes(action) || !Number.isSafeInteger(args.deadline) ||
        (action === 'translate' ? !tag(args.from) || !tag(args.to) || args.from === args.to : args.from !== undefined || args.to !== undefined)) return {error:'invalid_params'};
    const found = control.findTab(args.tab);
    if (!found) return {error:'tab_not_found'};
    const {win,tab} = found, browser = tab.linkedBrowser;
    if (!tab.linkedPanel || tab.hasAttribute('pending')) return {error:'page_not_loaded'};
    const global = browser.browsingContext?.currentWindowGlobal;
    const url = browser.currentURI?.spec;
    if (!global || !/^https?:\/\//.test(url ?? '') || browser.documentContentType !== 'text/html') return {error:'translate_unsupported'};
    const alive = () => !win.closed && !control.quitting && !Services.startup.shuttingDown &&
      Date.now() < args.deadline && control.findTab(args.tab)?.win === win && control.findTab(args.tab)?.tab === tab &&
      tab.linkedBrowser === browser && browser.browsingContext?.currentWindowGlobal === global && browser.currentURI?.spec === url;
    if (!alive()) return {error:'batch_refused'};
    const {TranslationsParent} = ChromeUtils.importESModule('resource://gre/actors/TranslationsParent.sys.mjs');
    if (!TranslationsParent.AIFeature.isEnabled || !TranslationsParent.getIsTranslationsEngineSupported()) return {error:'translate_unsupported'};
    const actor = TranslationsParent.getTranslationsActor(browser);
    if (!actor?.languageState) return {error:'batch_unavailable'};
    const project = delivery => {
      const state = actor.languageState, pair = state?.requestedLanguagePair;
      const safe = value => tag(value) ? value : null;
      return {tab:args.tab, delivery, state:state?.error ? 'failed' : pair ? state.isEngineReady ? 'engine-ready' : 'translating' : 'original',
        from:safe(pair?.sourceLanguage ?? state?.detectedLanguages?.docLangTag), to:safe(pair?.targetLanguage),
        engineReady:state?.isEngineReady === true, visibleChange:state?.hasVisibleChange === true, completed:false};
    };
    if (action === 'status') return project('observed');
    if (control.aiTabs().has(tab) || control.busyClosing(win,tab)) return {error:'batch_refused'};
    if (action === 'translate') {
      const catalog = await TranslationsParent.getSupportedLanguages();
      if (!alive()) return {error:'batch_refused'};
      // Native default variant only; no catalog synthesis or automatic language guessing.
      if (!catalog.sourceLanguages.some(x => x.langTagKey === args.from) || !catalog.targetLanguages.some(x => x.langTagKey === args.to)) return {error:'invalid_params'};
      // Refuse an existing requested pair; other native state can still trigger reload.
      if (!TranslationsParent.AIFeature.isEnabled || control.aiTabs().has(tab) || control.busyClosing(win,tab) || actor.languageState.requestedLanguagePair || browser.webProgress?.isLoadingDocument) return {error:'batch_refused'};
      sent = true;
      const pending = actor.translate({sourceLanguage:args.from,targetLanguage:args.to},false);
      // Same fire-and-observe boundary as the native Translate button. Never reflect raw errors.
      Promise.resolve(pending).catch(() => {});
      return project('requested');
    }
    if (!actor.languageState.requestedLanguagePair && !actor.languageState.hasVisibleChange) return {error:'batch_refused'};
    const result = project('requested');
    sent = true;
    actor.restorePage(); // Native hard reload; response describes the pre-reload document.
    return result;
  } catch { return {error:sent ? 'outcome_unknown' : 'batch_unavailable'}; }
}
