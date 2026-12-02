"""Patch/staging contracts, not C++ compilation or native behavior results."""
import ast
import hashlib
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'build'))
import beside
import native_key_prototype as native
import product_overlay


def cpp_tokens(source):
    """Lex just enough for these block/statement contracts; not a C++ parser."""
    return [token for token in re.findall(
        r'//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"|\w+|::|->|==|!=|&&|\|\||[^\s]',
        source) if not token.startswith(('//', '/*'))]


def cpp_body(source, signature):
    tail = cpp_tokens(source[source.index(signature):])
    start = tail.index('{')
    depth = 1
    for end in range(start + 1, len(tail)):
        depth += (tail[end] == '{') - (tail[end] == '}')
        if not depth:
            return tail[start + 1:end]
    raise AssertionError('unclosed function body')


def statement_index(tokens, statement):
    expected = cpp_tokens(statement)
    positions = [i for i in range(len(tokens)) if tokens[i:i + len(expected)] == expected]
    if len(positions) != 1:
        raise AssertionError(f'expected one statement: {statement}, got {len(positions)}')
    return positions[0]


# Original ordinary assignments, in source order; sites are stable IDs, not
# current line numbers. Owned branches add two assignments, not new observers.
FOCUS_SITES = (
    ('window', 'nullptr', 'ClearFocus614'),
    ('window', 'newFocusedElement', 'ContentRemoved1075'),
    ('window', 'nullptr', 'WindowHidden1358'),
    ('parentWindow', 'nullptr', 'WindowHiddenParent1425'),
    ('newWindow', 'elementToFocus', 'SetFocusInner2075'),
    ('window', 'nullptr', 'AdjustClear2304'),
    ('window', 'frameElement', 'AdjustFrame2310'),
    ('windowToClear', 'nullptr', 'BlurClear2479'),
    ('ancestorWindowToFocus', 'nullptr', 'BlurAncestor2488'),
    ('windowToClear', 'nullptr', 'BlurImplClear2621'),
    ('ancestorWindowToFocus', 'nullptr', 'BlurImplAncestor2729'),
    ('aWindow', 'aElement', 'FocusRefocus2901'),
    ('aWindow', 'elementToFocus', 'FocusAssign3035'),
    ('window', 'nullptr', 'TraverseClear4210'),
)


def trace_off_projection(tokens):
    """Normalize only exact diagnostic statements in the checked functions.

    Never erase arbitrary trace/Beside blocks: any extra guard, assignment,
    return or dispatch in such a block remains visible to the comparison.
    CheckAfterFocus's actual delegation is checked separately before use.
    """
    replacements = [(f'TextInputProcessor::BesideFocusChange({window}, {element}, '
                     f'BesideKeyTrace::FocusSite::{site});',
                     f'TextInputProcessor::BesideFocusChange({window}, {element});')
                    for window, element, site in FOCUS_SITES]
    for window, element, conditional in (
            ('windowToClear', 'nullptr', False),
            ('windowToFocus', 'elementToFocus', False),
            ('newWindow', 'elementToFocus', True),
            ('aWindow', 'aElement', True)):
        statement = f'aBesideTab->TraceAssignment({window}, {element}, mFocusedElement);'
        replacements.append(('if (aBesideTab) { ' + statement + ' }' if conditional else statement, ''))
    for event, target, related, doc, raised, refocus, result in (
            ('eBlur', 'element', 'aElementToFocus', 'doc', 'false', 'false', 'false'),
            ('eFocus', 'elementToFocus', 'relatedTargetElement', 'composedDocument', 'aWindowRaised', 'isRefocus', '')):
        replacements.extend((
            (f'const BesideFocusTrace trace = aBesideTab ? aBesideTab->TraceFocus({event}, '
             f'{target}, {related}) : BesideFocusTrace{{}};', ''),
            (f'SendFocusOrBlurEvent({event}, presShell, {doc}, {target}, {raised}, {refocus}, '
             f'{related}, trace.state, trace.pair);',
             f'SendFocusOrBlurEvent({event}, presShell, {doc}, {target}, {raised}, {refocus}, {related});'),
            (f'if (aBesideTab && !aBesideTab->CheckAfterFocus(trace)) {{ return {result}; }}',
             f'if (aBesideTab && !aBesideTab->Check()) {{ return {result}; }}'),
        ))
    for reason, cause in (('deadline', 'CheckDeadline'), ('document_or_owner_changed', 'CheckOwner'),
                          ('url_changed', 'CheckURL'), ('focus_changed', 'CheckFocus'),
                          ('document_or_owner_changed', 'CheckSuccessorOwner')):
        replacements.append((f'Abort("{reason}", BesideKeyTrace::Cause::{cause});', f'Abort("{reason}");'))
    replacements.extend((statement, '') for statement in (
        '''if (aTrace) {
          if (aTrace->Owns(this)) { scope->mTrace = aTrace; aTrace->Attach(); }
          else { aTrace->IdentityError(); }
        }''',
        '''if (scope->mTrace) { scope->mTrace->Record(BesideKeyTrace::Site::Cleanup, 0,
          eVoidEvent, nullptr, nullptr, nullptr, nullptr, nullptr, 1); }''',
        '''if (aTrace.state) { aTrace.state->Record(BesideKeyTrace::Site::AfterSend,
          aTrace.pair, eKeyPress, mScope->mTarget, nullptr, mScope->mExpectedFocus,
          nullptr, nullptr, valid); }''',
        '''if (scope->mTrace) {
          scope->mTrace->Event(&aEvent, true);
          scope->mTrace->Record(BesideKeyTrace::Site::KeyEnter, 0, aEvent.mMessage,
            target, nullptr, scope->mExpectedFocus, nullptr, nullptr, scope->mDispatched);
        }''',
        '''if (scope->mTrace) {
          scope->mTrace->Record(BesideKeyTrace::Site::KeyReturn, 0, aEvent.mMessage,
            target, nullptr, scope->mExpectedFocus, nullptr, nullptr,
            uint32_t(rv), aStatus == nsEventStatus_eConsumeNoDefault ? 2u : 0u);
          scope->mTrace->Event(&aEvent, false);
        }''',
    ))
    tokens = list(tokens)
    for before, after in replacements:
        before, after = cpp_tokens(before), cpp_tokens(after)
        out = []
        i = 0
        while i < len(tokens):
            if tokens[i:i + len(before)] == before:
                out.extend(after)
                i += len(before)
            else:
                out.append(tokens[i])
                i += 1
        tokens = out
    return tokens


def replace_cpp_statement(tokens, before, after):
    """Replace one reviewed token sequence; never erase an arbitrary block."""
    index = statement_index(tokens, before)
    return tokens[:index] + cpp_tokens(after) + tokens[index + len(cpp_tokens(before)):]


def null_tab_projection(tokens):
    """Reduce only the explicit optional-context branches; compare native code.

    This is a token-level null-context check, not a compiler or runtime proof.
    Unknown conditions are retained verbatim, so a changed ordinary statement
    cannot disappear under an overly broad 'contains Beside' text filter.
    """
    def end_group(start, left, right):
        assert tokens[start] == left
        depth = 1
        for end in range(start + 1, len(tokens)):
            depth += (tokens[end] == left) - (tokens[end] == right)
            if not depth:
                return end
        raise AssertionError('unclosed group')

    out = []
    i = 0
    while i < len(tokens):
        if tokens[i:i + 2] == ['if', '(']:
            cp = end_group(i + 1, '(', ')')
            condition = tokens[i + 2:cp]
            if (condition in (['aBesideTab'], ['!', 'aBesideTab'],
                              ['allowFrameSwitch', '&&', '!', 'aBesideTab']) or
                    condition[:2] == ['aBesideTab', '&&']):
                assert tokens[cp + 1] == '{'
                cb = end_group(cp + 1, '{', '}')
                if condition == ['aBesideTab'] or condition[:2] == ['aBesideTab', '&&']:
                    i = cb + 1
                    if tokens[i:i + 2] == ['else', '{']:
                        eb = end_group(i + 1, '{', '}')
                        out.extend(null_tab_projection(tokens[i + 2:eb])); i = eb + 1
                    continue
                if condition == ['!', 'aBesideTab']:
                    out.extend(null_tab_projection(tokens[cp + 2:cb])); i = cb + 1
                    continue
                assert condition == ['allowFrameSwitch', '&&', '!', 'aBesideTab'], condition
                out.extend(['if', '(', 'allowFrameSwitch', ')', '{'])
                out.extend(null_tab_projection(tokens[cp + 2:cb])); out.append('}')
                i = cb + 1
                continue
        if tokens[i:i + 2] == [',', 'aBesideTab']:
            i += 2
            continue
        out.append(tokens[i]); i += 1
    return out


class NativeKeyPrototypeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not all((beside.SOURCE / name).is_file() for name in native.TARGETS):
            raise unittest.SkipTest('Verified pinned Firefox source required')
        cls.original = {name: (beside.SOURCE / name).read_bytes() for name in native.TARGETS}

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='worker-key-k9-test-', dir=ROOT / '.local'))
        for name, content in self.original.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)

    def bytes(self):
        return {name: (self.root / name).read_bytes() for name in native.TARGETS}

    def test_real_pinned_source_applies_without_modifying_original(self):
        native.apply(self.root)
        for name, original in self.original.items():
            self.assertEqual((beside.SOURCE / name).read_bytes(), original)
            self.assertNotEqual((self.root / name).read_bytes(), original, name)
        self.assertEqual(set(native.TARGETS), {
            'dom/interfaces/base/nsITextInputProcessor.idl',
            'dom/base/TextInputProcessor.h', 'dom/base/TextInputProcessor.cpp',
            'widget/TextEvents.h', 'widget/TextEventDispatcher.cpp',
            'layout/base/PresShell.cpp', 'dom/html/nsGenericHTMLElement.cpp',
            'dom/base/nsFocusManager.cpp', 'dom/base/nsFocusManager.h', 'dom/events/EventStateManager.cpp',
            'dom/html/TextControlState.cpp', 'editor/libeditor/EditorBase.cpp',
            'editor/libeditor/EditorEventListener.cpp'})

    def assert_cleanup_contract(self, source):
        self.assertEqual(cpp_body(source, 'NS_IMETHODIMP TextInputProcessor::BesideKeyPrototype('), cpp_tokens('''
          RefPtr<TextInputProcessor> self = this;
          RefPtr<dom::Element> target = aTarget;
          return self->BesideKeyPrototypeInternal(target, aKey, aShift, aTimeout, aResult, nullptr);
        '''))
        body = cpp_body(source, 'nsresult TextInputProcessor::BesideKeyPrototypeInternal(')
        acquired = statement_index(body, 'mDispatcher = dispatcher; scope->mDispatcher = dispatcher;')
        tail = body[acquired:]
        # After successful acquisition, no early exits (even inside branches or
        # lambdas). The only return follows a direct, top-level teardown call.
        self.assertEqual(tail.count('return'), 1)
        self.assertEqual(tail[-3:], cpp_tokens('return NS_OK;'))
        self.assertFalse({'goto', 'throw', 'MakeScopeExit'} & set(tail))
        self.assertEqual(tail.count('EndInputTransaction'), 1)
        finish = statement_index(body, 'dispatcher->EndInputTransaction(self);')
        self.assertEqual(body[:finish].count('{'), body[:finish].count('}'))
        for root in ('RefPtr<TextInputProcessor> self = this;',
                     'RefPtr<BesideKeyScope> scope = new BesideKeyScope(aTarget, aTimeout);',
                     'RefPtr<TextEventDispatcher> dispatcher = new TextEventDispatcher(widget);'):
            position = statement_index(body, root)
            self.assertLess(position, acquired)
            self.assertEqual(body[:position].count('{'), body[:position].count('}'))
        self.assertLess(statement_index(body, 'RefPtr<TextInputProcessor> self = this;'),
                        statement_index(body, 'doc->FlushPendingNotifications(FlushType::Layout);'))
        order = [statement_index(tail, statement) for statement in (
            'mBesideKeyInput = nullptr;', 'mBesideKeyScope = nullptr;',
            'mModifierKeyDataArray = nullptr;', 'scope->mSpaceActive = false;',
            'dispatcher->EndInputTransaction(self);',
            'if (mDispatcher == dispatcher) { UnlinkFromTextEventDispatcher(); }',
            'scope->Result(aResult);', 'return NS_OK;')]
        self.assertEqual(order, sorted(order))
        for position in order:
            self.assertEqual(tail[:position].count('{'), tail[:position].count('}'))
        self.assertEqual(tail.count('KeydownInternal'), 1)
        self.assertEqual(tail.count('KeyupInternal'), 1)
        statement_index(tail, 'if (scope->Check()) { uint32_t consumed = 0; '
                             'rv = KeydownInternal(event, flags, true, consumed);')
        statement_index(tail, 'if (scope->Check()) { bool doDefault = false; '
                             'rv = KeyupInternal(event, flags, doDefault);')
        dispatch = statement_index(tail, 'rv = KeydownInternal(event, flags, true, consumed);')
        self.assertEqual(tail[:dispatch].count('{') - tail[:dispatch].count('}'), 1)
        # The wrapper and private common method both retain script annotations;
        # this lexical assertion is not a native clang-checker result.
        idl = (self.root / 'dom/interfaces/base/nsITextInputProcessor.idl').read_text()
        statement_index(cpp_tokens(idl), '[can_run_script] ACString besideKeyPrototype')
        header = (self.root / 'dom/base/TextInputProcessor.h').read_text()
        statement_index(cpp_tokens(header), '''private:
          MOZ_CAN_RUN_SCRIPT nsresult BesideKeyPrototypeInternal(dom::Element* aTarget,
            const nsAString& aKey, bool aShift, uint32_t aTimeout, nsACString& aResult,
            BesideKeyTrace* aTrace);''')
        self.assertNotIn('MOZ_CAN_RUN_SCRIPT_BOUNDARY', body)
        self.assertNotIn('MOZ_KnownLive', body)
        self.assertNotIn('MOZ_CAN_RUN_SCRIPT_BOUNDARY', native.TIP_SCOPE)
        self.assertNotIn('MOZ_KnownLive', native.TIP_SCOPE)

    def test_transaction_cleanup_is_one_direct_annotated_tail_with_strong_roots(self):
        native.apply(self.root)
        self.assert_cleanup_contract((self.root / 'dom/base/TextInputProcessor.cpp').read_text())

    def test_cleanup_contract_rejects_early_exit_unrooted_or_deferred_cleanup(self):
        native.apply(self.root)
        source = (self.root / 'dom/base/TextInputProcessor.cpp').read_text()
        self.assert_cleanup_contract(source)
        start = source.index('nsresult TextInputProcessor::BesideKeyPrototypeInternal(')
        prefix, common = source[:start], source[start:]
        mutations = [
            ('mBesideKeyInput = &event;', 'mBesideKeyInput = &event; return NS_OK;'),
            ('RefPtr<TextInputProcessor> self = this;', 'TextInputProcessor* self = this;'),
            ('dispatcher->EndInputTransaction(self);', 'dispatcher->EndInputTransaction(this);'),
            ('dispatcher->EndInputTransaction(self);',
             'auto cleanup = MakeScopeExit([&] { dispatcher->EndInputTransaction(self); });'),
            ('mBesideKeyScope = nullptr;\n  mModifierKeyDataArray = nullptr;',
             'mModifierKeyDataArray = nullptr;'),
            ('scope->mSpaceActive = false;\n  dispatcher->EndInputTransaction(self);',
             'dispatcher->EndInputTransaction(self);\n  scope->mSpaceActive = false;'),
            ('if (scope->Check()) {\n    uint32_t consumed = 0;',
             'if (true) {\n    uint32_t consumed = 0;'),
        ]
        for before, after in mutations:
            with self.subTest(mutation=before):
                self.assertEqual(common.count(before), 1)
                with self.assertRaises(AssertionError):
                    self.assert_cleanup_contract(prefix + common.replace(before, after, 1))
        for before, after in (
                ('aResult, nullptr);', 'aResult, trace);'),
                ('RefPtr<dom::Element> target = aTarget;', 'dom::Element* target = aTarget;')):
            with self.subTest(wrapper=before), self.assertRaises(AssertionError):
                self.assert_cleanup_contract(source.replace(before, after, 1))

    def assert_boundary_contract(self, tip, listener):
        constructor = cpp_body(tip, 'TextInputProcessor::AutoBesideKeyCommandBoundary::AutoBesideKeyCommandBoundary(')
        destructor = cpp_body(tip, 'TextInputProcessor::AutoBesideKeyCommandBoundary::~AutoBesideKeyCommandBoundary(')
        statement_index(constructor, 'if (sBesideKeyScope && !IsBesideKey(aEvent)) {')
        statement_index(destructor, 'if (mScope && sBesideKeyScope == mScope) {')
        for field in ('mCommand', 'mEditAction', 'mEditor'):
            saved = statement_index(constructor, f'{field} = mScope->{field};')
            cleared = statement_index(constructor, f'mScope->{field} = nullptr;')
            self.assertLess(saved, cleared)
            statement_index(destructor, f'mScope->{field} = {field};')
        for field in ('mEvent', 'mDispatcher', 'mReason'):
            self.assertNotIn(field, constructor + destructor)
        self.assertNotIn('Abort', constructor + destructor)
        self.assertNotIn('return', constructor + destructor)
        # The only KeyPress change is a function-lifetime boundary after the
        # null check, before acceptability/layout/native editor handling. This
        # covers its many early returns without rewriting ordinary behavior.
        signature = 'nsresult EditorEventListener::KeyPress('
        body = cpp_body(listener, signature)
        boundary = cpp_tokens('TextInputProcessor::AutoBesideKeyCommandBoundary besideBoundary(aKeyboardEvent);')
        index = statement_index(body, ' '.join(boundary))
        prefix = cpp_tokens('if (NS_WARN_IF(!aKeyboardEvent)) { return NS_OK; }')
        self.assertEqual(body[:index], prefix)
        ordinary = cpp_body(self.original['editor/libeditor/EditorEventListener.cpp'].decode(), signature)
        self.assertEqual(body[:index] + body[index + len(boundary):], ordinary)
        # Text-control shortcut commands have an additional listener entry path.
        control = (self.root / 'dom/html/TextControlState.cpp').read_text()
        control_body = cpp_body(control, 'TextInputListener::HandleEvent(')
        index = statement_index(control_body,
                                'TextInputProcessor::AutoBesideKeyCommandBoundary besideBoundary(widgetKeyEvent);')
        self.assertEqual(control_body[:index].count('{'), control_body[:index].count('}'))
        self.assertLess(index, control_body.index('ExecuteOurShortcutKeys'))

    def test_ordinary_editor_boundary_masks_and_restores_exact_leases(self):
        native.apply(self.root)
        self.assert_boundary_contract(
            (self.root / 'dom/base/TextInputProcessor.cpp').read_text(),
            (self.root / 'editor/libeditor/EditorEventListener.cpp').read_text())

    def test_boundary_contract_rejects_missing_restore_and_late_editor_boundary(self):
        native.apply(self.root)
        tip = (self.root / 'dom/base/TextInputProcessor.cpp').read_text()
        listener = (self.root / 'editor/libeditor/EditorEventListener.cpp').read_text()
        self.assert_boundary_contract(tip, listener)
        for field in ('mCommand', 'mEditAction', 'mEditor'):
            with self.subTest(restore=field):
                with self.assertRaises(AssertionError):
                    self.assert_boundary_contract(tip.replace(f'mScope->{field} = {field};', ''), listener)
        boundary = 'TextInputProcessor::AutoBesideKeyCommandBoundary besideBoundary(aKeyboardEvent);'
        self.assertEqual(listener.count(boundary), 1)
        for changed in (listener.replace(boundary, ''), listener.replace(boundary, '').replace(
                'nsresult rv = editorBase->HandleKeyPressEvent(aKeyboardEvent);',
                'nsresult rv = editorBase->HandleKeyPressEvent(aKeyboardEvent);\n' + boundary)):
            with self.subTest(editor_boundary=changed == listener):
                with self.assertRaises(AssertionError):
                    self.assert_boundary_contract(tip, changed)

    def test_every_context_failure_is_fail_closed_before_any_write(self):
        before = self.bytes()
        for index, edit in enumerate(native.EDITS):
            with self.subTest(edit=index, path=edit.path):
                bad = native.Edit(edit.path, edit.before + '\nnonexistent native context\n', edit.after)
                with patch.object(native, 'EDITS', [*native.EDITS[:index], bad, *native.EDITS[index + 1:]]):
                    with self.assertRaisesRegex(RuntimeError, 'expected 1, got 0'):
                        native.apply(self.root)
                self.assertEqual(self.bytes(), before)

    def test_duplicate_context_and_second_application_are_rejected_without_partial_writes(self):
        edit = native.EDITS[0]
        path = self.root / edit.path
        original = path.read_bytes()
        changed = original.replace(b'Mozilla', b'Mozillb', 1)
        self.assertNotEqual(changed, original)
        self.assertEqual(len(changed), len(original))
        path.write_bytes(changed)
        before = self.bytes()
        with self.assertRaisesRegex(RuntimeError, 'input SHA changed'):
            native.apply(self.root)
        self.assertEqual(self.bytes(), before)
        path.write_bytes(original)
        path.write_text(path.read_text() + '\n' + edit.before)
        before = self.bytes()
        with self.assertRaisesRegex(RuntimeError, 'input SHA changed'):
            native.apply(self.root)
        self.assertEqual(self.bytes(), before)
        # Permit only this synthetic changed hash to reach the independent
        # duplicate-context preflight; the real input SHA guard stays intact.
        with patch.dict(native.PRISTINE_SHA256, {edit.path: hashlib.sha256(path.read_bytes()).hexdigest()}):
            with self.assertRaisesRegex(RuntimeError, 'expected 1, got 2'):
                native.apply(self.root)
        self.assertEqual(self.bytes(), before)
        path.write_bytes(self.original[edit.path])
        native.apply(self.root)
        applied = self.bytes()
        with self.assertRaisesRegex(RuntimeError, 'input SHA changed'):
            native.apply(self.root)
        self.assertEqual(self.bytes(), applied)

    def test_linked_or_escaped_native_targets_cannot_modify_original(self):
        relative = native.TARGETS[0]
        path = self.root / relative
        saved = path.with_suffix(path.suffix + '.saved')
        path.rename(saved)
        path.symlink_to(beside.SOURCE / relative)
        with self.assertRaisesRegex(RuntimeError, 'escapes staging'):
            native.apply(self.root)
        self.assertEqual((beside.SOURCE / relative).read_bytes(), self.original[relative])

    def test_all_modified_native_files_are_staged_and_receipted(self):
        self.assertEqual(len(native.TARGETS), len(set(native.TARGETS)))
        self.assertTrue(set(native.TARGETS).issubset(product_overlay.MODIFIED_ROOTS))
        # Evaluate the actual prepare copy list. The existing pipeline test
        # executes prepare itself with these native files and checks receipts.
        source = (ROOT / 'build/product_overlay.py').read_text()
        tree = ast.parse(source)
        prepare = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'prepare')
        loop = next(node for node in prepare.body if isinstance(node, ast.For) and isinstance(node.target, ast.Name) and node.target.id == 'relative')
        iterable = ast.Expression(loop.iter)
        copied = eval(compile(iterable, '<prepare native copy list>', 'eval'), vars(product_overlay))
        self.assertTrue(set(native.TARGETS).issubset(copied))
        # Future native additions use the same target list, not a second list.
        with patch.object(native, 'TARGETS', (*native.TARGETS, 'future/native.cpp')):
            extended = eval(compile(iterable, '<prepare native copy list>', 'eval'), vars(product_overlay))
            self.assertIn('future/native.cpp', extended)

    def test_focus_change_observer_covers_every_actual_local_assignment(self):
        native.apply(self.root)
        rendered = (self.root / 'dom/base/nsFocusManager.cpp').read_text()
        self.assert_owned_focus_pairs(rendered)
        source = rendered.splitlines()
        assignments = 0
        paired = 0
        sites = []
        for index, line in enumerate(source):
            match = re.fullmatch(r'\s*(\w+)->SetFocusedElement\((\w+)(?:, .*)?\);', line)
            if match:
                assignments += 1
                window, element = match.groups()
                if source[index - 1].strip() == f'mFocusedElement = {element};':
                    paired += 1
                    self.assertIn(window, ('windowToClear', 'windowToFocus'))
                    result = 'false' if window == 'windowToClear' else ''
                    self.assertEqual(cpp_tokens(source[index - 2]), cpp_tokens(
                        f'if (!aBesideTab->WillSetFocus({window}, {element})) {{ return {result}; }}'))
                    continue
                site_window, site_element, site = FOCUS_SITES[len(sites)]
                self.assertEqual((window, element), (site_window, site_element))
                sites.append(site)
                observer = (f'TextInputProcessor::BesideFocusChange({window}, {element}, '
                            f'BesideKeyTrace::FocusSite::{site});')
                if source[index - 1].strip() == '}':
                    # Only the four explicit native assignments may carry the
                    # lease. The ordinary else still observes every change.
                    prefix = cpp_tokens('\n'.join(source[index - 5:index]))
                    self.assertEqual(prefix, cpp_tokens(
                        f'if (aBesideTab) {{ if (!aBesideTab->WillSetFocus({window}, {element})) '
                        '{ return ' + ('Some(actionId)' if window == 'newWindow' else
                                      'false' if window == 'windowToClear' else '') + '; } } else { ' + observer + ' }'))
                else:
                    self.assertEqual(source[index - 1].strip(), observer)
        # Two dedicated owned branches duplicate the corresponding ordinary
        # assignments; all fourteen ordinary observer sites are still present.
        self.assertEqual(paired, 2)
        self.assertEqual(assignments, 16)
        self.assertEqual(sites, [site for _, _, site in FOCUS_SITES])
        self.assertEqual(rendered.count('TextInputProcessor::BesideFocusChange('), 14)
        ordinary = null_tab_projection(cpp_tokens(rendered))
        self.assertEqual(ordinary.count('SetFocusedElement'), 14)
        self.assertEqual(ordinary.count('BesideFocusChange'), 14)

    def test_only_native_original_event_address_gets_scope_and_no_test_flag_is_added(self):
        native.apply(self.root)
        tip = (self.root / 'dom/base/TextInputProcessor.cpp').read_text()
        self.assertIn('sBesideKeyScope->mEvent == aEvent', tip)
        self.assertIn('aData != sBesideKeyScope', tip)
        self.assertIn('aDispatcher != sBesideKeyScope->mDispatcher', tip)
        # Ordinary TIP remains byte-identical except explicit optional branches;
        # no hidden fallback to ForTesting or a widget's global selected input.
        additions = '\n'.join(edit.after for edit in native.EDITS)
        self.assertNotIn('mIsSynthesizedForTests = true', additions)
        self.assertNotIn('BeginTestInputTransaction', additions)
        self.assertNotIn('DispatchDOMEventViaPresShellForTesting', additions)
        self.assertNotRegex(native.TIP_SCOPE, r'\bSetFocus\(')
        self.assertNotIn('SetSelectionRange', native.TIP_SCOPE)
        self.assertIn('"beside.control.keyPrototype.enabled", false', tip)
        self.assertIn('mBesideKeyInput == &aKeyboardEvent', tip)
        self.assertIn('normal->GetPseudoIMEContext()', tip)
        # These are source/staging guard contracts, not native execution tests.
        self.assertLess(tip.index('scope->Abort("no_native_command")'), tip.index('rv = KeydownInternal(event'))
        self.assertLess(tip.index('!BesideAllowedCommand(static_cast<Command>(command))'), tip.index('rv = KeydownInternal(event'))
        editor = (self.root / 'editor/libeditor/EditorBase.cpp').read_text()
        action = editor[editor.index('nsresult EditorBase::AutoEditActionDataSetter::MaybeDispatchBeforeInputEvent('):]
        self.assertLess(action.index('AutoBesideKeyEdit besideEdit'), action.index('if (!IsBeforeInputEventEnabled())'))
        self.assertIn('GuardBesideKeyEdit(&editActionData, this)', editor)
        self.assertIn('GuardBesideKeyEdit(mEditActionData, this)', editor)
        control = (self.root / 'dom/html/TextControlState.cpp').read_text()
        self.assertIn('AutoBesideKeyCommandBoundary besideBoundary(widgetKeyEvent)', control)
        self.assertIn('DoCommandWithBesideGuard(command, &aTextControlElement, &lease)', control)

    def before_trace(self, path, *, before_tab=False):
        # Full candidate apply() is always exercised. These prior edit ranges
        # supply only the independent lexical comparison, never the test input.
        self.assertEqual(list(native.EDITS), [*native.BASE_EDITS, *native.TRACE_EDITS])
        self.assertEqual(list(native.BASE_EDITS[-len(native.TAB_EDITS):]), native.TAB_EDITS)
        edits = native.BASE_EDITS[:-len(native.TAB_EDITS)] if before_tab else native.BASE_EDITS
        base = self.original[path].decode()
        for edit in edits:
            if edit.path == path:
                self.assertEqual(base.count(edit.before), 1)
                base = base.replace(edit.before, edit.after, 1)
        return base

    def assert_trace_helper_body(self, name, body, baseline=None):
        # Complete helper bodies, not just their erased/normalized callers.
        # These lexical contracts neither execute C++ nor prove native lifetime.
        if name == 'TraceFocus':
            self.assertEqual(body, cpp_tokens('''
              if (!mScope->mTrace) { return {}; }
              if (sBesideKeyScope != mScope || mScope->mTab != this ||
                  mScope->mEvent != mEvent || !mScope->mTrace->IsEvent(mEvent)) {
                mScope->mTrace->IdentityError(); return {};
              }
              BesideFocusTrace trace{mScope->mTrace};
              trace.pair = trace.state->NewPair(aMessage, aTarget, aRelated);
              return trace;
            '''))
        elif name == 'TraceAssignment':
            self.assertEqual(body, cpp_tokens('''
              if (mScope->mTrace) {
                mScope->mTrace->Record(BesideKeyTrace::Site::OwnedAssign,
                  0, eKeyPress, aNext, nullptr, aManager,
                  aWindow ? aWindow->GetFocusedElement() : nullptr, aWindow);
              }
            '''))
        elif name == 'BesideFocusChange':
            # Require the one reused original getter, including its position
            # behind the scope/window/owner guards. Never erase a whole block
            # just because it mentions trace: changed diagnostics must fail.
            self.assertEqual(body.count('GetFocusedElement'), 1)
            guarded_getter = '''
              if (sBesideKeyScope && aWindow &&
                  aWindow == sBesideKeyScope->mTarget->OwnerDoc()->GetWindow()) {
                dom::Element* oldFocus = aWindow->GetFocusedElement();
                if (oldFocus != aElement) {
            '''
            diagnostic = '''if (sBesideKeyScope->mTrace) {
              sBesideKeyScope->mTrace->Record(BesideKeyTrace::Site::OrdinaryFocus,
                0, eVoidEvent, sBesideKeyScope->mTarget, nullptr,
                oldFocus, aElement, aWindow, uint32_t(aSite),
                !sBesideKeyScope->mReason ? 2u : 0u);
            }'''
            self.assertEqual(body[:statement_index(body, diagnostic)], cpp_tokens(guarded_getter))
            body = replace_cpp_statement(body, diagnostic, '')
            body = replace_cpp_statement(body,
                'sBesideKeyScope->Abort("focus_changed", BesideKeyTrace::Cause::FocusHook);',
                'sBesideKeyScope->Abort("focus_changed");')
            body = replace_cpp_statement(body, guarded_getter, '''
              if (sBesideKeyScope && aWindow &&
                  aWindow == sBesideKeyScope->mTarget->OwnerDoc()->GetWindow() &&
                  aWindow->GetFocusedElement() != aElement) {
            ''')
            self.assertEqual(body[-2:], ['}', '}'])
            self.assertEqual(body[:-1], baseline)  # only the extra outer brace
        elif name == 'Abort':
            diagnostic = '''if (mTrace) {
              mTrace->Record(BesideKeyTrace::Site::Abort, 0, eVoidEvent, mTarget,
                nullptr, mExpectedFocus, nullptr, nullptr, uint32_t(aSite),
                !mReason ? 2u : 0u);
            }'''
            self.assertEqual(statement_index(body, diagnostic), 0)
            body = replace_cpp_statement(body, diagnostic, '')
            # Preserve the first-reason latch and unconditional local cleanup.
            self.assertEqual(body, baseline)
        else:
            self.fail('unknown trace helper')

    def test_trace_helper_bodies_preserve_trace_off_behavior_and_reject_faults(self):
        native.apply(self.root)  # entire recipe, including every trace edit
        path = 'dom/base/TextInputProcessor.cpp'
        source = (self.root / path).read_text()
        header = (self.root / 'dom/base/TextInputProcessor.h').read_text()
        self.assertEqual(cpp_body(header, 'struct BesideFocusTrace {'), cpp_tokens('''
          MOZ_KNOWN_LIVE RefPtr<BesideKeyTrace> state;
          uint32_t pair = 0;
        '''))
        prior = self.before_trace(path)  # comparison only, never test input
        signatures = {
            'TraceFocus': 'BesideFocusTrace BesideTabTransition::TraceFocus(',
            'TraceAssignment': 'void BesideTabTransition::TraceAssignment(',
            'BesideFocusChange': 'void TextInputProcessor::BesideFocusChange(',
            'Abort': 'void Abort(const char* aReason',
        }
        for declaration in (
                'void TextInputProcessor::BesideFocusChange(nsPIDOMWindowOuter* aWindow, '
                'dom::Element* aElement, BesideKeyTrace::FocusSite aSite)',
                'void Abort(const char* aReason, BesideKeyTrace::Cause aSite = BesideKeyTrace::Cause::Other)'):
            statement_index(cpp_tokens(source), declaration)
        bodies = {name: cpp_body(source, sig) for name, sig in signatures.items()}
        baselines = {name: cpp_body(prior, signatures[name])
                     for name in ('BesideFocusChange', 'Abort')}

        def require(name, body):
            self.assert_trace_helper_body(name, body, baselines.get(name))

        for name, body in bodies.items():
            require(name, body)

        def reject(name, before, after):
            with self.subTest(helper=name, before=before, after=after):
                # A positive assertion precedes EACH independent mutation;
                # unrelated baseline failure cannot count as fault detection.
                body = bodies[name]
                require(name, body)
                faulty = replace_cpp_statement(body, before, after)
                self.assertNotEqual(faulty, body, 'mutation did not change tokens')
                with self.assertRaises(AssertionError):
                    require(name, faulty)

        # Reproduce T18's actual rejected body without a scratch-path/runtime
        # dependency: empty local first, empty returns, then member assignment.
        # T22's strong-state construction must precede exactly one NewPair.
        body = bodies['TraceFocus']
        require('TraceFocus', body)
        t18 = replace_cpp_statement(body, 'if (!mScope->mTrace) { return {}; }',
            'BesideFocusTrace trace; if (!mScope->mTrace) { return trace; }')
        t18 = replace_cpp_statement(t18, 'mScope->mTrace->IdentityError(); return {};',
                                    'mScope->mTrace->IdentityError(); return trace;')
        t18 = replace_cpp_statement(t18, 'BesideFocusTrace trace{mScope->mTrace};',
                                    'trace.state = mScope->mTrace;')
        self.assertNotEqual(t18, body)
        with self.assertRaises(AssertionError):
            require('TraceFocus', t18)
        for before, after in (
                ('if (!mScope->mTrace) { return {}; }', ''),
                ('if (!mScope->mTrace) { return {}; }', 'if (mScope->mTrace) { return {}; }'),
                ('if (!mScope->mTrace)', 'Check(); if (!mScope->mTrace)'),
                *((predicate, 'false') for predicate in (
                    'sBesideKeyScope != mScope', 'mScope->mTab != this',
                    'mScope->mEvent != mEvent', '!mScope->mTrace->IsEvent(mEvent)')),
                ('mScope->mTrace->IdentityError(); return {};', 'return {};'),
                ('BesideFocusTrace trace{mScope->mTrace};',
                 'BesideFocusTrace trace; trace.state = mScope->mTrace;'),
                ('trace.pair = trace.state->NewPair(aMessage, aTarget, aRelated);', 'trace.pair = 1;'),
                ('trace.pair = trace.state->NewPair(aMessage, aTarget, aRelated);',
                 'trace.pair = trace.state->NewPair(aMessage, aTarget, aRelated); '
                 'trace.state->NewPair(aMessage, aTarget, aRelated);'),
                ('BesideFocusTrace trace{mScope->mTrace}; '
                 'trace.pair = trace.state->NewPair(aMessage, aTarget, aRelated);',
                 'trace.pair = trace.state->NewPair(aMessage, aTarget, aRelated); '
                 'BesideFocusTrace trace{mScope->mTrace};')):
            reject('TraceFocus', before, after)
        for effect in ('Check();', 'mScope->mTarget->OwnerDoc()->FlushPendingNotifications(FlushType::Layout);',
                       'TimeStamp::Now();', 'TextInputProcessor::HandleBesideTab(nullptr);',
                       'aTarget->Focus();', 'mScope->Abort("focus_changed");',
                       'trace.state = nullptr;'):
            reject('TraceFocus', 'return trace;', effect + ' return trace;')

        # Added effects before, after, or inside diagnostics must all survive
        # projection and fail, even when the insertion itself is trace-guarded.
        for name, guard, record in (
                ('TraceAssignment', 'if (mScope->mTrace)', 'mScope->mTrace->Record'),
                ('BesideFocusChange', 'if (sBesideKeyScope->mTrace)', 'sBesideKeyScope->mTrace->Record'),
                ('Abort', 'if (mTrace)', 'mTrace->Record')):
            reject(name, guard, 'Check(); ' + guard)
            reject(name, record, 'Check(); ' + record)
            reject(name, guard, 'if (true)')
            require(name, bodies[name])
            faulty = bodies[name] + cpp_tokens('Check();')
            self.assertNotEqual(faulty, bodies[name])
            with self.subTest(helper=name, fault='effect-after-body'), self.assertRaises(AssertionError):
                require(name, faulty)
        # Exact diagnostic tokens moved outside their owning guard, or after
        # the first-reason latch, must not disappear during normalization.
        for name, guard in (('BesideFocusChange', 'if (sBesideKeyScope->mTrace) {'),
                            ('Abort', 'if (mTrace) {')):
            body = bodies[name]
            require(name, body)
            start = statement_index(body, guard)
            end = body.index('}', start) + 1  # reviewed Record block has no nested braces
            diagnostic = body[start:end]
            rest = body[:start] + body[end:]
            faulty = diagnostic + rest if name == 'BesideFocusChange' else rest + diagnostic
            self.assertNotEqual(faulty, body)
            with self.subTest(helper=name, fault='moved-diagnostic'), self.assertRaises(AssertionError):
                require(name, faulty)
        for name, before, after in (
                ('TraceAssignment', 'BesideKeyTrace::Site::OwnedAssign', 'BesideKeyTrace::Site::OrdinaryFocus'),
                ('TraceAssignment', 'aWindow->GetFocusedElement()', 'aManager'),
                ('BesideFocusChange', 'sBesideKeyScope && aWindow', 'sBesideKeyScope'),
                ('BesideFocusChange', 'aWindow == sBesideKeyScope->mTarget->OwnerDoc()->GetWindow()', 'true'),
                ('BesideFocusChange', 'oldFocus != aElement', 'oldFocus == aElement'),
                ('BesideFocusChange', 'dom::Element* oldFocus = aWindow->GetFocusedElement();',
                 'dom::Element* oldFocus = aWindow->GetFocusedElement(); aWindow->GetFocusedElement();'),
                ('BesideFocusChange', 'aWindow->GetFocusedElement()', 'sBesideKeyScope->mExpectedFocus'),
                ('BesideFocusChange', '"focus_changed"', '"deadline"'),
                ('BesideFocusChange', 'BesideKeyTrace::Cause::FocusHook', 'BesideKeyTrace::Cause::Other'),
                ('BesideFocusChange', 'oldFocus, aElement, aWindow', 'aElement, oldFocus, aWindow'),
                ('Abort', 'if (!mReason) { mReason = aReason; }', 'mReason = aReason;'),
                ('Abort', 'if (!mReason)', 'if (mReason)'),
                ('Abort', 'mReason = aReason;', 'mReason = "focus_changed";'),
                ('Abort', 'mSpaceActive = false;', ''),
                ('Abort', '!mReason ? 2u : 0u', '2u')):
            reject(name, before, after)

    def test_null_tab_context_preserves_existing_native_focus_and_traversal(self):
        native.apply(self.root)
        path = 'dom/base/nsFocusManager.cpp'
        base = self.before_trace(path, before_tab=True)
        current = (self.root / path).read_text()
        for name in ('SetFocusInner', 'Blur', 'BlurImpl', 'Focus',
                     'DetermineElementToMoveFocus', 'GetNextTabbableContent',
                     'GetNextTabbableContentInScope', 'GetNextTabbableContentInAncestorScopes',
                     'TryToMoveFocusToSubDocument', 'MaybeDelegateToRemoteFrame'):
            with self.subTest(function=name):
                signature = ('static Maybe<nsresult> ' if name == 'MaybeDelegateToRemoteFrame'
                             else 'nsFocusManager::') + name + '('
                self.assertEqual(null_tab_projection(trace_off_projection(cpp_body(current, signature))),
                                 cpp_body(base, signature))
        # A native ordinary behavior change must remain visible to the check.
        altered = current.replace('bool doNavigation = true;', 'bool doNavigation = false;')
        self.assertNotEqual(null_tab_projection(trace_off_projection(cpp_body(altered, 'nsFocusManager::DetermineElementToMoveFocus('))),
                            cpp_body(base, 'nsFocusManager::DetermineElementToMoveFocus('))
        # The only new ESM branch is gated by exact original-event ownership.
        # Removing that branch leaves the full existing GUI Tab/F6 body intact.
        path = 'dom/events/EventStateManager.cpp'
        base = self.before_trace(path, before_tab=True)
        current = (self.root / path).read_text()
        body = cpp_body(current, 'void EventStateManager::PostHandleKeyboardEvent(')
        added = cpp_tokens('if (TextInputProcessor::IsBesideKey(aKeyboardEvent)) '
                           '{ TextInputProcessor::HandleBesideTab(aKeyboardEvent); '
                           'aStatus = nsEventStatus_eConsumeNoDefault; return; } [[fallthrough]];')
        index = statement_index(body, ' '.join(added))
        self.assertEqual(body[:index] + body[index + len(added):],
                         cpp_body(base, 'void EventStateManager::PostHandleKeyboardEvent('))

    def test_trace_off_projection_preserves_native_guards_and_rejects_faults(self):
        native.apply(self.root)
        sources = {name: data.decode() for name, data in self.bytes().items()}
        tip_path, focus_path = 'dom/base/TextInputProcessor.cpp', 'dom/base/nsFocusManager.cpp'
        common = 'nsresult TextInputProcessor::BesideKeyPrototypeInternal('
        cases = [
            (tip_path, common, 'NS_IMETHODIMP TextInputProcessor::BesideKeyPrototype('),
            (tip_path, 'bool Check(bool aCheckLayout', 'bool Check(bool aCheckLayout'),
            (tip_path, 'bool TextInputProcessor::DispatchBesideKey(', 'bool TextInputProcessor::DispatchBesideKey('),
            *((focus_path, 'nsFocusManager::' + name + '(', 'nsFocusManager::' + name + '(')
              for name in ('SetFocusInner', 'BlurImpl', 'Focus')),
        ]
        for path, signature, old_signature in cases:
            with self.subTest(function=signature):
                self.assertEqual(trace_off_projection(cpp_body(sources[path], signature)),
                                 cpp_body(self.before_trace(path), old_signature))
        # Unlike null-tab projection, trace-off projection must retain native
        # capability guards. Each fault changes actual generated function tokens.
        for path, signature, before, after in (
                (focus_path, 'nsFocusManager::BlurImpl(',
                 'if (aBesideTab && !aBesideTab->Check()) { return false; }', ''),
                (focus_path, 'nsFocusManager::BlurImpl(',
                 'if (aBesideTab && !aBesideTab->Check()) { return false; }',
                 'if (aBesideTab && false) { return false; }'),
                (focus_path, 'nsFocusManager::BlurImpl(',
                 'windowToClear->SetFocusedElement(nullptr);', 'windowToClear->SetFocusedElement(element);'),
                (tip_path, common, 'if (scope->Check()) {', 'if (true) {'),
                (tip_path, common, 'rv = KeyupInternal(event, flags, doDefault);', 'rv = NS_OK;'),
                (tip_path, 'bool Check(bool aCheckLayout',
                 'TimeStamp::Now() >= mDeadline', 'false'),
                (tip_path, 'bool TextInputProcessor::DispatchBesideKey(',
                 'shell->HandleEventWithTarget(&aEvent, nullptr, target, &aStatus)', 'NS_OK'),
                # An added effect inside a known diagnostic block cannot be
                # hidden merely because the condition mentions mTrace.
                (tip_path, common, 'if (scope->mTrace) {',
                 'if (scope->mTrace) { scope->Check();'),
                (tip_path, common, 'if (scope->mTrace) {',
                 'if (scope->mTrace) { mDispatcher = nullptr;'),
                (tip_path, common, 'if (scope->mTrace) {',
                 'if (scope->mTrace) { rv = KeyupInternal(event, flags, doDefault);'),
        ):
            with self.subTest(fault=before, replacement=after):
                body = cpp_body(sources[path], signature)
                old, new = cpp_tokens(before), cpp_tokens(after)
                # Some guards/assignments have multiple native sites: mutate
                # the first matching site, and prove the actual tokens changed.
                index = next(i for i in range(len(body)) if body[i:i + len(old)] == old)
                faulty = body[:index] + new + body[index + len(old):]
                self.assertNotEqual(faulty, body)
                self.assertNotEqual(trace_off_projection(faulty), trace_off_projection(body))
        tip, focus, esm = (sources[path] for path in
                           (tip_path, focus_path, 'dom/events/EventStateManager.cpp'))
        self.assert_tab_guard_contract(tip, focus, esm)
        for before, after in (('const bool valid = Check();', 'const bool valid = true;'),
                              ('return valid;', 'return true;')):
            self.assertEqual(tip.count(before), 1)
            with self.subTest(check_after=before), self.assertRaises(AssertionError):
                self.assert_tab_guard_contract(tip.replace(before, after, 1), focus, esm)

    def assert_tab_guard_contract(self, tip, focus, esm):
        # A renamed Check call is not enough: the new diagnostic wrapper must
        # execute the original check once and return its result unchanged.
        self.assertEqual(trace_off_projection(cpp_body(tip, 'bool BesideTabTransition::CheckAfterFocus(')),
                         cpp_tokens('const bool valid = Check(); return valid;'))
        handle = cpp_body(tip, 'void TextInputProcessor::HandleBesideTab(')
        self.assertLess(statement_index(handle, 'BesideTabTransition transition(aEvent);'),
                        statement_index(handle, 'fm->MoveFocusForBesideTab(transition, !aEvent->IsShift());'))
        self.assertIn('mEvent == aEvent', tip)
        self.assertIn('mScope->mEvent == mEvent && mScope->Check()', tip)
        bind = cpp_body(tip, 'bool BesideTabTransition::Bind(')
        self.assertLess(statement_index(bind, 'mScope->mTabNext = aNext;'),
                        statement_index(bind, 'mScope->AddMutationObserverToNode(node);'))
        statement_index(bind, 'return mScope->Check();')
        assignment = cpp_body(tip, 'bool BesideTabTransition::WillSetFocus(')
        statement_index(assignment, 'if (!Check()) { return false; }')
        self.assertIn('mStep == Step::Focused', tip)
        self.assertIn('mStep != Step::Origin', tip)
        self.assertIn('GetFocusedElement() != mExpectedFocus', tip)
        self.assertIn('return CheckElement(mTarget, aCheckLayout) &&', tip)
        self.assertIn('(!mTabNext || CheckElement(mTabNext, aCheckLayout))', tip)
        dispatch = cpp_body(tip, 'bool TextInputProcessor::DispatchBesideKey(')
        statement_index(dispatch, 'RefPtr<dom::Element> target = aEvent.mMessage == eKeyUp && '
                                  'scope->mTabCommitted ? scope->mTabNext : scope->mTarget;')
        statement_index(cpp_body(tip, 'void BesideTabTransition::Complete('),
                        'if (mStep != Step::Focused || mScope->mExpectedFocus != mScope->mTabNext) '
                        '{ Abort("tab_transition_failed"); return; }')
        entry = cpp_body(focus, 'void nsFocusManager::MoveFocusForBesideTab(')
        statement_index(entry, 'SetFocusInner(target, FLAG_BYKEY, true, false, &aTransition);')
        self.assertLess(statement_index(entry, 'if (!aTransition.Bind(target)) { return; }'),
                        statement_index(entry, 'SetFocusInner(target, FLAG_BYKEY, true, false, &aTransition);'))
        # Script-capable boundaries must return on a latched abort before the
        # outer native focus code can assign a new receiver or update its caret.
        for signature, statements, result in (
            ('nsFocusManager::BlurImpl(', ('IMEStateManager::OnChangeFocus(focusedPresContext, nullptr, GetFocusMoveActionCause(0));',
                                         'SendFocusOrBlurEvent(eBlur, presShell, doc, element, false, false, aElementToFocus, trace.state, trace.pair);'), 'false'),
            ('nsFocusManager::Focus(', ('aWindow->UpdateCommands(u"focus"_ns);',
                                       'ScrollIntoView(presShell, elementToFocus, aFlags);'), ''),
        ):
            body = cpp_body(focus, signature)
            for statement in statements:
                expected = cpp_tokens(statement)
                positions = [i for i in range(len(body)) if body[i:i + len(expected)] == expected]
                self.assertTrue(positions, statement)
                check = 'CheckAfterFocus(trace)' if statement.startswith('SendFocusOrBlurEvent(') else 'Check()'
                guard = cpp_tokens('if (aBesideTab && !aBesideTab->' + check + ') { return ' + result + '; }')
                for i in positions:
                    self.assertEqual(body[i + len(expected):i + len(expected) + len(guard)], guard)
        esm_body = cpp_body(esm, 'void EventStateManager::PostHandleKeyboardEvent(')
        statement_index(esm_body, 'case NS_VK_TAB: if (TextInputProcessor::IsBesideKey(aKeyboardEvent)) '
                        '{ TextInputProcessor::HandleBesideTab(aKeyboardEvent); '
                        'aStatus = nsEventStatus_eConsumeNoDefault; return; } [[fallthrough]]; case NS_VK_F6:')
        self.assertEqual(esm.count('TextInputProcessor::HandleBesideTab(aKeyboardEvent);'), 1)

    def test_tab_authority_receiver_and_script_return_guards(self):
        native.apply(self.root)
        self.assert_tab_guard_contract(
            (self.root / 'dom/base/TextInputProcessor.cpp').read_text(),
            (self.root / 'dom/base/nsFocusManager.cpp').read_text(),
            (self.root / 'dom/events/EventStateManager.cpp').read_text())

    def assert_tab_shadow_contract(self, tip):
        # Evaluate the boolean expression from the actual generated C++ helper.
        # This is deliberately a bounded expression reader, not C++ execution.
        signature = 'static bool BesideIsAuthorClosedShadow('
        self.assertTrue(signature in tip, 'missing native author/UA shadow classifier')
        predicate = cpp_body(tip, signature)
        self.assertEqual(predicate[0], 'return')
        self.assertEqual(predicate[-1], ';')
        expression = ' '.join(predicate[1:-1])
        for old, new in (('aShadow -> IsClosed ( )', 'closed'),
                         ('aShadow -> IsUAWidget ( )', 'ua'),
                         ('aShadow', 'present'), ('&&', 'and'),
                         ('||', 'or'), ('!', 'not')):
            expression = expression.replace(old, new)
        tree = ast.parse(expression, mode='eval')
        self.assertTrue(all(isinstance(node, (ast.Expression, ast.BoolOp, ast.And,
                            ast.Or, ast.UnaryOp, ast.Not, ast.Name, ast.Load))
                            for node in ast.walk(tree)))
        self.assertLessEqual({node.id for node in ast.walk(tree) if isinstance(node, ast.Name)},
                             {'present', 'closed', 'ua'})
        def evaluate(node, values):
            if isinstance(node, ast.Expression):
                return evaluate(node.body, values)
            if isinstance(node, ast.Name):
                return values[node.id]
            if isinstance(node, ast.UnaryOp):
                return not evaluate(node.operand, values)
            items = [evaluate(value, values) for value in node.values]
            return all(items) if isinstance(node.op, ast.And) else any(items)
        for present in (False, True):
            for closed in (False, True):
                for ua in (False, True):
                    self.assertEqual(evaluate(tree, dict(present=present, closed=closed, ua=ua)),
                                     present and closed and not ua, (present, closed, ua))

        # Traversal admission is distinct from receiver approval. Both the
        # owned root and every containing root (including nested open/UA roots
        # under an author closed root) must pass the internal classification.
        self.assertEqual(cpp_body(tip, 'bool BesideTabTransition::CheckContent('), cpp_tokens('''
          if (!Check()) { return false; }
          if (!aContent || aContent->OwnerDoc() != mScope->mTarget->OwnerDoc()) {
            Abort("tab_boundary"); return false;
          }
          if (aContent->IsElement() &&
              BesideIsAuthorClosedShadow(aContent->AsElement()->GetShadowRoot())) {
            Abort("closed_shadow"); return false;
          }
          for (auto* shadow = aContent->GetContainingShadow(); shadow;
               shadow = shadow->Host()->GetContainingShadow()) {
            if (BesideIsAuthorClosedShadow(shadow)) {
              Abort("closed_shadow"); return false;
            }
          }
          return true;
        '''))
        receiver = cpp_body(tip, 'bool CheckElement(')
        reject = 'if (aTarget->IsInNativeAnonymousSubtree()) { Abort("target_kind"); return false; }'
        pos = statement_index(receiver, reject)
        self.assertLess(pos, statement_index(receiver,
            'if (aTarget->IsDisabled() || aTarget->HasAttr(nsGkAtoms::readonly)) '
            '{ Abort("disabled_or_readonly"); return false; }'))
        # The rest of the exact receiver policy, including containing closed
        # roots, stays strict: no traversal-only UA exception in this function.
        self.assertNotIn('IsUAWidget', receiver)
        statement_index(receiver, 'if (auto* shadow = node->GetContainingShadow(); '
                        'shadow && shadow->IsClosed()) { Abort("closed_shadow"); }')
        for policy in ('HasBeenTypePassword', 'HTMLButtonElement', 'HTMLTextAreaElement',
                       'GetContainingShadow', 'IsClosed', 'IsInComposedDoc', 'IsVisibleConsideringAncestors'):
            self.assertIn(policy, receiver)
        bind = cpp_body(tip, 'bool BesideTabTransition::Bind(')
        statement_index(bind, 'if (!CheckContent(aNext)) { return false; }')
        statement_index(bind, 'return mScope->Check();')
        statement_index(cpp_body(tip, 'bool Check(bool aCheckLayout'),
                        'return CheckElement(mTarget, aCheckLayout) && '
                        '(!mTabNext || CheckElement(mTabNext, aCheckLayout));')

    def test_tab_ua_shadow_traversal_and_exact_receiver_are_separate(self):
        native.apply(self.root)
        tip = (self.root / 'dom/base/TextInputProcessor.cpp').read_text()
        self.assert_tab_shadow_contract(tip)

    def test_tab_shadow_contract_rejects_closed_and_receiver_faults(self):
        native.apply(self.root)
        tip = (self.root / 'dom/base/TextInputProcessor.cpp').read_text()
        self.assert_tab_shadow_contract(tip)
        faults = (
            (' && !aShadow->IsUAWidget()', ''),  # K8 policy: rejects native closed too
            ('aShadow->IsClosed() && ', ''),     # rejects open author roots
            ('!aShadow->IsUAWidget()', 'aShadow->IsUAWidget()'),  # author bypass
            ('BesideIsAuthorClosedShadow(aContent->AsElement()->GetShadowRoot())', 'false'),
            ('BesideIsAuthorClosedShadow(shadow)', 'false'),
            ('shadow = shadow->Host()->GetContainingShadow()', 'shadow = nullptr'),
            ('if (aTarget->IsInNativeAnonymousSubtree()) {\n      Abort("target_kind");\n      return false;\n    }', ''),
            ('(!mTabNext || CheckElement(mTabNext, aCheckLayout))', 'true'),
            ('if (!CheckContent(aNext))', 'if (false)'),
        )
        for old, new in faults:
            self.assertIn(old, tip)
            with self.subTest(fault=old), self.assertRaises(AssertionError):
                self.assert_tab_shadow_contract(tip.replace(old, new, 1))

    def test_pinned_native_ua_shadow_creation_and_tab_scope_path(self):
        native.apply(self.root)
        def original(name):
            return (beside.SOURCE / name).read_text()
        attach = cpp_body(original('dom/base/Element.cpp'), 'void Element::AttachAndSetUAShadowRoot(')
        self.assertLess(statement_index(attach, 'init.mMode = ShadowRootMode::Closed;'),
                        statement_index(attach, 'shadowRoot->SetIsUAWidget();'))
        root = original('dom/base/ShadowRoot.h')
        self.assertEqual(cpp_body(root, 'bool IsUAWidget()'), cpp_tokens('return HasBeenInUAWidget();'))
        statement_index(cpp_body(root, 'void SetIsUAWidget()'), 'SetIsNativeAnonymousRoot();')
        self.assertIn('[ChromeOnly]\n  undefined setIsUAWidget();', original('dom/webidl/ShadowRoot.webidl'))
        input_cpp = original('dom/html/HTMLInputElement.cpp')
        statement_index(cpp_body(input_cpp, 'void HTMLInputElement::SetupShadowTree('),
            'AttachAndSetUAShadowRoot(uaWidget, uaWidget == NotifyUAWidget::Yes ? '
            'DelegatesFocus::Yes : DelegatesFocus::No, CustomSlotDispatch::No, aNotify);')
        self.assertIn('IsSingleLineTextControl', cpp_body(original('dom/html/HTMLInputElement.h'),
                                                        'static bool CreatesUAShadowTree('))
        statement_index(cpp_body(original('dom/html/HTMLTextAreaElement.cpp'),
                                 'nsresult HTMLTextAreaElement::BindToTree('),
                        'AttachAndSetUAShadowRoot(NotifyUAWidget::No, DelegatesFocus::No);')
        focus = (self.root / 'dom/base/nsFocusManager.cpp').read_text()
        self.assertIn('GetShadowRoot', cpp_body(focus, 'static bool IsHostOrSlot('))
        for function, content, result in (
            ('GetNextTabbableContent', 'aStartContent', 'NS_ERROR_ABORT'),
            ('GetNextTabbableContentInScope', 'aOwner', 'nullptr'),
            ('GetNextTabbableContentInAncestorScopes', 'aStartOwner', 'nullptr')):
            body = cpp_body(focus, 'nsFocusManager::' + function + '(')
            self.assertEqual(body[:len(cpp_tokens(
                f'if (aBesideTab && !aBesideTab->CheckContent({content})) {{ return {result}; }}'))],
                cpp_tokens(f'if (aBesideTab && !aBesideTab->CheckContent({content})) {{ return {result}; }}'))
        statement_index(cpp_body(focus, 'void nsFocusManager::MoveFocusForBesideTab('),
                        'if (!aTransition.Bind(target)) { return; }')
        self.assert_tab_shadow_contract((self.root / 'dom/base/TextInputProcessor.cpp').read_text())

    def assert_tab_default_chain(self, sources):
        # Follow the generated listener -> PresShell -> ESM connection. An ESM
        # hook alone does not prove reachability: an earlier scoped listener
        # used to consume even Tab's empty edit-command list.
        listener = cpp_body(sources['dom/html/TextControlState.cpp'],
                            'TextInputListener::HandleEvent(')
        cancelled = cpp_tokens('if (aEvent->DefaultPrevented()) { return NS_OK; }')
        self.assertEqual(listener[:len(cancelled)], cancelled)
        statement_index(listener, '''
            OwningNonNull<TextControlElement> textControlElement(*mTxtCtrlElement);
            if (TextInputProcessor::IsBesideKey(widgetKeyEvent)) {
              if (!TextInputProcessor::GuardBesideKey(widgetKeyEvent, nullptr)) {
                return NS_OK;
              }
              if (widgetKeyEvent->mMessage == eKeyPress &&
                  widgetKeyEvent->mKeyCode != NS_VK_TAB) {
                ExecuteNativeKeyBindings(textControlElement);
                aEvent->PreventDefault();
              }
              return NS_OK;
            }
            if (StaticPrefs::
              ui_key_textcontrol_prefer_native_key_bindings_over_builtin_shortcut_key_definitions()) {
        ''')
        shell = cpp_body(sources['layout/base/PresShell.cpp'],
                         'nsresult PresShell::EventHandler::DispatchEvent(')
        self.assertLess(statement_index(shell, 'DispatchEventToDOM(aEvent, aEventStatus, &eventCB);'),
                        statement_index(shell, 'return aEventStateManager->PostHandleEvent('
                                        'presContext, aEvent, mPresShell->GetCurrentEventFrame(), '
                                        'aEventStatus, aOverrideClickTarget);'))
        esm = sources['dom/events/EventStateManager.cpp']
        statement_index(cpp_body(esm, 'EventStateManager::PostHandleEvent('),
                        'case eKeyPress: { WidgetKeyboardEvent* keyEvent = aEvent->AsKeyboardEvent(); '
                        'PostHandleKeyboardEvent(keyEvent, mCurrentTarget, *aStatus); } break;')
        default = cpp_body(esm, 'void EventStateManager::PostHandleKeyboardEvent(')
        cancel = cpp_tokens('if (aStatus == nsEventStatus_eConsumeNoDefault) { return; }')
        self.assertEqual(default[:len(cancel)], cancel)
        statement_index(default, 'case NS_VK_TAB: if (TextInputProcessor::IsBesideKey(aKeyboardEvent)) '
                        '{ TextInputProcessor::HandleBesideTab(aKeyboardEvent); '
                        'aStatus = nsEventStatus_eConsumeNoDefault; return; } [[fallthrough]]; case NS_VK_F6:')
        # Keydown cancellation still suppresses keypress altogether; system
        # keypress cancellation reaches the unmodified ESM consume guard.
        dispatch = cpp_body(sources['widget/TextEventDispatcher.cpp'],
                            'bool TextEventDispatcher::MaybeDispatchKeypressEvents(')
        cancel = cpp_tokens('if (aStatus == nsEventStatus_eConsumeNoDefault) { return false; }')
        self.assertEqual(dispatch[:len(cancel)], cancel)
        tip = cpp_body(sources['dom/base/TextInputProcessor.cpp'],
                       'nsresult TextInputProcessor::KeydownInternal(')
        statement_index(tip, 'kungFuDeathGrip->MaybeDispatchKeypressEvents(keyEvent, status, besideData)')

    def test_scoped_tab_default_chain_preserves_cancellation(self):
        native.apply(self.root)
        self.assert_tab_default_chain({name: data.decode() for name, data in self.bytes().items()})

    def test_tab_default_chain_rejects_consumption_and_cancel_faults(self):
        native.apply(self.root)
        sources = {name: data.decode() for name, data in self.bytes().items()}
        self.assert_tab_default_chain(sources)
        faults = (
            ('dom/html/TextControlState.cpp', 'widgetKeyEvent->mKeyCode != NS_VK_TAB', 'true'),
            ('dom/html/TextControlState.cpp',
             'if (!TextInputProcessor::GuardBesideKey(widgetKeyEvent, nullptr))', 'if (false)'),
            ('dom/html/TextControlState.cpp',
             '  if (aEvent->DefaultPrevented()) {\n    return NS_OK;\n  }', ''),
            ('dom/html/TextControlState.cpp',
             '    return NS_OK;\n  }\n  if (StaticPrefs::', '  }\n  if (StaticPrefs::'),
            ('dom/events/EventStateManager.cpp',
             '  if (aStatus == nsEventStatus_eConsumeNoDefault) {\n    return;\n  }', ''),
            ('dom/events/EventStateManager.cpp', 'TextInputProcessor::HandleBesideTab(aKeyboardEvent);', ''),
            ('widget/TextEventDispatcher.cpp',
             '  if (aStatus == nsEventStatus_eConsumeNoDefault) {\n    return false;\n  }', ''),
        )
        for path, before, after in faults:
            with self.subTest(path=path, fault=before):
                self.assertEqual(sources[path].count(before), 1)
                faulty = {**sources, path: sources[path].replace(before, after, 1)}
                with self.assertRaises(AssertionError):
                    self.assert_tab_default_chain(faulty)

    def test_text_control_ordinary_path_is_original_native_code(self):
        native.apply(self.root)
        source = (self.root / 'dom/html/TextControlState.cpp').read_text()
        body = cpp_body(source, 'TextInputListener::HandleEvent(')
        # Remove only two explicit exact-event branches, keeping every other
        # token (including the full native/builtin fallback and cancel guard).
        marker = cpp_tokens('if (TextInputProcessor::IsBesideKey(widgetKeyEvent)) {')
        for unused in range(2):
            at = statement_index(body, ' '.join(marker)) if body.count('IsBesideKey') == 1 else next(
                i for i in range(len(body)) if body[i:i + len(marker)] == marker)
            depth = 1
            end = at + len(marker)
            while depth:
                depth += (body[end] == '{') - (body[end] == '}')
                end += 1
            body = body[:at] + body[end:]
        boundary = cpp_tokens('TextInputProcessor::AutoBesideKeyCommandBoundary besideBoundary(widgetKeyEvent);')
        at = statement_index(body, ' '.join(boundary))
        body = body[:at] + body[at + len(boundary):]
        self.assertEqual(body, cpp_body(self.original['dom/html/TextControlState.cpp'].decode(),
                                        'TextInputListener::HandleEvent('))

    def assert_owned_focus_pairs(self, focus):
        # Check the actual generated C++ branch, including strong window roots.
        # No failable call, condition or script may split the manager/window pair.
        blur = cpp_body(focus, 'nsFocusManager::BlurImpl(')
        statement_index(blur, '''if (aBesideTab) {
          nsCOMPtr<nsPIDOMWindowOuter> windowToClear = aBrowsingContextToClear
              ? aBrowsingContextToClear->GetDOMWindow() : nullptr;
          if (!aBesideTab->WillSetFocus(windowToClear, nullptr)) { return false; }
          mFocusedElement = nullptr;
          windowToClear->SetFocusedElement(nullptr);
          aBesideTab->TraceAssignment(windowToClear, nullptr, mFocusedElement);
        } else {
          mFocusedElement = nullptr;
          if (aBrowsingContextToClear) {
            nsPIDOMWindowOuter* windowToClear = aBrowsingContextToClear->GetDOMWindow();
            if (windowToClear) {
              TextInputProcessor::BesideFocusChange(windowToClear, nullptr, BesideKeyTrace::FocusSite::BlurImplClear2621);
              windowToClear->SetFocusedElement(nullptr);
            }
          }
        }''')
        active = cpp_body(focus, 'nsFocusManager::Focus(')
        statement_index(active, '''if (elementToFocus && !mFocusedElement &&
            GetFocusedBrowsingContext() == aWindow->GetBrowsingContext()) {
          if (aBesideTab && !aBesideTab->Check()) { return; }
          if (!aBesideTab) { mFocusedElement = elementToFocus; }
          nsIContent* focusedNode = aWindow->GetFocusedElement();''')
        pair = '''if (aBesideTab) {
          nsCOMPtr<nsPIDOMWindowOuter> windowToFocus = aWindow;
          if (!aBesideTab->WillSetFocus(windowToFocus, elementToFocus)) { return; }
          mFocusedElement = elementToFocus;
          windowToFocus->SetFocusedElement(elementToFocus, focusMethod, false);
          aBesideTab->TraceAssignment(windowToFocus, elementToFocus, mFocusedElement);
        } else {
          TextInputProcessor::BesideFocusChange(aWindow, elementToFocus, BesideKeyTrace::FocusSite::FocusAssign3035);
          aWindow->SetFocusedElement(elementToFocus, focusMethod, false);
        }'''
        pair_at = statement_index(active, pair)
        for preparation in (
                'nsIContent* focusedNode = aWindow->GetFocusedElement();',
                'const bool sendFocusEvent = elementToFocus->IsInComposedDoc() && !IsNonFocusableRoot(elementToFocus);',
                'const bool isRefocus = focusedNode && focusedNode == elementToFocus;',
                'const bool shouldShowFocusRing = sendFocusEvent && ShouldMatchFocusVisible(aWindow, *elementToFocus, aFlags);'):
            self.assertLess(statement_index(active, preparation), pair_at)
        statement_index(active, 'const RefPtr<Element> elementToFocus = [&]() -> Element* {')
        # The other two owned sites update only the inactive/local window.
        # They must retain the guard directly before that single assignment.
        for signature, window, element, result, args, site in (
                ('nsFocusManager::SetFocusInner(', 'newWindow', 'elementToFocus', 'Some(actionId)', 'focusMethod', 'SetFocusInner2075'),
                ('nsFocusManager::Focus(', 'aWindow', 'aElement', '', 'focusMethod', 'FocusRefocus2901')):
            body = cpp_body(focus, signature)
            statement_index(body, f'''if (aBesideTab) {{
              if (!aBesideTab->WillSetFocus({window}, {element})) {{ return {result}; }}
            }} else {{ TextInputProcessor::BesideFocusChange({window}, {element}, BesideKeyTrace::FocusSite::{site}); }}
            {window}->SetFocusedElement({element}, {args});''')
        self.assertEqual(focus.count('->WillSetFocus('), 4)

    def test_owned_focus_pair_checks_precede_both_assignments(self):
        native.apply(self.root)
        self.assert_owned_focus_pairs((self.root / 'dom/base/nsFocusManager.cpp').read_text())

    def test_owned_focus_pair_rejects_partial_update_faults(self):
        native.apply(self.root)
        focus = (self.root / 'dom/base/nsFocusManager.cpp').read_text()
        self.assert_owned_focus_pairs(focus)
        for window, element, result in (
                ('windowToClear', 'nullptr', 'false'),
                ('windowToFocus', 'elementToFocus', '')):
            returned = 'return ' + result + ';' if result else 'return;'
            guard = f'if (!aBesideTab->WillSetFocus({window}, {element})) {{ {returned} }}'
            pair = f'mFocusedElement = {element};\n'
            indent = '    ' if window == 'windowToClear' else '      '
            # Move the first assignment before the failable guard, reproducing
            # K-6's timeout hole; also inject a new failure or script in the gap.
            for label, faulty in (
                    ('manager-first', focus.replace(guard, pair + guard, 1)),
                    ('missing-approval', focus.replace(guard, '', 1)),
                    ('failure-between', focus.replace(
                        pair + indent + f'{window}->SetFocusedElement',
                        pair + indent + f'if (!aBesideTab->Check()) {{ return {result}; }}\n' + indent + f'{window}->SetFocusedElement', 1)),
                    ('script-between', focus.replace(
                        pair + indent + f'{window}->SetFocusedElement',
                        pair + indent + f'{window}->UpdateCommands(u"focus"_ns);\n' + indent + f'{window}->SetFocusedElement', 1))):
                with self.subTest(site=window, fault=label):
                    self.assertTrue(faulty != focus, 'fault injection did not change the C++')
                    with self.assertRaises(AssertionError):
                        self.assert_owned_focus_pairs(faulty)

    def test_tab_contract_rejects_unguarded_reentry_and_early_success(self):
        native.apply(self.root)
        tip = (self.root / 'dom/base/TextInputProcessor.cpp').read_text()
        focus = (self.root / 'dom/base/nsFocusManager.cpp').read_text()
        esm = (self.root / 'dom/events/EventStateManager.cpp').read_text()
        self.assert_tab_guard_contract(tip, focus, esm)
        for old, new in (
            ('scope->mTabCommitted', 'true'),
            ('mStep != Step::Focused', 'false'),
            ('GetFocusedElement() != mExpectedFocus', 'GetFocusedElement() != mTarget'),
            ('mScope->AddMutationObserverToNode(node);', ''),
        ):
            with self.subTest(fault=old), self.assertRaises(AssertionError):
                self.assert_tab_guard_contract(tip.replace(old, new), focus, esm)
        for old in ('if (aBesideTab && !aBesideTab->Check()) { return false; }',
                    'if (aBesideTab && !aBesideTab->Check()) { return; }',
                    'if (aBesideTab && !aBesideTab->CheckAfterFocus(trace)) { return false; }'):
            with self.subTest(fault=old), self.assertRaises(AssertionError):
                self.assert_tab_guard_contract(tip, focus.replace(old, ''), esm)

    def test_tab_frame_and_wrap_boundaries_precede_native_side_effects(self):
        native.apply(self.root)
        focus = (self.root / 'dom/base/nsFocusManager.cpp').read_text()
        remote = cpp_body(focus, 'static Maybe<nsresult> MaybeDelegateToRemoteFrame(')
        block = cpp_tokens('if (aBesideTab) { aBesideTab->Abort("tab_boundary"); return Some(NS_ERROR_ABORT); }')
        self.assertEqual(sum(remote[i:i + len(block)] == block for i in range(len(remote))), 2)
        for owner in ('remote', 'bbc'):
            pos = statement_index(remote, f'{owner}->NavigateByKey(aForward, aForDocumentNavigation);')
            self.assertIn(block, [remote[i:i + len(block)] for i in range(pos)])
        sub = cpp_body(focus, 'nsFocusManager::TryToMoveFocusToSubDocument(')
        self.assertLess(statement_index(sub, 'if (RefPtr<nsFrameLoaderOwner> owner = do_QueryObject(aCurrentContent)) '
                                       '{ aBesideTab->Abort("tab_boundary"); return false; }'),
                        statement_index(sub, 'Document* subdoc = doc->GetSubDocumentFor(aCurrentContent);'))
        determine = cpp_body(focus, 'nsFocusManager::DetermineElementToMoveFocus(')
        guard = 'if (aBesideTab) { aBesideTab->Abort("tab_boundary"); return NS_ERROR_ABORT; }'
        boundary = cpp_tokens(guard)
        positions = [i for i in range(len(determine)) if determine[i:i + len(boundary)] == boundary]
        self.assertEqual(len(positions), 2)
        self.assertEqual(determine[positions[0] + len(boundary):positions[0] + len(boundary) + 8],
                         cpp_tokens('if (popupFrame && !forDocumentNavigation) {'))
        self.assertLess(positions[1], statement_index(determine, 'if (aNoParentTraversal) {'))
        self.assertLess(positions[1], statement_index(determine, 'child->SendMoveFocus(forward, forDocumentNavigation);'))
        # Header defaults keep all external/ordinary call sites null; internal
        # recursive edges must carry the same explicit, unforgeable capability.
        header = (self.root / 'dom/base/nsFocusManager.h').read_text()
        self.assertEqual(header.count('mozilla::BesideTabTransition* aBesideTab = nullptr'), 9)
        for name in ('GetNextTabbableContentInScope', 'GetNextTabbableContentInAncestorScopes'):
            body = cpp_body(focus, 'nsFocusManager::' + name + '(')
            self.assertIn('aBesideTab', body)
        self.assertIn('if (!button && !tab)', native.TIP_SCOPE)
        self.assertIn('BesideTabTransition(const BesideTabTransition&) = delete;', native.TAB_HEADER)


if __name__ == '__main__':
    unittest.main()
