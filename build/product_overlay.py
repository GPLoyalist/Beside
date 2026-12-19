# SPDX-License-Identifier: MPL-2.0
# Firefox-derived patch contexts retain their upstream license and notices.
"""Prepare a separate Beside source tree from the verified Firefox source.

Only data is copied/edited on the host. Firefox code executes in the offline
builder. APFS clones do not hard-link writable source files to the pristine tree.
"""
import base64
import os
from pathlib import Path
import shutil
import stat
import subprocess
from uuid import uuid4

from artifacts import check_tree, preserve, sha, tree_entries, write_json


BROWSER_FILES = ('BesideHome.html', 'BesideHome.css', 'BesideHome.mjs', 'BesideHomeChild.sys.mjs', 'BesideHomeParent.sys.mjs', 'Beside.sys.mjs', 'BesideChrome.css', 'BesideControl.sys.mjs', 'BesideNavigation.sys.mjs',
                 'BesidePageChild.sys.mjs', 'BesidePages.sys.mjs', 'BesideFind.sys.mjs', 'BesideScreenshot.sys.mjs', 'BesidePDF.sys.mjs', 'BesideBookmarks.sys.mjs', 'BesideHistory.sys.mjs', 'BesidePermissions.sys.mjs', 'BesideDownloads.sys.mjs', 'BesideSettings.sys.mjs', 'BesidePanel.sys.mjs', 'BesidePasswords.sys.mjs',
                 'BesideDialog.sys.mjs', 'BesideTranslate.sys.mjs', 'BesideApp.sys.mjs', 'BesidePageFiles.sys.mjs', 'BesideExtensions.sys.mjs', 'BesideExtensionOptions.sys.mjs', 'BesideContainers.sys.mjs', 'BesideUI.sys.mjs', 'BesideReader.sys.mjs', 'BesideSiteData.sys.mjs',
                 'BesideShellChild.sys.mjs', 'BesideShellParent.sys.mjs')

HOME_FILES = ('BesideHome.css', 'BesideHome.html', 'BesideHome.mjs')

PASSWORD_MANAGER = ('toolkit/components/passwordmgr/LoginManagerParent.sys.mjs',
                    'toolkit/components/passwordmgr/LoginManagerChild.sys.mjs')
MAC_RESTART_SOURCE = 'toolkit/xre/nsCommandLineServiceMac.mm'
MAC_RESTART_SHA256 = '87c487a0e6f64eec892b981b18104862b9bc5f89d6f01b43ae35473088a9a1cf'

# Firefox stays the password store and form filler. The parent asks Beside about
# excluded sites, private windows and Touch ID before reading logins; the child
# submits after an explicit suggestion pick when Aside's auto-submit is on.
PARENT_IMPORT = '  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",\n'
PARENT_HOOK = ('        "The child process should not send an origin to the parent process. See bug 1513003"\n'
               '      );\n    }\n')
CHILD_PICK = '      this.onUsernameAutocompleted(acInputField, [login]);\n'
CHILD_END = ('      docState._stopTreatingAsGeneratedPasswordField(acInputField);\n'
             '      LoginFormState._highlightFilledField(acInputField);\n    }\n  }\n')

MODIFIED_ROOTS = ('browser/components/moz.build', 'browser/components/BrowserGlue.sys.mjs',
                  'browser/components/BrowserComponents.manifest',
                  *('browser/components/' + name for name in BROWSER_FILES),
                  'browser/components/BesideTheme.css', 'browser/components/sidebar/sidebar-main.mjs',
                  'browser/components/sidebar/sidebar-main.css', 'browser/components/newtab/AboutNewTabRedirector.sys.mjs',
                  *PASSWORD_MANAGER, MAC_RESTART_SOURCE,
                  'browser/moz.configure', 'browser/branding/beside')


def replace_once(path, old, new):
    value = path.read_text()
    if value.count(old) != 1:
        raise RuntimeError(f'Firefox patch context changed: {path.name}: {old!r}')
    path.write_text(value.replace(old, new))


def validate_links(root):
    """No packaged/source link may resolve outside its own tree or be broken."""
    root = Path(root).resolve()
    pending = [root]
    while pending:
        with os.scandir(pending.pop()) as directory:
            for entry in directory:
                path = Path(entry.path)
                if entry.is_symlink():
                    try:
                        target = path.resolve(strict=True)
                    except (OSError, RuntimeError) as error:
                        raise RuntimeError(f'Broken/cyclic artifact link: {path}') from error
                    if not target.is_relative_to(root):
                        raise RuntimeError(f'Artifact link escapes its tree: {path}')
                elif entry.is_dir(follow_symlinks=False):
                    pending.append(path)


def patch_mac_restart(source):
    """Updater-free builds use upstream NSWorkspace bundle relaunching."""
    path = source / MAC_RESTART_SOURCE
    if sha(path) != MAC_RESTART_SHA256:
        raise RuntimeError('Pinned macOS restart source changed')
    start = '  if (forRestart &&\n'
    end = '\n  // We adjust the path to point to the .app bundle, rather than the executable\n'
    value = path.read_text()
    if value.count(start) != 1 or value.count(end) != 1:
        raise RuntimeError('Pinned macOS restart context changed')
    # toolkit/xre/moz.build defines MOZ_UPDATER only when configured on.
    # Preserve the enabled branch and all bundle/argument/foreground handling.
    path.write_text(value.replace(start, '#ifdef MOZ_UPDATER\n' + start)
                    .replace(end, '#endif  // MOZ_UPDATER\n' + end))


def patch_source(source, browser, pin):
    patch_mac_restart(source)
    components = source / 'browser/components'
    for name in BROWSER_FILES:
        shutil.copy2(browser / name, components / name)
    shutil.copy2(browser.parent / 'src/panel/theme.css', components / 'BesideTheme.css')
    replace_once(components / 'moz.build', '    "BrowserContentHandler.sys.mjs",',
                 ''.join(f'    "{name}",\n' for name in sorted((*(name for name in BROWSER_FILES if name not in HOME_FILES), 'BesideTheme.css'), key=str.lower))
                 + '    "BrowserContentHandler.sys.mjs",')
    modules = components / 'moz.build'
    modules.write_text(modules.read_text() + '\nEXTRA_JS_MODULES["beside-home"] += [\n' + ''.join(f'    "{name}",\n' for name in (*HOME_FILES, 'BesideTheme.css')) + ']\n')
    manifest = components / 'BrowserComponents.manifest'
    manifest.write_text(manifest.read_text() + '\nresource beside-ui resource:///modules/beside-home/ contentaccessible=yes\n')
    replace_once(components / 'sidebar/sidebar-main.mjs', '<slot name="tabstrip"></slot>',
                 '<slot name="beside-navigation"></slot>\n        <slot name="beside-tab-heading"></slot>\n        <slot name="tabstrip"></slot>\n        <slot name="beside-footer"></slot>')
    sidebar_css = components / 'sidebar/sidebar-main.css'
    sidebar_css.write_text(sidebar_css.read_text() + '\n:host([beside-shell]) .buttons-wrapper, :host([beside-shell]) #sidebar-tools-and-extensions-splitter { display: none !important; }\n')
    passwords = source / 'toolkit/components/passwordmgr'
    replace_once(passwords / 'LoginManagerParent.sys.mjs', PARENT_IMPORT,
                 '  BesidePasswords: "resource:///modules/BesidePasswords.sys.mjs",\n' + PARENT_IMPORT)
    replace_once(passwords / 'LoginManagerParent.sys.mjs', PARENT_HOOK, PARENT_HOOK +
                 '\n    // Beside: excluded sites, private windows and Touch ID unlock.\n'
                 '    if (lazy.BesidePasswords.handles(msg.name)) {\n'
                 '      const beside = await lazy.BesidePasswords.beforeLoginRequest(\n'
                 '        this,\n        msg.name,\n        data\n      );\n'
                 '      if (beside) {\n        return beside.value;\n      }\n    }\n')
    replace_once(passwords / 'LoginManagerChild.sys.mjs', CHILD_PICK,
                 '      // Beside: submit a login the user picked from the suggestions.\n'
                 '      this.onUsernameAutocompleted(acInputField, [login]).then(() =>\n'
                 '        this.#besideSubmitAfterFill(acInputField)\n      );\n')
    replace_once(passwords / 'LoginManagerChild.sys.mjs', CHILD_END, CHILD_END +
                 '\n  // Beside: Aside\'s "Auto-submit after Autofill" for a suggestion pick that\n'
                 '  // filled the form\'s only password field.\n'
                 '  #besideSubmitAfterFill(field) {\n'
                 '    if (\n      !lazy.LoginHelper.autofillForms ||\n'
                 '      !Services.prefs.getBoolPref("beside.passwords.autoSubmit", true)\n    ) {\n      return;\n    }\n'
                 '    const form = field.form;\n'
                 '    const passwords = form\n'
                 '      ? Array.from(form.elements).filter(element => element.hasBeenTypePassword)\n'
                 '      : [];\n'
                 '    if (passwords.length != 1 || !passwords[0].value) {\n      return;\n    }\n'
                 '    form.ownerGlobal.setTimeout(() => {\n'
                 '      try {\n'
                 '        if (form.isConnected && passwords[0].value) {\n          form.requestSubmit();\n        }\n'
                 '      } catch (e) {\n'
                 '        // The page replaced its form; leave it unsubmitted.\n'
                 '      }\n    }, 0);\n  }\n')
    replace_once(components / 'newtab/AboutNewTabRedirector.sys.mjs', '  get defaultURL() {',
                 '  get defaultURL() {\n    if (AppConstants.MOZ_APP_NAME === "beside") return "resource://beside-ui/BesideHome.html";')
    hook = '  _onFirstWindowLoaded: function BG__onFirstWindowLoaded(aWindow) {\n'
    replace_once(components / 'BrowserGlue.sys.mjs', hook,
                 hook + '    ChromeUtils.importESModule("resource:///modules/Beside.sys.mjs").Beside.init();\n')
    replace_once(components / 'BrowserComponents.manifest',
                 'application={ec8030f7-c20a-464f-9b0e-13a3a9e97384}',
                 'application=' + pin['applicationId'])
    configure = source / 'browser/moz.configure'
    replace_once(configure, 'imply_option("MOZ_APP_VENDOR", "Mozilla")',
                 f'imply_option("MOZ_APP_VENDOR", "{pin["vendor"]}")')
    replace_once(configure, 'imply_option("MOZ_APP_ID", "{ec8030f7-c20a-464f-9b0e-13a3a9e97384}")',
                 f'imply_option("MOZ_APP_ID", "{pin["applicationId"]}")')
    branding = source / 'browser/branding/beside'
    shutil.copytree(source / 'browser/branding/unofficial', branding, symlinks=True)
    # Retain the upstream MPL notices on adapted files.
    replace_once(branding / 'configure.sh', 'MOZ_APP_DISPLAYNAME=Nightly', 'MOZ_APP_DISPLAYNAME=Beside')
    replace_once(branding / 'configure.sh', 'MOZ_MACBUNDLE_ID=nightlyunofficial',
                 f'MOZ_MACBUNDLE_ID={pin["bundleId"].rsplit(".", 1)[1]}')
    for relative in ('locales/en-US/brand.ftl', 'locales/en-US/brand.properties'):
        path = branding / relative
        text = path.read_text().replace('= Nightly', '= Beside').replace('=Nightly', '=Beside')
        text = text.replace('-brand-product-name = Firefox', '-brand-product-name = Beside')
        text = text.replace('-vendor-short-name = Mozilla', '-vendor-short-name = Beside')
        path.write_text(text)
    prefs = branding / 'pref/firefox-branding.js'
    prefs.write_text(prefs.read_text() + '\n// Beside defaults. Ordinary web traffic uses Firefox defaults.\n' + '\n'.join([
        'pref("browser.shell.checkDefaultBrowser", false);',
        'pref("browser.aboutwelcome.enabled", false);',
        'pref("datareporting.policy.dataSubmissionEnabled", false);',
        'pref("datareporting.healthreport.uploadEnabled", false);',
        'pref("toolkit.telemetry.enabled", false);',
        'pref("toolkit.telemetry.unified", false);',
        'pref("app.update.auto", false);',
        'pref("app.update.background.scheduling.enabled", false);',
        'pref("sidebar.verticalTabs", true);',
        'pref("browser.startup.homepage.abouthome_cache.enabled", false);',
    ]) + '\n')
    return branding


def create_icons(branding, icon, scratch):
    """Resize the approved raster; no new logo design or package installation."""
    icons = scratch / 'Beside.iconset'
    icons.mkdir()

    def resize(size, output):
        subprocess.run(['/usr/bin/sips', '-z', str(size), str(size), str(icon), '--out', str(output)],
                       check=True, stdout=subprocess.DEVNULL)

    for size in (16, 32, 128, 256, 512):
        resize(size, icons / f'icon_{size}x{size}.png')
        resize(size * 2, icons / f'icon_{size}x{size}@2x.png')
    subprocess.run(['/usr/bin/iconutil', '-c', 'icns', str(icons), '-o', str(branding / 'firefox.icns')], check=True)
    for size in (16, 22, 24, 32, 48, 64, 128, 256):
        resize(size, branding / f'default{size}.png')
    for name, size in (('about.png', 256), ('about-logo.png', 128), ('about-logo@2x.png', 256),
                       ('about-logo-private.png', 128), ('about-logo-private@2x.png', 256)):
        resize(size, branding / 'content' / name)
    # The upstream UI references SVG names as well; embed the same approved PNG.
    png = base64.b64encode((branding / 'content/about-logo@2x.png').read_bytes()).decode()
    (branding / 'content/about-logo.svg').write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">'
        f'<image width="256" height="256" href="data:image/png;base64,{png}"/></svg>\n')
    for name in ('about-wordmark.svg', 'firefox-wordmark.svg'):
        (branding / 'content' / name).write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48" viewBox="0 0 180 48">'
            '<text x="0" y="37" font-family="sans-serif" font-size="40" fill="currentColor">Beside</text></svg>\n')


def same_regular_file(source, target):
    """Ignore timestamps, but never preserve a link or a mode/content change."""
    try:
        source_info, target_info = source.lstat(), target.lstat()
    except FileNotFoundError:
        return False
    return (stat.S_ISREG(source_info.st_mode) and stat.S_ISREG(target_info.st_mode)
            and stat.S_IMODE(source_info.st_mode) == stat.S_IMODE(target_info.st_mode)
            and source_info.st_size == target_info.st_size
            and sha(source) == sha(target))


def invalidate_changed_inputs(root, previous, entries):
    # A fresh clone restores upstream mtimes. Files restored after removing a
    # patch can therefore look older than the old object files to make.
    # Walk only the new tree's regular files, never paths from an old receipt.
    for name, entry in entries.items():
        if 'sha256' in entry and name in previous and entry != previous[name]:
            os.utime(root / name, follow_symlinks=False)


def prepare(pipeline):
    b, output = pipeline.b, pipeline.source
    inputs = pipeline.overlay_inputs()
    pin = pipeline.pin
    icon = (b.ROOT / pin['icon']).resolve()
    if sha(icon) != pin['iconSha256']:
        raise RuntimeError('Approved Beside icon hash differs from product-lock.json')
    pipeline.work.mkdir(parents=True, exist_ok=True)
    staging = pipeline.work / ('.staging-overlay-' + uuid4().hex)
    staging.mkdir()
    # Render the small overlay from pristine inputs, independently of the large
    # copied tree. A patch change does not copy/hash every unchanged source file.
    patch_tree = staging / 'patches'
    for relative in ('browser/components/moz.build', 'browser/components/BrowserGlue.sys.mjs',
                     'browser/components/BrowserComponents.manifest',
                     'browser/components/sidebar/sidebar-main.mjs', 'browser/components/sidebar/sidebar-main.css',
                     'browser/components/newtab/AboutNewTabRedirector.sys.mjs', *PASSWORD_MANAGER,
                     MAC_RESTART_SOURCE, 'browser/moz.configure'):
        target = patch_tree / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(b.SOURCE / relative, target)
    shutil.copytree(b.SOURCE / 'browser/branding/unofficial', patch_tree / 'browser/branding/unofficial', symlinks=True)
    branding = patch_source(patch_tree, b.ROOT / 'browser', pin)
    create_icons(branding, icon, staging)
    validate_links(patch_tree)
    previous = b.read_json(pipeline.work / 'overlay.json')
    reuse = (previous and output.is_dir()
             and previous.get('inputs', {}).get('sourceReceipt') == inputs['sourceReceipt']
             and previous.get('inputs', {}).get('sourceRevision') == inputs['sourceRevision']
             and previous.get('modifiedRoots') and set(previous['modifiedRoots']).issubset(MODIFIED_ROOTS)
             and check_tree(output, previous.get('entries'), False))
    copied = output if reuse else staging / 'source'
    backup = pipeline.work / ('.previous-overlay-changes-' + uuid4().hex)
    if reuse:
        preserve(pipeline.work / 'overlay.json')
        backup.mkdir()
    else:
        # Fail if APFS clone is unavailable. Never fall back to source hardlinks.
        subprocess.run(['/bin/cp', '-cpR', str(b.SOURCE), str(copied)], check=True)
    for relative in MODIFIED_ROOTS:
        source, target = patch_tree / relative, copied / relative
        if reuse and same_regular_file(source, target):
            continue
        if target.exists() or (reuse and target.is_symlink()):
            saved = backup / relative if reuse else staging / 'replaced' / relative
            saved.parent.mkdir(parents=True, exist_ok=True)
            target.rename(saved)
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(source, target, symlinks=True)
        else:
            shutil.copy2(source, target)
    if reuse:
        entries = previous['entries']
        for relative in MODIFIED_ROOTS:
            for name in [key for key in entries if key == relative or key.startswith(relative + '/')]:
                del entries[name]
        patch_entries = tree_entries(patch_tree)
        entries.update({name: entry for name, entry in patch_entries.items()
                        if any(name == root or name.startswith(root + '/') for root in MODIFIED_ROOTS)})
        print('Beside overlay: reused verified copy; replaced only patched files and branding', flush=True)
    else:
        validate_links(copied)
        print('Beside overlay: recording copied source and patched-file hashes', flush=True)
        entries = tree_entries(copied)
        if previous and isinstance(previous.get('entries'), dict):
            invalidate_changed_inputs(copied, previous['entries'], entries)
    if pipeline.overlay_inputs() != inputs:
        raise RuntimeError('Beside overlay inputs changed during preparation')
    if not reuse:
        preserve(pipeline.work / 'overlay.json')
        preserve(output)
        copied.rename(output)
    write_json(pipeline.work / 'overlay.json', {'inputs': inputs, 'entries': entries, 'modifiedRoots': MODIFIED_ROOTS})
