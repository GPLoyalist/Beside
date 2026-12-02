# SPDX-License-Identifier: MPL-2.0
# Firefox-derived patch contexts retain their upstream license and notices.
"""Opt-in local native key experiment for the pinned Firefox source.

This is patch data, not a second build path.  product_overlay applies it to its
private staging copy.  Validate every replacement before writing any file.
The experiment is deliberately absent from the public CLI and defaults off.
"""
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Edit:
    path: str
    before: str
    after: str


TAB_HEADER = r'''
// Only the original scoped Tab default can construct this capability. It is
// explicitly threaded through native traversal/focus; reentrant DOM calls do
// not receive it, even while the original event is on the stack.
class MOZ_STACK_CLASS BesideTabTransition final {
 public:
  ~BesideTabTransition();
  bool Check() const;
  bool CheckContent(nsIContent* aContent) const;
  bool Bind(dom::Element* aNext);
  bool WillSetFocus(nsPIDOMWindowOuter* aWindow, dom::Element* aNext);
  void Abort(const char* aReason) const;
  void Complete();
  dom::Element* Origin() const;
 private:
  friend class TextInputProcessor;
  explicit BesideTabTransition(WidgetKeyboardEvent* aEvent);
  BesideTabTransition(const BesideTabTransition&) = delete;
  BesideTabTransition& operator=(const BesideTabTransition&) = delete;
  RefPtr<BesideKeyScope> mScope;
  const WidgetEvent* mEvent;
  enum class Step { Origin, Blurred, Focused };
  Step mStep = Step::Origin;
};
'''

TIP_HEADER = r'''
  class MOZ_STACK_CLASS AutoBesideKeyCommandBoundary {
   public:
    explicit AutoBesideKeyCommandBoundary(const WidgetEvent* aEvent);
    ~AutoBesideKeyCommandBoundary();
   private:
    BesideKeyScope* mScope = nullptr;
    const void* mCommand = nullptr;
    const void* mEditAction = nullptr;
    EditorBase* mEditor = nullptr;
  };
  class MOZ_STACK_CLASS AutoBesideKeyCommand {
   public:
    AutoBesideKeyCommand(const WidgetKeyboardEvent* aEvent, dom::Element* aTarget,
                          Command aCommand);
    ~AutoBesideKeyCommand();
    bool CanContinue() const;
   private:
    const WidgetKeyboardEvent* mEvent;
    bool mOwned = false;
  };
  class MOZ_STACK_CLASS AutoBesideKeyEdit {
   public:
    AutoBesideKeyEdit(const void* aAction, EditorBase* aEditor,
                      dom::Element* aTarget, bool aTopNativeDelete);
    ~AutoBesideKeyEdit();
    bool CanContinue() const;
   private:
    const void* mAction;
    const void* mCommand = nullptr;
    RefPtr<EditorBase> mEditor;
    bool mOwned = false;
  };
  // Beside's opt-in experiment. Identity is a stack-scoped original event
  // address, never a DOM property, copied event flag or serialized capability.
  static bool IsBesideKey(const WidgetEvent* aEvent);
  static bool HasBesideKeyCommand();
  static bool GuardBesideKeyEdit(const void* aAction, const EditorBase* aEditor);
  static bool GuardBesideKey(WidgetEvent* aEvent, nsEventStatus* aStatus);
  static bool IsBesideKeyTarget(const WidgetEvent* aEvent,
                                const dom::Element* aElement);
  static bool BesideSpaceActive(const WidgetEvent* aEvent);
  static void SetBesideSpaceActive(const WidgetEvent* aEvent, bool aActive);
  static void BesideFocusChange(nsPIDOMWindowOuter* aWindow,
                                dom::Element* aElement);
  static void ObserveBesideInput(const WidgetEvent* aEvent);
  MOZ_CAN_RUN_SCRIPT static void HandleBesideTab(WidgetKeyboardEvent* aEvent);
  MOZ_CAN_RUN_SCRIPT static bool DispatchBesideKey(
      TextEventDispatcher* aDispatcher, WidgetKeyboardEvent& aEvent,
      nsEventStatus& aStatus, void* aData);
'''

TIP_INCLUDES = r'''
#include "mozilla/Preferences.h"
#include "mozilla/EditorBase.h"
#include "mozilla/PresShell.h"
#include "mozilla/TimeStamp.h"
#include "mozilla/dom/BrowsingContext.h"
#include "mozilla/dom/Document.h"
#include "mozilla/dom/DocumentInlines.h"
#include "mozilla/dom/HTMLButtonElement.h"
#include "mozilla/dom/HTMLInputElement.h"
#include "mozilla/dom/HTMLTextAreaElement.h"
#include "mozilla/dom/ShadowRoot.h"
#include "mozilla/dom/UserActivation.h"
#include "nsFocusManager.h"
#include "nsGenericHTMLElement.h"
#include "nsIFrame.h"
#include "nsIURI.h"
#include "nsIWebProgress.h"
#include "nsIWebProgressListener.h"
#include "nsPrintfCString.h"
#include "nsStubMutationObserver.h"
#include "nsWeakReference.h"
'''

TIP_SCOPE = r'''
// This prototype requires existing local focus. Only the scoped native Tab
// default can change that local receiver; it never raises/selects a window/tab.
class BesideKeyScope final : public nsStubMultiMutationObserver,
                             public nsIWebProgressListener,
                             public nsSupportsWeakReference {
 public:
  NS_DECL_ISUPPORTS
  NS_DECL_NSIWEBPROGRESSLISTENER

  struct Owner {
    RefPtr<dom::Document> mDocument;
    nsCOMPtr<nsPIDOMWindowInner> mInner;
    RefPtr<dom::BrowsingContext> mContext;
    nsCOMPtr<nsIWebProgress> mProgress;
    nsCOMPtr<nsIURI> mURI;
    uint64_t mEmbedder;
  };
  RefPtr<dom::Element> mTarget;
  RefPtr<dom::Element> mExpectedFocus;
  RefPtr<dom::Element> mTabNext;
  BesideTabTransition* mTab = nullptr;
  bool mTabCommitted = false;
  nsTArray<Owner> mOwners;
  nsTArray<nsCOMPtr<nsINode>> mAncestors;
  RefPtr<TextEventDispatcher> mDispatcher;
  Maybe<WidgetKeyboardEvent> mCommandTemplate;
  const void* mCommand = nullptr;
  const void* mEditAction = nullptr;
  EditorBase* mEditor = nullptr;  // Strongly held by AutoBesideKeyEdit during checks.
  const WidgetEvent* mEvent = nullptr;
  const char* mReason = nullptr;
  const char* mPhase = "none";
  TimeStamp mDeadline;
  uint32_t mDispatched = 0;
  uint32_t mConsumed = 0;
  bool mSpaceActive = false;

  BesideKeyScope(dom::Element* aTarget, uint32_t aTimeout)
      : mTarget(aTarget),
        mExpectedFocus(aTarget),
        mDeadline(TimeStamp::Now() + TimeDuration::FromMilliseconds(aTimeout)) {}

  void Abort(const char* aReason) {
    if (!mReason) {
      mReason = aReason;
    }
    // This bit belongs to this request, not HTML_ELEMENT_ACTIVE_FOR_KEYBOARD
    // or EventStateManager's global mouse/keyboard active element.
    mSpaceActive = false;
  }

  bool CheckElement(dom::Element* aTarget, bool aCheckLayout = true) {
    if (!aTarget->IsInComposedDoc()) {
      Abort("detached");
      return false;
    }
    // Traversal may visit UA internals, but they are never exact receivers.
    if (aTarget->IsInNativeAnonymousSubtree()) {
      Abort("target_kind");
      return false;
    }
    if (aTarget->IsDisabled() || aTarget->HasAttr(nsGkAtoms::readonly)) {
      Abort("disabled_or_readonly");
      return false;
    }
    if (auto* input = dom::HTMLInputElement::FromNode(aTarget)) {
      nsAutoString type;
      input->GetType(type);
      if (!type.EqualsLiteral("text") || input->HasBeenTypePassword()) {
        Abort("target_kind");
      }
    } else if (auto* button = dom::HTMLButtonElement::FromNode(aTarget)) {
      nsAutoString type;
      button->GetType(type);
      if (!type.EqualsLiteral("button")) {
        Abort("target_kind");
      }
    } else if (!dom::HTMLTextAreaElement::FromNode(aTarget)) {
      Abort("target_kind");
    }
    for (nsIContent* node = aTarget; node; node = node->GetFlattenedTreeParent()) {
      if (auto* shadow = node->GetContainingShadow(); shadow && shadow->IsClosed()) {
        Abort("closed_shadow");
      }
      if (node->IsElement()) {
        auto* element = node->AsElement();
        if (element->HasAttr(nsGkAtoms::hidden) ||
            element->HasAttr(nsGkAtoms::inert) ||
            element->AttrValueIs(kNameSpaceID_None, nsGkAtoms::aria_hidden,
                                 u"true"_ns, eIgnoreCase)) {
          Abort("hidden_or_inert");
        }
      }
    }
    if (aCheckLayout) {
      nsIFrame* frame = aTarget->GetPrimaryFrame();
      if (!frame || !frame->IsVisibleConsideringAncestors() ||
          frame->GetRect().IsEmpty()) {
        Abort("not_visible");
      }
    }
    return !mReason;
  }

  bool Start() {
    if (!CheckElement(mTarget, false)) {
      return false;
    }
    // Every ancestor document must be local. No IPC, remote traversal or
    // promise of an atomic check against changes in another process.
    dom::Document* doc = mTarget->OwnerDoc();
    for (size_t depth = 0; doc && depth < 32; ++depth) {
      RefPtr<dom::BrowsingContext> context = doc->GetBrowsingContext();
      nsCOMPtr<nsPIDOMWindowInner> inner = doc->GetInnerWindow();
      nsCOMPtr<nsIURI> uri = doc->GetDocumentURI();
      if (!context || !inner || !uri ||
          (!uri->SchemeIs("http") && !uri->SchemeIs("https"))) {
        Abort("document_kind");
        return false;
      }
      nsCOMPtr<nsIWebProgress> progress = do_QueryInterface(inner->GetDocShell());
      if (!progress || NS_FAILED(progress->AddProgressListener(
                           this, nsIWebProgress::NOTIFY_LOCATION |
                                     nsIWebProgress::NOTIFY_STATE_DOCUMENT))) {
        Abort("watch_unavailable");
        return false;
      }
      mOwners.AppendElement(Owner{doc, inner, context, progress, uri,
                                  context->GetEmbedderInnerWindowId()});
      for (nsINode* node = depth ? static_cast<nsINode*>(doc)
                                : static_cast<nsINode*>(mTarget);
           node; node = node->GetParentOrShadowHostNode()) {
        if (!mAncestors.Contains(node)) {
          mAncestors.AppendElement(node);
          AddMutationObserverToNode(node);
        }
      }
      if (context->IsTop()) {
        return Check(false);
      }
      auto* parent = context->GetParent();
      auto* parentWindow = parent ? parent->GetDOMWindow() : nullptr;
      if (!parentWindow || !parentWindow->GetExtantDoc()) {
        Abort("remote_ancestor");
        return false;
      }
      dom::Element* embedder = context->GetEmbedderElement();
      if (!embedder || !embedder->IsInComposedDoc()) {
        Abort("embedding_changed");
        return false;
      }
      for (nsINode* node = embedder; node;
           node = node->GetParentOrShadowHostNode()) {
        if (!mAncestors.Contains(node)) {
          mAncestors.AppendElement(node);
          AddMutationObserverToNode(node);
        }
      }
      doc = parentWindow->GetExtantDoc();
    }
    Abort("chain_limit");
    return false;
  }

  bool Check(bool aCheckLayout = true) {
    if (mReason) {
      return false;
    }
    if (TimeStamp::Now() >= mDeadline) {
      Abort("deadline");
      return false;
    }
    for (size_t i = 0; i < mOwners.Length(); ++i) {
      const auto& owner = mOwners[i];
      if (!owner.mDocument->IsCurrentActiveDocument() ||
          owner.mDocument->GetInnerWindow() != owner.mInner ||
          owner.mDocument->GetBrowsingContext() != owner.mContext ||
          owner.mContext->IsDiscarded() ||
          owner.mContext->GetEmbedderInnerWindowId() != owner.mEmbedder ||
          owner.mContext->IsUnderHiddenEmbedderElement() ||
          (i + 1 < mOwners.Length()
               ? owner.mContext->GetParent() != mOwners[i + 1].mContext
               : !owner.mContext->IsTop())) {
        Abort("document_or_owner_changed");
        return false;
      }
      bool equal = false;
      if (NS_FAILED(owner.mURI->Equals(owner.mDocument->GetDocumentURI(), &equal)) ||
          !equal) {
        Abort("url_changed");
        return false;
      }
    }
    if (mOwners.IsEmpty() || mTarget->OwnerDoc() != mOwners[0].mDocument ||
        !mOwners[0].mInner->GetOuterWindow() ||
        mOwners[0].mInner->GetOuterWindow()->GetFocusedElement() != mExpectedFocus) {
      Abort("focus_changed");
      return false;
    }
    if (mTabNext && mTabNext->OwnerDoc() != mOwners[0].mDocument) {
      Abort("document_or_owner_changed");
      return false;
    }
    return CheckElement(mTarget, aCheckLayout) &&
           (!mTabNext || CheckElement(mTabNext, aCheckLayout));
  }

  void ParentChainChanged(nsIContent*) override { Abort("embedding_changed"); }
  void ContentWillBeRemoved(nsIContent* aChild,
                            const ContentRemoveInfo&) override {
    if (mAncestors.Contains(aChild)) {
      Abort("detached");
    }
  }
  void AttributeChanged(dom::Element* aElement, int32_t, nsAtom* aAttribute,
                         AttrModType, const nsAttrValue*) override {
    if (!mAncestors.Contains(aElement)) {
      return;
    }
    if (aAttribute == nsGkAtoms::type || aAttribute == nsGkAtoms::disabled ||
        aAttribute == nsGkAtoms::readonly || aAttribute == nsGkAtoms::hidden ||
        aAttribute == nsGkAtoms::inert || aAttribute == nsGkAtoms::style ||
        aAttribute == nsGkAtoms::_class || aAttribute == nsGkAtoms::aria_hidden) {
      Abort("target_changed");
    }
  }
  void Result(nsACString& aResult) const {
    aResult = nsPrintfCString(
        "{\"status\":\"%s\",\"reason\":\"%s\",\"phase\":\"%s\","
        "\"dispatched\":%u,\"consumed\":%u}",
        mReason ? (mDispatched ? "partial" : "refused") : "dispatched",
        mReason ? mReason : "none", mPhase, mDispatched, mConsumed);
  }

 private:
  ~BesideKeyScope() {
    for (const auto& node : mAncestors) {
      RemoveMutationObserverFromNode(node);
    }
    for (const auto& owner : mOwners) {
      owner.mProgress->RemoveProgressListener(this);
    }
  }
};

NS_IMPL_ISUPPORTS(BesideKeyScope, nsIMutationObserver, nsIWebProgressListener,
                  nsISupportsWeakReference)

NS_IMETHODIMP BesideKeyScope::OnLocationChange(nsIWebProgress* aProgress,
    nsIRequest*, nsIURI* aURI, uint32_t) {
  for (const auto& owner : mOwners) {
    if (owner.mProgress != aProgress) {
      continue;
    }
    bool equal = false;
    if (!aURI || NS_FAILED(owner.mURI->Equals(aURI, &equal)) || !equal) {
      Abort("url_changed");
    }
  }
  return NS_OK;
}
NS_IMETHODIMP BesideKeyScope::OnStateChange(nsIWebProgress* aProgress,
    nsIRequest*, uint32_t aFlags, nsresult) {
  if ((aFlags & STATE_START) && (aFlags & STATE_IS_DOCUMENT)) {
    for (const auto& owner : mOwners) {
      if (owner.mProgress == aProgress) {
        Abort("document_changed");
      }
    }
  }
  return NS_OK;
}
NS_IMETHODIMP BesideKeyScope::OnProgressChange(nsIWebProgress*, nsIRequest*,
    int32_t, int32_t, int32_t, int32_t) { return NS_OK; }
NS_IMETHODIMP BesideKeyScope::OnStatusChange(nsIWebProgress*, nsIRequest*,
    nsresult, const char16_t*) { return NS_OK; }
NS_IMETHODIMP BesideKeyScope::OnSecurityChange(nsIWebProgress*, nsIRequest*,
    uint32_t) { return NS_OK; }
NS_IMETHODIMP BesideKeyScope::OnContentBlockingEvent(nsIWebProgress*, nsIRequest*,
    uint32_t) { return NS_OK; }

// Main-thread, single synchronous transaction. A nested call is refused.
static BesideKeyScope* sBesideKeyScope = nullptr;

BesideTabTransition::BesideTabTransition(WidgetKeyboardEvent* aEvent)
    : mScope(sBesideKeyScope), mEvent(aEvent) {
  MOZ_RELEASE_ASSERT(TextInputProcessor::IsBesideKey(aEvent));
  MOZ_RELEASE_ASSERT(aEvent->mMessage == eKeyPress &&
                     aEvent->mKeyCode == NS_VK_TAB && !mScope->mTab &&
                     !mScope->mTabNext);
  mScope->mTab = this;
}
BesideTabTransition::~BesideTabTransition() {
  mScope->mTab = nullptr;
}
bool BesideTabTransition::Check() const {
  return sBesideKeyScope == mScope && mScope->mTab == this &&
         mScope->mEvent == mEvent && mScope->Check();
}
void BesideTabTransition::Abort(const char* aReason) const {
  mScope->Abort(aReason);
}
dom::Element* BesideTabTransition::Origin() const { return mScope->mTarget; }
static bool BesideIsAuthorClosedShadow(const dom::ShadowRoot* aShadow) {
  return aShadow && aShadow->IsClosed() && !aShadow->IsUAWidget();
}
bool BesideTabTransition::CheckContent(nsIContent* aContent) const {
  if (!Check()) {
    return false;
  }
  if (!aContent || aContent->OwnerDoc() != mScope->mTarget->OwnerDoc()) {
    Abort("tab_boundary");
    return false;
  }
  // Native text controls own closed UA roots. Admit native traversal of
  // those scopes, not author closed roots or internal nodes as receivers.
  if (aContent->IsElement() &&
      BesideIsAuthorClosedShadow(aContent->AsElement()->GetShadowRoot())) {
    Abort("closed_shadow");
    return false;
  }
  for (auto* shadow = aContent->GetContainingShadow(); shadow;
       shadow = shadow->Host()->GetContainingShadow()) {
    if (BesideIsAuthorClosedShadow(shadow)) {
      Abort("closed_shadow");
      return false;
    }
  }
  return true;
}
bool BesideTabTransition::Bind(dom::Element* aNext) {
  if (!CheckContent(aNext)) {
    return false;
  }
  if (aNext == mScope->mTarget || mScope->mTabNext) {
    Abort("tab_boundary");
    return false;
  }
  // Preserve A, and root/watch B before any layout, blur or focus can run JS.
  mScope->mTabNext = aNext;
  for (nsINode* node = aNext; node; node = node->GetParentOrShadowHostNode()) {
    if (!mScope->mAncestors.Contains(node)) {
      mScope->mAncestors.AppendElement(node);
      mScope->AddMutationObserverToNode(node);
    }
  }
  return mScope->Check();
}
bool BesideTabTransition::WillSetFocus(nsPIDOMWindowOuter* aWindow,
                                      dom::Element* aNext) {
  if (!Check()) {
    return false;
  }
  if (aWindow != mScope->mTarget->OwnerDoc()->GetWindow() || !mScope->mTabNext ||
      (aNext ? aNext != mScope->mTabNext || mStep == Step::Focused
             : mStep != Step::Origin)) {
    Abort("focus_changed");
    return false;
  }
  mStep = aNext ? Step::Focused : Step::Blurred;
  // Caller performs exactly this assignment without intervening script.
  mScope->mExpectedFocus = aNext;
  return true;
}
void BesideTabTransition::Complete() {
  if (!Check()) {
    return;
  }
  if (mStep != Step::Focused || mScope->mExpectedFocus != mScope->mTabNext) {
    Abort("tab_transition_failed");
    return;
  }
  mScope->mTabCommitted = true;
}
void TextInputProcessor::HandleBesideTab(WidgetKeyboardEvent* aEvent) {
  if (!IsBesideKey(aEvent) || aEvent->mMessage != eKeyPress ||
      aEvent->mKeyCode != NS_VK_TAB || !sBesideKeyScope->Check()) {
    return;
  }
  if (aEvent->IsAlt() || aEvent->IsControl() || aEvent->IsMeta()) {
    sBesideKeyScope->Abort("tab_transition_failed");
    return;
  }
  BesideTabTransition transition(aEvent);
  RefPtr<nsFocusManager> fm = nsFocusManager::GetFocusManager();
  if (!fm) {
    transition.Abort("tab_transition_failed");
    return;
  }
  fm->MoveFocusForBesideTab(transition, !aEvent->IsShift());
  transition.Complete();
}

TextInputProcessor::AutoBesideKeyCommandBoundary::AutoBesideKeyCommandBoundary(
    const WidgetEvent* aEvent) {
  if (sBesideKeyScope && !IsBesideKey(aEvent)) {
    // A nested ordinary TIP event keeps its normal editor behavior. Its native
    // commands cannot inherit the outer request's in-flight command lease.
    mScope = sBesideKeyScope;
    mCommand = mScope->mCommand;
    mEditAction = mScope->mEditAction;
    mEditor = mScope->mEditor;
    mScope->mCommand = nullptr;
    mScope->mEditAction = nullptr;
    mScope->mEditor = nullptr;
  }
}
TextInputProcessor::AutoBesideKeyCommandBoundary::~AutoBesideKeyCommandBoundary() {
  if (mScope && sBesideKeyScope == mScope) {
    MOZ_ASSERT(!mScope->mCommand);
    MOZ_ASSERT(!mScope->mEditAction && !mScope->mEditor);
    mScope->mCommand = mCommand;
    mScope->mEditAction = mEditAction;
    mScope->mEditor = mEditor;
  }
}

static bool BesideAllowedCommand(Command aCommand) {
  // An allowlist, not a denylist. Recheck the actual generated commands before
  // even keydown; a mapping change cannot silently acquire clipboard/history.
  switch (aCommand) {
    case Command::DeleteCharBackward: case Command::DeleteCharForward:
    case Command::CharPrevious: case Command::CharNext:
    case Command::SelectCharPrevious: case Command::SelectCharNext:
    case Command::LinePrevious: case Command::LineNext:
    case Command::SelectLinePrevious: case Command::SelectLineNext:
    case Command::BeginLine: case Command::EndLine:
    case Command::ScrollTop: case Command::ScrollBottom:
    case Command::SelectTop: case Command::SelectBottom:
      return true;
    default:
      return false;
  }
}

TextInputProcessor::AutoBesideKeyCommand::AutoBesideKeyCommand(
    const WidgetKeyboardEvent* aEvent, dom::Element* aTarget, Command aCommand)
    : mEvent(aEvent) {
  if (!IsBesideKey(aEvent)) {
    return;
  }
  // Ownership and validity are different: an aborted owned request must never
  // fall through to an ordinary/builtin command path.
  mOwned = true;
  if (sBesideKeyScope->mCommand || aEvent->mMessage != eKeyPress ||
      !aEvent->mFlags.mInSystemGroup || sBesideKeyScope->mTarget != aTarget ||
      !BesideAllowedCommand(aCommand)) {
    sBesideKeyScope->Abort("command_scope");
    mOwned = false;
    return;
  }
  sBesideKeyScope->mCommand = this;
  sBesideKeyScope->mEditAction = nullptr;
  sBesideKeyScope->mEditor = nullptr;
}
TextInputProcessor::AutoBesideKeyCommand::~AutoBesideKeyCommand() {
  if (mOwned && sBesideKeyScope && sBesideKeyScope->mCommand == this) {
    sBesideKeyScope->mCommand = nullptr;
    sBesideKeyScope->mEditAction = nullptr;
    sBesideKeyScope->mEditor = nullptr;
  }
}
bool TextInputProcessor::AutoBesideKeyCommand::CanContinue() const {
  return mOwned && IsBesideKey(mEvent) && sBesideKeyScope->mCommand == this &&
         sBesideKeyScope->Check();
}
TextInputProcessor::AutoBesideKeyEdit::AutoBesideKeyEdit(
    const void* aAction, EditorBase* aEditor, dom::Element* aTarget,
    bool aTopNativeDelete) : mAction(aAction) {
  // The command lease is opened ONLY by TextInputListener with the original
  // native event. Content key listeners run before that lease. Once bound,
  // nested same/other editor actions cannot bind again, even with null principal.
  // Principal-bearing execCommand and nested setters retain ordinary semantics.
  if (!aTopNativeDelete || !sBesideKeyScope || !sBesideKeyScope->mCommand) {
    return;
  }
  mOwned = true;
  mEditor = aEditor;
  mCommand = sBesideKeyScope->mCommand;
  if (sBesideKeyScope->mEditAction) {
    // A second unprincipaled, top-level native delete is not a supported
    // continuation. Nested JS setters/execCommand were excluded above.
    sBesideKeyScope->Abort("nested_native_edit");
    return;
  }
  sBesideKeyScope->mEditAction = aAction;
  sBesideKeyScope->mEditor = aEditor;
  if (!sBesideKeyScope->mEvent ||
      sBesideKeyScope->mEvent->mMessage != eKeyPress ||
      !sBesideKeyScope->mEvent->mFlags.mInSystemGroup ||
      sBesideKeyScope->mTarget != aTarget) {
    sBesideKeyScope->Abort("editor_scope");
  }
}
TextInputProcessor::AutoBesideKeyEdit::~AutoBesideKeyEdit() = default;
bool TextInputProcessor::AutoBesideKeyEdit::CanContinue() const {
  if (!mOwned) {
    return true;  // This is an unrelated ordinary or page-initiated edit.
  }
  return sBesideKeyScope && sBesideKeyScope->mCommand == mCommand &&
         sBesideKeyScope->mEditAction == mAction &&
         sBesideKeyScope->mEditor == mEditor && !mEditor->Destroyed() &&
         sBesideKeyScope->Check();
}

bool TextInputProcessor::IsBesideKey(const WidgetEvent* aEvent) {
  return sBesideKeyScope && aEvent && sBesideKeyScope->mEvent == aEvent;
}
bool TextInputProcessor::HasBesideKeyCommand() {
  return sBesideKeyScope && sBesideKeyScope->mCommand;
}
bool TextInputProcessor::GuardBesideKeyEdit(const void* aAction,
                                          const EditorBase* aEditor) {
  // Revalidate an already bound exact action; never grant a nested edit a lease.
  if (!sBesideKeyScope || sBesideKeyScope->mEditAction != aAction) {
    return true;
  }
  return sBesideKeyScope->mCommand && sBesideKeyScope->mEditor == aEditor &&
         !aEditor->Destroyed() && sBesideKeyScope->Check();
}
bool TextInputProcessor::GuardBesideKey(WidgetEvent* aEvent,
                                        nsEventStatus* aStatus) {
  if (!IsBesideKey(aEvent) || sBesideKeyScope->Check()) {
    return true;
  }
  aEvent->PreventDefaultBeforeDispatch(CrossProcessForwarding::eStop);
  aEvent->mFlags.mPropagationStopped = true;
  aEvent->mFlags.mImmediatePropagationStopped = true;
  if (aStatus) {
    *aStatus = nsEventStatus_eConsumeNoDefault;
  }
  return false;
}
bool TextInputProcessor::IsBesideKeyTarget(const WidgetEvent* aEvent,
                                          const dom::Element* aElement) {
  return IsBesideKey(aEvent) && sBesideKeyScope->mTarget == aElement &&
         sBesideKeyScope->Check();
}
bool TextInputProcessor::BesideSpaceActive(const WidgetEvent* aEvent) {
  return IsBesideKey(aEvent) && sBesideKeyScope->mSpaceActive;
}
void TextInputProcessor::SetBesideSpaceActive(const WidgetEvent* aEvent,
                                              bool aActive) {
  if (IsBesideKey(aEvent)) {
    sBesideKeyScope->mSpaceActive = aActive;
  }
}
void TextInputProcessor::BesideFocusChange(nsPIDOMWindowOuter* aWindow,
                                          dom::Element* aElement) {
  if (sBesideKeyScope && aWindow &&
      aWindow == sBesideKeyScope->mTarget->OwnerDoc()->GetWindow() &&
      aWindow->GetFocusedElement() != aElement) {
    sBesideKeyScope->Abort("focus_changed");
  }
}
void TextInputProcessor::ObserveBesideInput(const WidgetEvent* aEvent) {
  if (sBesideKeyScope && aEvent && aEvent->IsTrusted() &&
      !IsBesideKey(aEvent) &&
      (aEvent->HasKeyEventMessage() || aEvent->mMessage == eMouseDown ||
       aEvent->mMessage == eMouseUp || aEvent->mMessage == eTouchStart)) {
    sBesideKeyScope->Abort("input_interrupted");
  }
}
bool TextInputProcessor::DispatchBesideKey(TextEventDispatcher* aDispatcher,
    WidgetKeyboardEvent& aEvent, nsEventStatus& aStatus, void* aData) {
  if (!sBesideKeyScope || aData != sBesideKeyScope ||
      aDispatcher != sBesideKeyScope->mDispatcher) {
    return false;
  }
  RefPtr<BesideKeyScope> scope = sBesideKeyScope;
  if (!scope->Check()) {
    aStatus = nsEventStatus_eConsumeNoDefault;
    return true;
  }
  RefPtr<dom::Element> target =
      aEvent.mMessage == eKeyUp && scope->mTabCommitted
          ? scope->mTabNext : scope->mTarget;
  RefPtr<PresShell> shell = target->OwnerDoc()->GetPresShell();
  if (!shell) {
    scope->Abort("document_changed");
    aStatus = nsEventStatus_eConsumeNoDefault;
    return true;
  }
  AutoRestore<const WidgetEvent*> restore(scope->mEvent);
  scope->mEvent = &aEvent;
  aEvent.StopCrossProcessForwarding();
  scope->mPhase = aEvent.mMessage == eKeyDown ? "keydown" :
                  aEvent.mMessage == eKeyPress ? "keypress" : "keyup";
  ++scope->mDispatched;
  nsresult rv = shell->HandleEventWithTarget(&aEvent, nullptr, target, &aStatus);
  if (aStatus == nsEventStatus_eConsumeNoDefault) {
    scope->mConsumed |= aEvent.mMessage == eKeyDown ? 1 :
                        aEvent.mMessage == eKeyPress ? 2 : 4;
  }
  if (NS_FAILED(rv)) {
    scope->Abort("dispatch_failed");
  }
  scope->Check();
  return true;
}

NS_IMETHODIMP TextInputProcessor::BesideKeyPrototype(dom::Element* aTarget,
    const nsAString& aKey, bool aShift, uint32_t aTimeout, nsACString& aResult) {
  if (!nsContentUtils::IsCallerChrome() || !XRE_IsContentProcess() ||
      !Preferences::GetBool("beside.control.keyPrototype.enabled", false)) {
    return NS_ERROR_NOT_AVAILABLE;
  }
  if (!aTarget || !aTimeout || aTimeout > 5000) {
    return NS_ERROR_INVALID_ARG;
  }
  if (sBesideKeyScope || mDispatcher || GetActiveModifiers() ||
      dom::UserActivation::IsHandlingUserInput()) {
    return NS_ERROR_ALREADY_INITIALIZED;
  }
  WidgetKeyboardEvent event(true, eKeyDown, nullptr);
  uint32_t flags = KEY_NON_PRINTABLE_KEY;
  bool button = !!dom::HTMLButtonElement::FromNode(aTarget);
  const bool tab = aKey.EqualsLiteral("Tab");
  if (tab) {
    event.mKeyNameIndex = KEY_NAME_INDEX_Tab;
    event.mCodeNameIndex = CODE_NAME_INDEX_Tab;
  } else if (button && aKey.EqualsLiteral("Space")) {
    event.mKeyNameIndex = KEY_NAME_INDEX_USE_STRING;
    event.mKeyValue.AssignLiteral(" ");
    event.mCodeNameIndex = CODE_NAME_INDEX_Space;
    event.mKeyCode = NS_VK_SPACE;
    flags = 0;
  } else if (button && aKey.EqualsLiteral("Enter")) {
    event.mKeyNameIndex = KEY_NAME_INDEX_Enter;
    event.mCodeNameIndex = CODE_NAME_INDEX_Enter;
  } else if (!button) {
#define BESIDE_KEY(name) \
    if (aKey.EqualsLiteral(#name)) { \
      event.mKeyNameIndex = KEY_NAME_INDEX_##name; \
      event.mCodeNameIndex = CODE_NAME_INDEX_##name; \
    } else
    BESIDE_KEY(ArrowLeft) BESIDE_KEY(ArrowRight) BESIDE_KEY(ArrowUp)
    BESIDE_KEY(ArrowDown) BESIDE_KEY(Home) BESIDE_KEY(End)
    BESIDE_KEY(Backspace) BESIDE_KEY(Delete) { return NS_ERROR_INVALID_ARG; }
#undef BESIDE_KEY
  } else {
    return NS_ERROR_INVALID_ARG;
  }
  // Keep the receiver alive across layout, event listeners and transaction
  // teardown, even if chrome drops its last external reference while reentering.
  RefPtr<TextInputProcessor> self = this;
  RefPtr<BesideKeyScope> scope = new BesideKeyScope(aTarget, aTimeout);
  // Establish observers before a layout flush can run script.
  if (!scope->Start()) {
    scope->Result(aResult);
    return NS_OK;
  }
  AutoRestore<BesideKeyScope*> restore(sBesideKeyScope);
  sBesideKeyScope = scope;
  RefPtr<dom::Document> doc = aTarget->OwnerDoc();
  doc->FlushPendingNotifications(FlushType::Layout);
  if (!scope->Check()) {
    scope->Result(aResult);
    return NS_OK;
  }
  RefPtr<nsPresContext> pc = doc->GetPresContext();
  nsCOMPtr<nsIWidget> widget = pc ? pc->GetRootWidget() : nullptr;
  RefPtr<TextEventDispatcher> normal = widget ? widget->GetTextEventDispatcher() : nullptr;
  if (!normal || normal->IsComposing() || normal->IsHandlingComposition() ||
      normal->IsDispatchingEvent() || normal->GetPseudoIMEContext() ||
      aTarget->HasFlag(HTML_ELEMENT_ACTIVE_FOR_KEYBOARD) ||
      aTarget->State().HasState(dom::ElementState::ACTIVE)) {
    scope->Abort("busy");
    scope->Result(aResult);
    return NS_OK;
  }
  // A private dispatcher reuses normalization without replacing the widget's
  // listener, composition, pending physical keys or user modifier state.
  RefPtr<TextEventDispatcher> dispatcher = new TextEventDispatcher(widget);
  nsresult rv = dispatcher->BeginInputTransaction(this);
  if (NS_FAILED(rv)) {
    scope->Abort("busy");
    scope->Result(aResult);
    return NS_OK;
  }
  mDispatcher = dispatcher;
  scope->mDispatcher = dispatcher;
  mBesideKeyScope = scope;
  mBesideKeyInput = &event;
  // No early return after acquisition: all nsresult/abort paths below converge
  // on the single script-capable teardown in this [can_run_script] method.
  if (aShift) {
    WidgetKeyboardEvent shift(true, eKeyDown, widget);
    shift.mKeyNameIndex = KEY_NAME_INDEX_Shift;
    shift.mCodeNameIndex = CODE_NAME_INDEX_ShiftLeft;
    ActivateModifierKey(ModifierKeyData(shift));
  }
  if (!button && !tab) {
    WidgetKeyboardEvent commands(event);
    commands.mMessage = eKeyPress;
    commands.mModifiers = GetActiveModifiers();
    rv = PrepareKeyboardEventToDispatch(commands, flags);
    nsIFrame* frame = aTarget->GetPrimaryFrame();
    if (NS_FAILED(rv) || !frame ||
        !commands.InitBesideKeyCommands(Some(frame->GetWritingMode()))) {
      scope->Abort("command_unavailable");
    } else {
      auto type = dom::HTMLTextAreaElement::FromNode(aTarget)
                      ? NativeKeyBindingsType::MultiLineEditor
                      : NativeKeyBindingsType::SingleLineEditor;
      const auto& generated = commands.EditCommandsConstRef(type);
      if (generated.IsEmpty()) {
        scope->Abort("no_native_command");
      }
      for (CommandInt command : generated) {
        if (!BesideAllowedCommand(static_cast<Command>(command))) {
          scope->Abort("command_not_allowed");
        }
      }
      scope->mCommandTemplate.emplace(commands);
    }
  }
  if (scope->Check()) {
    uint32_t consumed = 0;
    rv = KeydownInternal(event, flags, true, consumed);
    if (NS_FAILED(rv)) {
      scope->Abort("dispatch_failed");
    }
    if (scope->Check()) {
      bool doDefault = false;
      rv = KeyupInternal(event, flags, doDefault);
      if (NS_FAILED(rv)) {
        scope->Abort("dispatch_failed");
      }
    }
  }
  scope->Check();
  // Clear request state before EndInputTransaction can notify/reenter. Local
  // self/dispatcher/scope roots survive that call. Keep sBesideKeyScope until
  // AutoRestore runs so reentry cannot start a second prototype during cleanup.
  mBesideKeyInput = nullptr;
  mBesideKeyScope = nullptr;
  mModifierKeyDataArray = nullptr;
  scope->mSpaceActive = false;
  dispatcher->EndInputTransaction(self);
  if (mDispatcher == dispatcher) {
    UnlinkFromTextEventDispatcher();
  }
  scope->Result(aResult);
  return NS_OK;
}
'''


EDITS = [
    Edit('dom/interfaces/base/nsITextInputProcessor.idl', 'webidl Event;', 'webidl Event;\nwebidl Element;'),
    Edit('dom/interfaces/base/nsITextInputProcessor.idl',
         'interface nsITextInputProcessor : nsISupports\n{',
         'interface nsITextInputProcessor : nsISupports\n{\n'
         '  // Beside local experiment. Chrome-only and pref-gated; not a CLI API.\n'
         '  // Existing local focus is required. The result contains no values.\n'
         '  [can_run_script] ACString besideKeyPrototype(in Element target,\n'
         '      in AString key, in boolean shift, in unsigned long timeoutMs);\n'),
    Edit('dom/base/TextInputProcessor.h', 'class nsPIDOMWindowInner;',
         'class nsPIDOMWindowInner;\nclass nsPIDOMWindowOuter;\nclass nsIContent;'),
    Edit('dom/base/TextInputProcessor.h', 'class KeyboardEvent;', 'class KeyboardEvent;\nclass Element;'),
    Edit('dom/base/TextInputProcessor.h', 'class TextInputProcessor final',
         'class BesideKeyScope;\nclass EditorBase;\n' + TAB_HEADER + '\nclass TextInputProcessor final'),
    Edit('dom/base/TextInputProcessor.h', '  TextInputProcessor();', '  TextInputProcessor();\n' + TIP_HEADER),
    Edit('dom/base/TextInputProcessor.h', '  bool IsComposing() const;',
         '  BesideKeyScope* mBesideKeyScope = nullptr;\n'
         '  const WidgetKeyboardEvent* mBesideKeyInput = nullptr;\n\n  bool IsComposing() const;'),
    Edit('dom/base/TextInputProcessor.cpp', '#include "nsPresContext.h"', '#include "nsPresContext.h"\n' + TIP_INCLUDES),
    Edit('dom/base/TextInputProcessor.cpp', 'namespace mozilla {\n', 'namespace mozilla {\n' + TIP_SCOPE + '\n'),
    Edit('dom/base/TextInputProcessor.cpp', '  aConsumedFlags = KEYEVENT_NOT_CONSUMED;\n',
         '  aConsumedFlags = KEYEVENT_NOT_CONSUMED;\n'
         '  void* besideData = mBesideKeyInput == &aKeyboardEvent ? mBesideKeyScope : nullptr;\n'
         '  if (mBesideKeyScope && (!besideData || !mBesideKeyScope->Check())) {\n'
         '    return NS_ERROR_ABORT;\n  }\n'),
    Edit('dom/base/TextInputProcessor.cpp', 'kungFuDeathGrip->DispatchKeyboardEvent(eKeyDown, keyEvent, status)',
         'kungFuDeathGrip->DispatchKeyboardEvent(eKeyDown, keyEvent, status, besideData)'),
    Edit('dom/base/TextInputProcessor.cpp', '  if (!aAllowToDispatchKeypress) {\n    return NS_OK;\n  }',
         '  if (!aAllowToDispatchKeypress || (mBesideKeyScope && !mBesideKeyScope->Check())) {\n    return NS_OK;\n  }'),
    Edit('dom/base/TextInputProcessor.cpp', 'kungFuDeathGrip->MaybeDispatchKeypressEvents(keyEvent, status)',
         'kungFuDeathGrip->MaybeDispatchKeypressEvents(keyEvent, status, besideData)'),
    Edit('dom/base/TextInputProcessor.cpp', '  aDoDefault = false;\n\n  // We shouldn\'t modify the internal WidgetKeyboardEvent.',
         '  aDoDefault = false;\n'
         '  void* besideData = mBesideKeyInput == &aKeyboardEvent ? mBesideKeyScope : nullptr;\n'
         '  if (mBesideKeyScope && (!besideData || !mBesideKeyScope->Check())) {\n'
         '    return NS_ERROR_ABORT;\n  }\n\n  // We shouldn\'t modify the internal WidgetKeyboardEvent.'),
    Edit('dom/base/TextInputProcessor.cpp', 'kungFuDeathGrip->DispatchKeyboardEvent(eKeyUp, keyEvent, status);',
         'kungFuDeathGrip->DispatchKeyboardEvent(eKeyUp, keyEvent, status, besideData);'),
    Edit('dom/base/TextInputProcessor.cpp', '  Maybe<WritingMode> writingMode;\n  if (RefPtr<TextEventDispatcher> dispatcher = mDispatcher) {',
         '  if (mBesideKeyScope) {\n'
         '    if (!mBesideKeyScope->Check()) {\n      return NS_ERROR_ABORT;\n    }\n'
         '    if (mBesideKeyScope->mCommandTemplate.isSome()) {\n'
         '      aKeyboardEvent.AssignCommands(mBesideKeyScope->mCommandTemplate.ref());\n'
         '    } else {\n      aKeyboardEvent.PreventNativeKeyBindings();\n    }\n'
         '    return NS_OK;\n  }\n'
         '  Maybe<WritingMode> writingMode;\n  if (RefPtr<TextEventDispatcher> dispatcher = mDispatcher) {'),
]

COMMANDS = r'''
// The same platform-default table used by automated native input, with an
// explicit policy and exact receiver writing mode. No ForTesting event flag,
// fake OS event or query of another window's selection is involved.
bool WidgetKeyboardEvent::InitBesideKeyCommands(
    const Maybe<WritingMode>& aWritingMode) {
#if defined(MOZ_WIDGET_GTK) || defined(XP_MACOSX)
  for (const auto type : {NativeKeyBindingsType::SingleLineEditor,
                          NativeKeyBindingsType::MultiLineEditor,
                          NativeKeyBindingsType::RichTextEditor}) {
    auto& commands = EditCommandsRef(type);
    commands.Clear();
    widget::NativeKeyBindings::GetEditCommandsForTests(type, *this,
                                                       aWritingMode, commands);
    IsEditCommandsInitializedRef(type) = true;
  }
  return true;
#else
  return false;
#endif
}
'''

EDITS += [
    Edit('editor/libeditor/EditorEventListener.cpp', '#include "EditorEventListener.h"',
         '#include "EditorEventListener.h"\n#include "mozilla/TextInputProcessor.h"'),
    Edit('editor/libeditor/EditorEventListener.cpp',
         'nsresult EditorEventListener::KeyPress(WidgetKeyboardEvent* aKeyboardEvent) {\n'
         '  if (NS_WARN_IF(!aKeyboardEvent)) {\n    return NS_OK;\n  }\n',
         'nsresult EditorEventListener::KeyPress(WidgetKeyboardEvent* aKeyboardEvent) {\n'
         '  if (NS_WARN_IF(!aKeyboardEvent)) {\n    return NS_OK;\n  }\n\n'
         '  // Ordinary text/rich editor input must not inherit an outer Beside\n'
         '  // command or edit lease, including during the layout flush below.\n'
         '  TextInputProcessor::AutoBesideKeyCommandBoundary besideBoundary(aKeyboardEvent);\n'),
    Edit('dom/html/TextControlState.cpp', '#include "TextControlState.h"',
         '#include "TextControlState.h"\n#include "mozilla/TextInputProcessor.h"'),
    Edit('dom/html/TextControlState.cpp',
         '  auto ExecuteOurShortcutKeys = [&](TextControlElement& aTextControlElement)',
         '  TextInputProcessor::AutoBesideKeyCommandBoundary besideBoundary(widgetKeyEvent);\n\n'
         '  auto ExecuteOurShortcutKeys = [&](TextControlElement& aTextControlElement)'),
    Edit('dom/html/TextControlState.cpp',
         'static void DoCommandCallback(Command aCommand, void* aData) {',
         'static void DoCommandWithBesideGuard(Command aCommand, void* aData,\n'
         '    const TextInputProcessor::AutoBesideKeyCommand* aLease) {'),
    Edit('dom/html/TextControlState.cpp',
         '  if (commandEnabled) {\n    controller->DoCommand(commandStr);\n  }\n}\n\nvoid TextInputListener::StartToHandleShortcutKeys()',
         '  // Controller/editor initialization may reenter. Ordinary calls pass\n'
         '  // no lease; a scoped call must still own this exact command here.\n'
         '  if (commandEnabled && (!aLease || aLease->CanContinue())) {\n'
         '    controller->DoCommand(commandStr);\n  }\n}\n\n'
         'MOZ_CAN_RUN_SCRIPT\n'
         'static void DoCommandCallback(Command aCommand, void* aData) {\n'
         '  DoCommandWithBesideGuard(aCommand, aData, nullptr);\n}\n\n'
         'void TextInputListener::StartToHandleShortcutKeys()'),
    Edit('dom/html/TextControlState.cpp',
         '    if (widgetKeyEvent->ExecuteEditCommands(\n            nativeKeyBindingsType, DoCommandCallback, &aTextControlElement)) {',
         '    if (TextInputProcessor::IsBesideKey(widgetKeyEvent)) {\n'
         '      // This is the exact original keypress at the native default\n'
         '      // receiver. Each command gets its own non-inheritable lease.\n'
         '      for (CommandInt value : widgetKeyEvent->EditCommandsConstRef(nativeKeyBindingsType)) {\n'
         '        const auto command = static_cast<Command>(value);\n'
         '        TextInputProcessor::AutoBesideKeyCommand lease(\n'
         '            widgetKeyEvent, &aTextControlElement, command);\n'
         '        if (!lease.CanContinue()) {\n          break;\n        }\n'
         '        DoCommandWithBesideGuard(command, &aTextControlElement, &lease);\n'
         '        if (!lease.CanContinue()) {\n          break;\n        }\n'
         '      }\n      aEvent->PreventDefault();\n      return true;\n    }\n'
         '    if (widgetKeyEvent->ExecuteEditCommands(\n            nativeKeyBindingsType, DoCommandCallback, &aTextControlElement)) {'),
    Edit('dom/html/TextControlState.cpp',
         '  OwningNonNull<TextControlElement> textControlElement(*mTxtCtrlElement);\n  if (StaticPrefs::',
         '  OwningNonNull<TextControlElement> textControlElement(*mTxtCtrlElement);\n'
         '  if (TextInputProcessor::IsBesideKey(widgetKeyEvent)) {\n'
         '    // Including aborted and no-command requests: never builtin fallback.\n'
         '    if (!TextInputProcessor::GuardBesideKey(widgetKeyEvent, nullptr)) {\n'
         '      return NS_OK;\n    }\n'
         '    // Tab has no edit command: leave its native ESM default uncancelled.\n'
         '    // The scoped return below still prevents ordinary shortcut fallback.\n'
         '    if (widgetKeyEvent->mMessage == eKeyPress &&\n'
         '        widgetKeyEvent->mKeyCode != NS_VK_TAB) {\n'
         '      ExecuteNativeKeyBindings(textControlElement);\n'
         '      aEvent->PreventDefault();\n    }\n'
         '    return NS_OK;\n  }\n  if (StaticPrefs::'),
    Edit('editor/libeditor/EditorBase.cpp', '#include "EditorBase.h"',
         '#include "EditorBase.h"\n#include "mozilla/TextInputProcessor.h"'),
    Edit('editor/libeditor/EditorBase.cpp',
         '  mHasTriedToDispatchBeforeInputEvent = true;\n\n  if (!IsBeforeInputEventEnabled()) {',
         '  mHasTriedToDispatchBeforeInputEvent = true;\n\n'
         '  const bool besideCandidate = !mPrincipal && !mParentData &&\n'
         '      (mRawEditAction == EditAction::eDeleteSelection ||\n'
         '       mRawEditAction == EditAction::eDeleteBackward ||\n'
         '       mRawEditAction == EditAction::eDeleteForward);\n'
         '  RefPtr<Element> besideTarget;\n'
         '  if (besideCandidate && TextInputProcessor::HasBesideKeyCommand()) {\n'
         '    besideTarget = mEditorBase.GetInputEventTargetElement();\n  }\n'
         '  TextInputProcessor::AutoBesideKeyEdit besideEdit(\n'
         '      this, &mEditorBase, besideTarget, besideCandidate);\n'
         '  if (!besideEdit.CanContinue()) {\n'
         '    MarkEditActionCanceled();\n    return NS_ERROR_EDITOR_ACTION_CANCELED;\n  }\n'
         '  if (!IsBeforeInputEventEnabled()) {'),
    Edit('editor/libeditor/EditorBase.cpp',
         '  rv = DeleteSelectionAsSubAction(aDirectionAndAmount, aStripWrappers);\n',
         '  if (!TextInputProcessor::GuardBesideKeyEdit(&editActionData, this)) {\n'
         '    return EditorBase::ToGenericNSResult(NS_ERROR_EDITOR_ACTION_CANCELED);\n  }\n'
         '  rv = DeleteSelectionAsSubAction(aDirectionAndAmount, aStripWrappers);\n'),
    Edit('editor/libeditor/EditorBase.cpp',
         '    Result<EditActionResult, nsresult> result =\n        HandleDeleteSelection(aDirectionAndAmount, aStripWrappers);',
         '    if (!TextInputProcessor::GuardBesideKeyEdit(mEditActionData, this)) {\n'
         '      return NS_ERROR_EDITOR_ACTION_CANCELED;\n    }\n'
         '    Result<EditActionResult, nsresult> result =\n        HandleDeleteSelection(aDirectionAndAmount, aStripWrappers);'),
    Edit('editor/libeditor/EditorBase.cpp',
         '  WillDispatchInputEvent();\n  MOZ_LOG(gEventLog, LogLevel::Info,',
         '  // Target-range/selection calculation above can flush layout.\n'
         '  if (!besideEdit.CanContinue()) {\n'
         '    MarkEditActionCanceled();\n    return NS_ERROR_EDITOR_ACTION_CANCELED;\n  }\n'
         '  WillDispatchInputEvent();\n  MOZ_LOG(gEventLog, LogLevel::Info,'),
    Edit('editor/libeditor/EditorBase.cpp',
         '  DidDispatchInputEvent();\n  if (NS_WARN_IF(mEditorBase.Destroyed())) {',
         '  DidDispatchInputEvent();\n'
         '  // Check the same owned action even when its scope is already aborted.\n'
         '  if (!besideEdit.CanContinue()) {\n'
         '    MarkEditActionCanceled();\n    return NS_ERROR_EDITOR_ACTION_CANCELED;\n  }\n'
         '  if (NS_WARN_IF(mEditorBase.Destroyed())) {'),
    Edit('widget/TextEvents.h', '  void PreventNativeKeyBindings() {',
         '  // Beside experiment only; implementation lives with its dispatcher sink.\n'
         '  bool InitBesideKeyCommands(const Maybe<WritingMode>& aWritingMode);\n\n'
         '  void PreventNativeKeyBindings() {'),
    Edit('widget/TextEventDispatcher.cpp', '#include "TextEvents.h"',
         '#include "TextEvents.h"\n#include "mozilla/TextInputProcessor.h"\n'
         '#if defined(MOZ_WIDGET_GTK) || defined(XP_MACOSX)\n'
         '#  include "NativeKeyBindings.h"\n#endif'),
    Edit('widget/TextEventDispatcher.cpp', 'namespace mozilla {\nnamespace widget {',
         'namespace mozilla {\n' + COMMANDS + '\nnamespace widget {'),
    Edit('widget/TextEventDispatcher.cpp',
         '  aStatus = DispatchInputEvent(mWidget, keyEvent);\n  return true;',
         '  if (aData) {\n'
         '    AutoDispatchingEvent dispatching(*this, keyEvent);\n'
         '    if (TextInputProcessor::DispatchBesideKey(this, keyEvent, aStatus, aData)) {\n'
         '      return true;\n    }\n  }\n'
         '  aStatus = DispatchInputEvent(mWidget, keyEvent);\n  return true;'),
    Edit('layout/base/PresShell.cpp', '#include "PresShell.h"',
         '#include "PresShell.h"\n#include "mozilla/TextInputProcessor.h"'),
    Edit('layout/base/PresShell.cpp',
         '  virtual void HandleEvent(EventChainPostVisitor& aVisitor) override {\n',
         '  virtual void HandleEvent(EventChainPostVisitor& aVisitor) override {\n'
         '    // Between ordinary content listeners and system/default handlers.\n'
         '    if (!TextInputProcessor::GuardBesideKey(aVisitor.mEvent, &aVisitor.mEventStatus)) {\n'
         '      return;\n    }\n'),
    Edit('dom/html/nsGenericHTMLElement.cpp', '#include "nsGenericHTMLElement.h"',
         '#include "nsGenericHTMLElement.h"\n#include "mozilla/TextInputProcessor.h"'),
    Edit('dom/html/nsGenericHTMLElement.cpp',
         '  if (nsFocusManager::GetFocusedElementStatic() != this) {\n    return;\n  }\n\n  const auto message',
         '  const bool beside = TextInputProcessor::IsBesideKey(aVisitor.mEvent);\n'
         '  if (beside ? !TextInputProcessor::IsBesideKeyTarget(aVisitor.mEvent, this)\n'
         '             : nsFocusManager::GetFocusedElementStatic() != this) {\n    return;\n  }\n'
         '  // Only the validated exact receiver obtains the focus exception.\n'
         '  // Its Space state is per-request and never touches ordinary active flags.\n'
         '  auto setActive = [&](bool active) {\n'
         '    if (beside) {\n      TextInputProcessor::SetBesideSpaceActive(aVisitor.mEvent, active);\n'
         '    } else if (active) {\n      SetFlags(HTML_ELEMENT_ACTIVE_FOR_KEYBOARD);\n'
         '    } else {\n      UnsetFlags(HTML_ELEMENT_ACTIVE_FOR_KEYBOARD);\n    }\n  };\n\n  const auto message'),
    Edit('dom/html/nsGenericHTMLElement.cpp',
         '      // Unset the flag even if the event is default-prevented or something.\n      UnsetFlags(HTML_ELEMENT_ACTIVE_FOR_KEYBOARD);',
         '      // Unset the flag even if the event is default-prevented or something.\n      setActive(false);'),
    Edit('dom/html/nsGenericHTMLElement.cpp',
         '      if (keyEvent->ShouldWorkAsSpaceKey()) {\n        SetFlags(HTML_ELEMENT_ACTIVE_FOR_KEYBOARD);\n      }',
         '      if (keyEvent->ShouldWorkAsSpaceKey()) {\n        setActive(true);\n      }'),
    Edit('dom/html/nsGenericHTMLElement.cpp',
         '      shouldActivate = keyEvent->ShouldWorkAsSpaceKey() &&\n                       HasFlag(HTML_ELEMENT_ACTIVE_FOR_KEYBOARD);\n      if (shouldActivate) {\n        UnsetFlags(HTML_ELEMENT_ACTIVE_FOR_KEYBOARD);\n      }',
         '      shouldActivate = keyEvent->ShouldWorkAsSpaceKey() &&\n'
         '                       (beside ? TextInputProcessor::BesideSpaceActive(aVisitor.mEvent)\n'
         '                               : HasFlag(HTML_ELEMENT_ACTIVE_FOR_KEYBOARD));\n'
         '      if (shouldActivate) {\n        setActive(false);\n      }'),
    Edit('dom/base/nsFocusManager.cpp', '#include "nsFocusManager.h"',
         '#include "nsFocusManager.h"\n#include "mozilla/TextInputProcessor.h"'),
    Edit('dom/events/EventStateManager.cpp', '#include "EventStateManager.h"',
         '#include "EventStateManager.h"\n#include "mozilla/TextInputProcessor.h"'),
    Edit('dom/events/EventStateManager.cpp',
         '  AUTO_PROFILER_LABEL("EventStateManager::PreHandleEvent", DOM);',
         '  AUTO_PROFILER_LABEL("EventStateManager::PreHandleEvent", DOM);\n'
         '  TextInputProcessor::ObserveBesideInput(aEvent);'),
    Edit('dom/events/EventStateManager.cpp',
         '      if (aEvent->AsKeyboardEvent()->ShouldWorkAsSpaceKey()) {\n        ClearGlobalActiveContent(this);\n      }',
         '      if (aEvent->AsKeyboardEvent()->ShouldWorkAsSpaceKey() &&\n'
         '          !TextInputProcessor::IsBesideKey(aEvent)) {\n        ClearGlobalActiveContent(this);\n      }'),
]


# Observe actual local focus assignments, including inactive A-to-B-to-A.
# These hooks do not change focus traversal or reject ordinary focus calls.
EDITS += [
    Edit("dom/base/nsFocusManager.cpp", '    }\n  } else {\n    window->SetFocusedElement(nullptr);\n  }\n', '    }\n  } else {\n    TextInputProcessor::BesideFocusChange(window, nullptr);\n    window->SetFocusedElement(nullptr);\n  }\n'),
    Edit("dom/base/nsFocusManager.cpp", '          : nullptr;\n\n  window->SetFocusedElement(newFocusedElement);\n\n', '          : nullptr;\n\n  TextInputProcessor::BesideFocusChange(window, newFocusedElement);\n  window->SetFocusedElement(newFocusedElement);\n\n'),
    Edit("dom/base/nsFocusManager.cpp", '    }\n    mFocusedWindow = nullptr;\n    window->SetFocusedElement(nullptr);\n    return;\n', '    }\n    mFocusedWindow = nullptr;\n    TextInputProcessor::BesideFocusChange(window, nullptr);\n    window->SetFocusedElement(nullptr);\n    return;\n'),
    Edit("dom/base/nsFocusManager.cpp", '        if (nsCOMPtr<nsPIDOMWindowOuter> parentWindow =\n                parentDsti->GetWindow()) {\n          parentWindow->SetFocusedElement(nullptr);\n        }\n', '        if (nsCOMPtr<nsPIDOMWindowOuter> parentWindow =\n                parentDsti->GetWindow()) {\n          TextInputProcessor::BesideFocusChange(parentWindow, nullptr);\n          parentWindow->SetFocusedElement(nullptr);\n        }\n'),
    Edit("dom/base/nsFocusManager.cpp", '                      : newWindow->GetFocusMethod() |\n                            (aFlags & (FLAG_SHOWRING | FLAG_NOSHOWRING));\n    newWindow->SetFocusedElement(elementToFocus, focusMethod);\n    if (aFocusChanged) {\n', '                      : newWindow->GetFocusMethod() |\n                            (aFlags & (FLAG_SHOWRING | FLAG_NOSHOWRING));\n    TextInputProcessor::BesideFocusChange(newWindow, elementToFocus);\n    newWindow->SetFocusedElement(elementToFocus, focusMethod);\n    if (aFocusChanged) {\n'),
    Edit("dom/base/nsFocusManager.cpp", '      }\n\n      window->SetFocusedElement(nullptr);\n      continue;\n', '      }\n\n      TextInputProcessor::BesideFocusChange(window, nullptr);\n      window->SetFocusedElement(nullptr);\n      continue;\n'),
    Edit("dom/base/nsFocusManager.cpp", '\n    if (frameElement != window->GetFocusedElement()) {\n      window->SetFocusedElement(frameElement);\n\n', '\n    if (frameElement != window->GetFocusedElement()) {\n      TextInputProcessor::BesideFocusChange(window, frameElement);\n      window->SetFocusedElement(frameElement);\n\n'),
    Edit("dom/base/nsFocusManager.cpp", '    nsPIDOMWindowOuter* windowToClear = aBrowsingContextToClear->GetDOMWindow();\n    MOZ_ASSERT(windowToClear);\n    windowToClear->SetFocusedElement(nullptr);\n    windowToClearHandled = true;\n', '    nsPIDOMWindowOuter* windowToClear = aBrowsingContextToClear->GetDOMWindow();\n    MOZ_ASSERT(windowToClear);\n    TextInputProcessor::BesideFocusChange(windowToClear, nullptr);\n    windowToClear->SetFocusedElement(nullptr);\n    windowToClearHandled = true;\n'),
    Edit("dom/base/nsFocusManager.cpp", '        aAncestorBrowsingContextToFocus->GetDOMWindow();\n    MOZ_ASSERT(ancestorWindowToFocus);\n    ancestorWindowToFocus->SetFocusedElement(nullptr, 0, true);\n    ancestorWindowToFocusHandled = true;\n', '        aAncestorBrowsingContextToFocus->GetDOMWindow();\n    MOZ_ASSERT(ancestorWindowToFocus);\n    TextInputProcessor::BesideFocusChange(ancestorWindowToFocus, nullptr);\n    ancestorWindowToFocus->SetFocusedElement(nullptr, 0, true);\n    ancestorWindowToFocusHandled = true;\n'),
    Edit("dom/base/nsFocusManager.cpp", '    nsPIDOMWindowOuter* windowToClear = aBrowsingContextToClear->GetDOMWindow();\n    if (windowToClear) {\n      windowToClear->SetFocusedElement(nullptr);\n    }\n', '    nsPIDOMWindowOuter* windowToClear = aBrowsingContextToClear->GetDOMWindow();\n    if (windowToClear) {\n      TextInputProcessor::BesideFocusChange(windowToClear, nullptr);\n      windowToClear->SetFocusedElement(nullptr);\n    }\n'),
    Edit("dom/base/nsFocusManager.cpp", '          aAncestorBrowsingContextToFocus->GetDOMWindow();\n      if (ancestorWindowToFocus) {\n        ancestorWindowToFocus->SetFocusedElement(nullptr, 0, true);\n      }\n', '          aAncestorBrowsingContextToFocus->GetDOMWindow();\n      if (ancestorWindowToFocus) {\n        TextInputProcessor::BesideFocusChange(ancestorWindowToFocus, nullptr);\n        ancestorWindowToFocus->SetFocusedElement(nullptr, 0, true);\n      }\n'),
    Edit("dom/base/nsFocusManager.cpp", '    // else\n    if (aElement) {\n      aWindow->SetFocusedElement(aElement, focusMethod);\n      if (aFocusChanged) {\n', '    // else\n    if (aElement) {\n      TextInputProcessor::BesideFocusChange(aWindow, aElement);\n      aWindow->SetFocusedElement(aElement, focusMethod);\n      if (aFocusChanged) {\n'),
    Edit("dom/base/nsFocusManager.cpp", '        ShouldMatchFocusVisible(aWindow, *elementToFocus, aFlags);\n\n    aWindow->SetFocusedElement(elementToFocus, focusMethod, false);\n\n', '        ShouldMatchFocusVisible(aWindow, *elementToFocus, aFlags);\n\n    TextInputProcessor::BesideFocusChange(aWindow, elementToFocus);\n    aWindow->SetFocusedElement(elementToFocus, focusMethod, false);\n\n'),
    Edit("dom/base/nsFocusManager.cpp", '          } else {\n            nsCOMPtr<nsPIDOMWindowOuter> window = docShell->GetWindow();\n            window->SetFocusedElement(nullptr);\n          }\n', '          } else {\n            nsCOMPtr<nsPIDOMWindowOuter> window = docShell->GetWindow();\n            TextInputProcessor::BesideFocusChange(window, nullptr);\n            window->SetFocusedElement(nullptr);\n          }\n'),
]


# K-6: explicit same-document native Tab traversal and focus lease.
TAB_EDITS = [
    Edit('dom/base/nsFocusManager.h', r'''
namespace mozilla {
class PresShell;
namespace dom {
class Element;
class HTMLAreaElement;
''', r'''
namespace mozilla {
class PresShell;
class BesideTabTransition;
namespace dom {
class Element;
class HTMLAreaElement;
'''),
    Edit('dom/base/nsFocusManager.h', r'''   * Retrieve the single focus manager.
   */
  static nsFocusManager* GetFocusManager() { return sInstance; }

  /**
   * A faster version of nsIFocusManager::GetFocusedElement, returning a
''', r'''   * Retrieve the single focus manager.
   */
  static nsFocusManager* GetFocusManager() { return sInstance; }

  // Internal opt-in capability, not an nsIFocusManager flag or script API.
  MOZ_CAN_RUN_SCRIPT void MoveFocusForBesideTab(
      mozilla::BesideTabTransition& aTransition, bool aForward);

  /**
   * A faster version of nsIFocusManager::GetFocusedElement, returning a
'''),
    Edit('dom/base/nsFocusManager.h', r'''   */
  MOZ_CAN_RUN_SCRIPT nsresult DetermineElementToMoveFocus(
      nsPIDOMWindowOuter* aWindow, nsIContent* aStart, int32_t aType,
      bool aNoParentTraversal, bool aNavigateByKey, nsIContent** aNextContent);

  /**
   * Setter for focusedWindow with CallerType
''', r'''   */
  MOZ_CAN_RUN_SCRIPT nsresult DetermineElementToMoveFocus(
      nsPIDOMWindowOuter* aWindow, nsIContent* aStart, int32_t aType,
      bool aNoParentTraversal, bool aNavigateByKey, nsIContent** aNextContent,
      mozilla::BesideTabTransition* aBesideTab = nullptr);

  /**
   * Setter for focusedWindow with CallerType
'''),
    Edit('dom/base/nsFocusManager.h', r'''   */
  MOZ_CAN_RUN_SCRIPT mozilla::Maybe<uint64_t> SetFocusInner(
      mozilla::dom::Element* aNewContent, int32_t aFlags, bool aFocusChanged,
      bool aAdjustWidget);

  /**
   * Returns true if aPossibleAncestor is the same as aWindow or an
''', r'''   */
  MOZ_CAN_RUN_SCRIPT mozilla::Maybe<uint64_t> SetFocusInner(
      mozilla::dom::Element* aNewContent, int32_t aFlags, bool aFocusChanged,
      bool aAdjustWidget,
      mozilla::BesideTabTransition* aBesideTab = nullptr);

  /**
   * Returns true if aPossibleAncestor is the same as aWindow or an
'''),
    Edit('dom/base/nsFocusManager.h', r'''      mozilla::dom::BrowsingContext* aBrowsingContextToClear,
      mozilla::dom::BrowsingContext* aAncestorBrowsingContextToFocus,
      bool aIsLeavingDocument, bool aAdjustWidget, bool aRemainActive,
      uint64_t aActionId, mozilla::dom::Element* aElementToFocus = nullptr);
  MOZ_CAN_RUN_SCRIPT void BlurFromOtherProcess(
      mozilla::dom::BrowsingContext* aFocusedBrowsingContext,
      mozilla::dom::BrowsingContext* aBrowsingContextToClear,
''', r'''      mozilla::dom::BrowsingContext* aBrowsingContextToClear,
      mozilla::dom::BrowsingContext* aAncestorBrowsingContextToFocus,
      bool aIsLeavingDocument, bool aAdjustWidget, bool aRemainActive,
      uint64_t aActionId, mozilla::dom::Element* aElementToFocus = nullptr,
      mozilla::BesideTabTransition* aBesideTab = nullptr);
  MOZ_CAN_RUN_SCRIPT void BlurFromOtherProcess(
      mozilla::dom::BrowsingContext* aFocusedBrowsingContext,
      mozilla::dom::BrowsingContext* aBrowsingContextToClear,
'''),
    Edit('dom/base/nsFocusManager.h', r'''      mozilla::dom::BrowsingContext* aBrowsingContextToClear,
      mozilla::dom::BrowsingContext* aAncestorBrowsingContextToFocus,
      bool aIsLeavingDocument, bool aAdjustWidget, bool aRemainActive,
      mozilla::dom::Element* aElementToFocus, uint64_t aActionId);

  /**
   * Focus an element in the active window and child frame.
''', r'''      mozilla::dom::BrowsingContext* aBrowsingContextToClear,
      mozilla::dom::BrowsingContext* aAncestorBrowsingContextToFocus,
      bool aIsLeavingDocument, bool aAdjustWidget, bool aRemainActive,
      mozilla::dom::Element* aElementToFocus, uint64_t aActionId,
      mozilla::BesideTabTransition* aBesideTab = nullptr);

  /**
   * Focus an element in the active window and child frame.
'''),
    Edit('dom/base/nsFocusManager.h', r'''      nsPIDOMWindowOuter* aWindow, mozilla::dom::Element* aContent,
      uint32_t aFlags, bool aIsNewDocument, bool aFocusChanged,
      bool aWindowRaised, bool aAdjustWidget, uint64_t aActionId,
      const mozilla::Maybe<BlurredElementInfo>& = mozilla::Nothing());

  /**
   * Send a focus or blur event at aTarget. It may be added to the delayed
''', r'''      nsPIDOMWindowOuter* aWindow, mozilla::dom::Element* aContent,
      uint32_t aFlags, bool aIsNewDocument, bool aFocusChanged,
      bool aWindowRaised, bool aAdjustWidget, uint64_t aActionId,
      const mozilla::Maybe<BlurredElementInfo>& = mozilla::Nothing(),
      mozilla::BesideTabTransition* aBesideTab = nullptr);

  /**
   * Send a focus or blur event at aTarget. It may be added to the delayed
'''),
    Edit('dom/base/nsFocusManager.h', r'''      nsIContent* aOriginalStartContent, bool aForward,
      int32_t aCurrentTabIndex, bool aIgnoreTabIndex,
      bool aForDocumentNavigation, bool aNavigateByKey, bool aSkipOwner,
      bool aReachedToEndForDocumentNavigation);

  /**
   * Retrieve the next tabbable element in scope including aStartContent
''', r'''      nsIContent* aOriginalStartContent, bool aForward,
      int32_t aCurrentTabIndex, bool aIgnoreTabIndex,
      bool aForDocumentNavigation, bool aNavigateByKey, bool aSkipOwner,
      bool aReachedToEndForDocumentNavigation,
      mozilla::BesideTabTransition* aBesideTab = nullptr);

  /**
   * Retrieve the next tabbable element in scope including aStartContent
'''),
    Edit('dom/base/nsFocusManager.h', r'''      nsIContent* aOriginalStartContent, bool aForward,
      int32_t* aCurrentTabIndex, bool* aIgnoreTabIndex,
      bool aForDocumentNavigation, bool aNavigateByKey,
      bool aReachedToEndForDocumentNavigation);

  /**
   * Retrieve the next tabbable element within a document, using focusability
''', r'''      nsIContent* aOriginalStartContent, bool aForward,
      int32_t* aCurrentTabIndex, bool* aIgnoreTabIndex,
      bool aForDocumentNavigation, bool aNavigateByKey,
      bool aReachedToEndForDocumentNavigation,
      mozilla::BesideTabTransition* aBesideTab = nullptr);

  /**
   * Retrieve the next tabbable element within a document, using focusability
'''),
    Edit('dom/base/nsFocusManager.h', r'''      nsIContent* aOriginalStartContent, nsIContent* aStartContent,
      bool aForward, int32_t aCurrentTabIndex, bool aIgnoreTabIndex,
      bool aForDocumentNavigation, bool aNavigateByKey,
      bool aReachedToEndForDocumentNavigation, nsIContent** aResultContent);

  /**
   * Get the next tabbable image map area and returns it.
''', r'''      nsIContent* aOriginalStartContent, nsIContent* aStartContent,
      bool aForward, int32_t aCurrentTabIndex, bool aIgnoreTabIndex,
      bool aForDocumentNavigation, bool aNavigateByKey,
      bool aReachedToEndForDocumentNavigation, nsIContent** aResultContent,
      mozilla::BesideTabTransition* aBesideTab = nullptr);

  /**
   * Get the next tabbable image map area and returns it.
'''),
    Edit('dom/base/nsFocusManager.h', r'''  MOZ_CAN_RUN_SCRIPT bool TryToMoveFocusToSubDocument(
      nsIContent* aCurrentContent, nsIContent* aOriginalStartContent,
      bool aForward, bool aForDocumentNavigation, bool aNavigateByKey,
      bool aReachedToEndForDocumentNavigation, nsIContent** aResultContent);

  // Sets the focused BrowsingContext and, if appropriate, syncs it to
  // other processes.
''', r'''  MOZ_CAN_RUN_SCRIPT bool TryToMoveFocusToSubDocument(
      nsIContent* aCurrentContent, nsIContent* aOriginalStartContent,
      bool aForward, bool aForDocumentNavigation, bool aNavigateByKey,
      bool aReachedToEndForDocumentNavigation, nsIContent** aResultContent,
      mozilla::BesideTabTransition* aBesideTab = nullptr);

  // Sets the focused BrowsingContext and, if appropriate, syncs it to
  // other processes.
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  return static_cast<nsMenuPopupFrame*>(menuPopup)->PopupElement().GetBoolAttr(
      nsGkAtoms::noautofocus);
}

Maybe<uint64_t> nsFocusManager::SetFocusInner(Element* aNewContent,
                                              int32_t aFlags,
                                              bool aFocusChanged,
                                              bool aAdjustWidget) {
  // if the element is not focusable, just return and leave the focus as is
  RefPtr<Element> elementToFocus =
      FlushAndCheckIfFocusable(aNewContent, aFlags);
  if (!elementToFocus) {
    return Nothing();
  }

''', r'''  return static_cast<nsMenuPopupFrame*>(menuPopup)->PopupElement().GetBoolAttr(
      nsGkAtoms::noautofocus);
}


void nsFocusManager::MoveFocusForBesideTab(BesideTabTransition& aTransition,
                                          bool aForward) {
  if (!aTransition.Check()) { return; }
  RefPtr<Element> origin = aTransition.Origin();
  nsCOMPtr<nsPIDOMWindowOuter> window = origin->OwnerDoc()->GetWindow();
  RefPtr<Document> document = origin->OwnerDoc();
  document->FlushPendingNotifications(FlushType::Layout);
  if (!aTransition.Check()) { return; }
  nsCOMPtr<nsIContent> next;
  // An explicit A preserves the exact receiver as the sequential starting
  // point. The native algorithm still owns tabindex, shadow and slot order.
  nsresult rv = DetermineElementToMoveFocus(
      window, origin, aForward ? MOVEFOCUS_FORWARD : MOVEFOCUS_BACKWARD,
      false, true, getter_AddRefs(next), &aTransition);
  if (!aTransition.Check()) { return; }
  if (NS_FAILED(rv) || !next || !next->IsElement()) {
    aTransition.Abort("tab_boundary");
    return;
  }
  RefPtr<Element> target = next->AsElement();
  if (!aTransition.Bind(target)) { return; }
  SetFocusInner(target, FLAG_BYKEY, true, false, &aTransition);
}

Maybe<uint64_t> nsFocusManager::SetFocusInner(Element* aNewContent,
                                              int32_t aFlags,
                                              bool aFocusChanged,
                                              bool aAdjustWidget, BesideTabTransition* aBesideTab) {
  if (aBesideTab && !aBesideTab->Check()) { return Nothing(); }
  // if the element is not focusable, just return and leave the focus as is
  RefPtr<Element> elementToFocus =
      FlushAndCheckIfFocusable(aNewContent, aFlags);
  if (aBesideTab && (!aBesideTab->Check() || elementToFocus != aNewContent)) {
    aBesideTab->Abort("tab_transition_failed");
    return Nothing();
  }
  if (!elementToFocus) {
    return Nothing();
  }

'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  // means focus what is inside the frame. To do this, the descendant content
  // within the frame is retrieved and that will be focused instead.
  nsCOMPtr<nsPIDOMWindowOuter> newWindow;
  nsCOMPtr<nsPIDOMWindowOuter> subWindow = GetContentWindow(elementToFocus);
  if (subWindow) {
    elementToFocus = GetFocusedDescendant(subWindow, eIncludeAllDescendants,
                                          getter_AddRefs(newWindow));

''', r'''  // means focus what is inside the frame. To do this, the descendant content
  // within the frame is retrieved and that will be focused instead.
  nsCOMPtr<nsPIDOMWindowOuter> newWindow;
  nsCOMPtr<nsPIDOMWindowOuter> subWindow = GetContentWindow(elementToFocus);
  if (aBesideTab && subWindow) {
    aBesideTab->Abort("tab_boundary");
    return Nothing();
  }
  if (subWindow) {
    elementToFocus = GetFocusedDescendant(subWindow, eIncludeAllDescendants,
                                          getter_AddRefs(newWindow));

'''),
    Edit('dom/base/nsFocusManager.cpp', r'''       "SendFocus: %d actionid: %" PRIu64,
       isElementInActiveWindow, focusMovesToDifferentBC, sendFocusEvent,
       actionId));

  if (sendFocusEvent) {
    Maybe<BlurredElementInfo> blurredInfo;
    if (mFocusedElement) {
      blurredInfo.emplace(*mFocusedElement);
''', r'''       "SendFocus: %d actionid: %" PRIu64,
       isElementInActiveWindow, focusMovesToDifferentBC, sendFocusEvent,
       actionId));

  if (aBesideTab && (!aBesideTab->Check() ||
      (sendFocusEvent && (focusMovesToDifferentBC ||
                         mFocusedElement != aBesideTab->Origin())))) {
    aBesideTab->Abort("focus_changed");
    return Nothing();
  }
  if (sendFocusEvent) {
    Maybe<BlurredElementInfo> blurredInfo;
    if (mFocusedElement) {
      blurredInfo.emplace(*mFocusedElement);
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      if (!Blur(MOZ_KnownLive(needToClearFocusedElement
                                  ? focusedBrowsingContext.get()
                                  : nullptr),
                commonAncestor, focusMovesToDifferentBC, aAdjustWidget,
                remainActive, actionId, elementToFocus)) {
        MaybeFixUpFocusWithinState(elementToFocus, mFocusedElement);
        return Some(actionId);
      }
    }

    Focus(newWindow, elementToFocus, aFlags, focusMovesToDifferentBC,
          aFocusChanged, false, aAdjustWidget, actionId, blurredInfo);
  } else {
    // otherwise, for inactive windows and when the caller cannot steal the
    // focus, update the node in the window, and  raise the window if desired.
    if (allowFrameSwitch) {
      AdjustWindowFocus(newBrowsingContext, true, IsWindowVisible(newWindow),
                        actionId, false /* aShouldClearAncestorFocus */,
                        nullptr /* aAncestorBrowsingContextToFocus */);
    }
''', r'''      if (!Blur(MOZ_KnownLive(needToClearFocusedElement
                                  ? focusedBrowsingContext.get()
                                  : nullptr),
                commonAncestor, focusMovesToDifferentBC, aAdjustWidget,
                remainActive, actionId, elementToFocus, aBesideTab)) {
        if (aBesideTab && !aBesideTab->Check()) { return Some(actionId); }
        MaybeFixUpFocusWithinState(elementToFocus, mFocusedElement);
        return Some(actionId);
      }
    }

    Focus(newWindow, elementToFocus, aFlags, focusMovesToDifferentBC,
          aFocusChanged, false, aAdjustWidget, actionId, blurredInfo, aBesideTab);
    if (aBesideTab && !aBesideTab->Check()) { return Some(actionId); }
  } else {
    // otherwise, for inactive windows and when the caller cannot steal the
    // focus, update the node in the window, and  raise the window if desired.
    if (allowFrameSwitch && !aBesideTab) {
      AdjustWindowFocus(newBrowsingContext, true, IsWindowVisible(newWindow),
                        actionId, false /* aShouldClearAncestorFocus */,
                        nullptr /* aAncestorBrowsingContextToFocus */);
    }
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''    uint32_t focusMethod =
        aFocusChanged ? aFlags & METHODANDRING_MASK
                      : newWindow->GetFocusMethod() |
                            (aFlags & (FLAG_SHOWRING | FLAG_NOSHOWRING));
    TextInputProcessor::BesideFocusChange(newWindow, elementToFocus);
    newWindow->SetFocusedElement(elementToFocus, focusMethod);
    if (aFocusChanged) {
      if (nsCOMPtr<nsIDocShell> docShell = newWindow->GetDocShell()) {
        RefPtr<PresShell> presShell = docShell->GetPresShell();
        if (presShell && presShell->DidInitialize()) {
          ScrollIntoView(presShell, elementToFocus, aFlags);
        }
      }
    }

    // update the commands even when inactive so that the attributes for that
    // window are up to date.
    if (allowFrameSwitch) {
      newWindow->UpdateCommands(u"focus"_ns);
    }

    if (aFlags & FLAG_RAISE) {
      if (newRootBrowsingContext) {
''', r'''    uint32_t focusMethod =
        aFocusChanged ? aFlags & METHODANDRING_MASK
                      : newWindow->GetFocusMethod() |
                            (aFlags & (FLAG_SHOWRING | FLAG_NOSHOWRING));
    if (aBesideTab) {
      if (!aBesideTab->WillSetFocus(newWindow, elementToFocus)) { return Some(actionId); }
    } else {
      TextInputProcessor::BesideFocusChange(newWindow, elementToFocus);
    }
    newWindow->SetFocusedElement(elementToFocus, focusMethod);
    if (aFocusChanged) {
      if (nsCOMPtr<nsIDocShell> docShell = newWindow->GetDocShell()) {
        RefPtr<PresShell> presShell = docShell->GetPresShell();
        if (presShell && presShell->DidInitialize()) {
          ScrollIntoView(presShell, elementToFocus, aFlags);
          if (aBesideTab && !aBesideTab->Check()) { return Some(actionId); }
        }
      }
    }

    // update the commands even when inactive so that the attributes for that
    // window are up to date.
    if (allowFrameSwitch) {
      newWindow->UpdateCommands(u"focus"_ns);
      if (aBesideTab && !aBesideTab->Check()) { return Some(actionId); }
    }

    if (aFlags & FLAG_RAISE) {
      if (newRootBrowsingContext) {
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''bool nsFocusManager::Blur(BrowsingContext* aBrowsingContextToClear,
                          BrowsingContext* aAncestorBrowsingContextToFocus,
                          bool aIsLeavingDocument, bool aAdjustWidget,
                          bool aRemainActive, uint64_t aActionId,
                          Element* aElementToFocus) {
  if (XRE_IsParentProcess()) {
    return BlurImpl(aBrowsingContextToClear, aAncestorBrowsingContextToFocus,
                    aIsLeavingDocument, aAdjustWidget, aRemainActive,
                    aElementToFocus, aActionId);
''', r'''bool nsFocusManager::Blur(BrowsingContext* aBrowsingContextToClear,
                          BrowsingContext* aAncestorBrowsingContextToFocus,
                          bool aIsLeavingDocument, bool aAdjustWidget,
                          bool aRemainActive, uint64_t aActionId,
                          Element* aElementToFocus, BesideTabTransition* aBesideTab) {
  if (aBesideTab) {
    if (!aBesideTab->Check() || aIsLeavingDocument || aAdjustWidget ||
        aRemainActive || aAncestorBrowsingContextToFocus ||
        aBrowsingContextToClear != aBesideTab->Origin()->OwnerDoc()->GetBrowsingContext() ||
        GetFocusedBrowsingContext() != aBrowsingContextToClear ||
        mFocusedElement != aBesideTab->Origin()) {
      aBesideTab->Abort("focus_changed");
      return false;
    }
    // Same-document local branch cannot reach the ordinary focus IPC paths.
    return BlurImpl(aBrowsingContextToClear, nullptr, false, false, false,
                    aElementToFocus, aActionId, aBesideTab);
  }

  if (XRE_IsParentProcess()) {
    return BlurImpl(aBrowsingContextToClear, aAncestorBrowsingContextToFocus,
                    aIsLeavingDocument, aAdjustWidget, aRemainActive,
                    aElementToFocus, aActionId);
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''bool nsFocusManager::BlurImpl(BrowsingContext* aBrowsingContextToClear,
                              BrowsingContext* aAncestorBrowsingContextToFocus,
                              bool aIsLeavingDocument, bool aAdjustWidget,
                              bool aRemainActive, Element* aElementToFocus,
                              uint64_t aActionId) {
  LOGFOCUS(("<<Blur begin actionid: %" PRIu64 ">>", aActionId));

  // hold a reference to the focused content, which may be null
  RefPtr<Element> element = mFocusedElement;
''', r'''bool nsFocusManager::BlurImpl(BrowsingContext* aBrowsingContextToClear,
                              BrowsingContext* aAncestorBrowsingContextToFocus,
                              bool aIsLeavingDocument, bool aAdjustWidget,
                              bool aRemainActive, Element* aElementToFocus,
                              uint64_t aActionId, BesideTabTransition* aBesideTab) {
  if (aBesideTab && !aBesideTab->Check()) { return false; }
  LOGFOCUS(("<<Blur begin actionid: %" PRIu64 ">>", aActionId));

  // hold a reference to the focused content, which may be null
  RefPtr<Element> element = mFocusedElement;
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  const RefPtr<nsPresContext> focusedPresContext =
      GetActiveBrowsingContext() ? presShell->GetPresContext() : nullptr;
  IMEStateManager::OnChangeFocus(focusedPresContext, nullptr,
                                 GetFocusMoveActionCause(0));

  // IMEStateManager::OnChangeFocus() may commit extant composition and that
  // causes some DOM events so that it may cause moving focus recursively.
  if (XRE_IsContentProcess() &&
''', r'''  const RefPtr<nsPresContext> focusedPresContext =
      GetActiveBrowsingContext() ? presShell->GetPresContext() : nullptr;
  IMEStateManager::OnChangeFocus(focusedPresContext, nullptr,
                                 GetFocusMoveActionCause(0));
  if (aBesideTab && !aBesideTab->Check()) { return false; }

  // IMEStateManager::OnChangeFocus() may commit extant composition and that
  // causes some DOM events so that it may cause moving focus recursively.
  if (XRE_IsContentProcess() &&
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  mFocusedElement = nullptr;
  if (aBrowsingContextToClear) {
    nsPIDOMWindowOuter* windowToClear = aBrowsingContextToClear->GetDOMWindow();
    if (windowToClear) {
      TextInputProcessor::BesideFocusChange(windowToClear, nullptr);
      windowToClear->SetFocusedElement(nullptr);
    }
  }

''', r'''  if (aBesideTab) {
    nsCOMPtr<nsPIDOMWindowOuter> windowToClear = aBrowsingContextToClear
        ? aBrowsingContextToClear->GetDOMWindow() : nullptr;
    // Complete the failable lease/deadline check before changing either half.
    // The strong roots keep this assignment pair free of script or teardown.
    if (!aBesideTab->WillSetFocus(windowToClear, nullptr)) { return false; }
    mFocusedElement = nullptr;
    windowToClear->SetFocusedElement(nullptr);
  } else {
    mFocusedElement = nullptr;
    if (aBrowsingContextToClear) {
      nsPIDOMWindowOuter* windowToClear = aBrowsingContextToClear->GetDOMWindow();
      if (windowToClear) {
        TextInputProcessor::BesideFocusChange(windowToClear, nullptr);
        windowToClear->SetFocusedElement(nullptr);
      }
    }
  }

'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      element->OwnerDoc()->SetPreviouslyFocusedContent(element);
    }
    if (sendBlurEvent) {
      NotifyFocusStateChange(element, aElementToFocus, 0, false, false);
    }

    if (!aRemainActive) {
      bool windowBeingLowered = !aBrowsingContextToClear &&
''', r'''      element->OwnerDoc()->SetPreviouslyFocusedContent(element);
    }
    if (sendBlurEvent) {
      NotifyFocusStateChange(element, aElementToFocus, 0, false, false);
      if (aBesideTab && !aBesideTab->Check()) { return false; }
    }

    if (!aRemainActive) {
      bool windowBeingLowered = !aBrowsingContextToClear &&
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''    // window, then this was a blur caused by the active window being lowered,
    // so there is no need to update the commands
    if (GetActiveBrowsingContext()) {
      window->UpdateCommands(u"focus"_ns);
    }

    RefPtr<Document> doc = element->GetComposedDoc();
    SendFocusOrBlurEvent(eBlur, presShell, doc, element, false, false,
                         aElementToFocus);
  }

  // if we are leaving the document or the window was lowered, make the caret
  // invisible.
  if (aIsLeavingDocument || !GetActiveBrowsingContext()) {
    SetCaretVisible(presShell, false, nullptr);
  }

  RefPtr<AccessibleCaretEventHub> eventHub =
      presShell->GetAccessibleCaretEventHub();
  if (eventHub) {
    eventHub->NotifyBlur(aIsLeavingDocument || !GetActiveBrowsingContext());
  }

  // at this point, it is expected that this window will be still be
  // focused, but the focused element will be null, as it was cleared before
''', r'''    // window, then this was a blur caused by the active window being lowered,
    // so there is no need to update the commands
    if (GetActiveBrowsingContext()) {
      window->UpdateCommands(u"focus"_ns);
      if (aBesideTab && !aBesideTab->Check()) { return false; }
    }

    RefPtr<Document> doc = element->GetComposedDoc();
    SendFocusOrBlurEvent(eBlur, presShell, doc, element, false, false,
                         aElementToFocus);
    if (aBesideTab && !aBesideTab->Check()) { return false; }
  }

  // if we are leaving the document or the window was lowered, make the caret
  // invisible.
  if (aIsLeavingDocument || !GetActiveBrowsingContext()) {
    SetCaretVisible(presShell, false, nullptr);
    if (aBesideTab && !aBesideTab->Check()) { return false; }
  }

  RefPtr<AccessibleCaretEventHub> eventHub =
      presShell->GetAccessibleCaretEventHub();
  if (eventHub) {
    eventHub->NotifyBlur(aIsLeavingDocument || !GetActiveBrowsingContext());
    if (aBesideTab && !aBesideTab->Check()) { return false; }
  }

  // at this point, it is expected that this window will be still be
  // focused, but the focused element will be null, as it was cleared before
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''
    RefPtr<Document> doc = window->GetExtantDoc();
    if (doc) {
      SendFocusOrBlurEvent(eBlur, presShell, doc, doc, false);
    }
    if (!GetFocusedBrowsingContext()) {
      RefPtr innerWindow =
          nsGlobalWindowInner::Cast(window->GetCurrentInnerWindow());
      SendFocusOrBlurEvent(eBlur, presShell, doc, innerWindow, false);
    }

    // check if a different window was focused
    result = (!GetFocusedBrowsingContext() && GetActiveBrowsingContext());
''', r'''
    RefPtr<Document> doc = window->GetExtantDoc();
    if (doc) {
      SendFocusOrBlurEvent(eBlur, presShell, doc, doc, false);
      if (aBesideTab && !aBesideTab->Check()) { return false; }
    }
    if (!GetFocusedBrowsingContext()) {
      RefPtr innerWindow =
          nsGlobalWindowInner::Cast(window->GetCurrentInnerWindow());
      SendFocusOrBlurEvent(eBlur, presShell, doc, innerWindow, false);
      if (aBesideTab && !aBesideTab->Check()) { return false; }
    }

    // check if a different window was focused
    result = (!GetFocusedBrowsingContext() && GetActiveBrowsingContext());
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''void nsFocusManager::Focus(
    nsPIDOMWindowOuter* aWindow, Element* aElement, uint32_t aFlags,
    bool aIsNewDocument, bool aFocusChanged, bool aWindowRaised,
    bool aAdjustWidget, uint64_t aActionId,
    const Maybe<BlurredElementInfo>& aBlurredElementInfo) {
  LOGFOCUS(("<<Focus begin actionid: %" PRIu64 ">>", aActionId));

  if (!aWindow) {
    return;
''', r'''void nsFocusManager::Focus(
    nsPIDOMWindowOuter* aWindow, Element* aElement, uint32_t aFlags,
    bool aIsNewDocument, bool aFocusChanged, bool aWindowRaised,
    bool aAdjustWidget, uint64_t aActionId,
    const Maybe<BlurredElementInfo>& aBlurredElementInfo, BesideTabTransition* aBesideTab) {
  if (aBesideTab && (!aBesideTab->Check() || aIsNewDocument ||
      aWindowRaised || aAdjustWidget ||
      aWindow != aBesideTab->Origin()->OwnerDoc()->GetWindow())) {
    aBesideTab->Abort("focus_changed");
    return;
  }

  LOGFOCUS(("<<Focus begin actionid: %" PRIu64 ">>", aActionId));

  if (!aWindow) {
    return;
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''    // if the window isn't visible, for instance because it is a hidden tab,
    // update the current focus and scroll it into view but don't do anything
    // else
    if (aElement) {
      TextInputProcessor::BesideFocusChange(aWindow, aElement);
      aWindow->SetFocusedElement(aElement, focusMethod);
      if (aFocusChanged) {
        ScrollIntoView(presShell, aElement, aFlags);
      }
    }
    return;
  }
''', r'''    // if the window isn't visible, for instance because it is a hidden tab,
    // update the current focus and scroll it into view but don't do anything
    // else
    if (aElement) {
      if (aBesideTab) {
        if (!aBesideTab->WillSetFocus(aWindow, aElement)) { return; }
      } else {
        TextInputProcessor::BesideFocusChange(aWindow, aElement);
      }
      aWindow->SetFocusedElement(aElement, focusMethod);
      if (aFocusChanged) {
        ScrollIntoView(presShell, aElement, aFlags);
        if (aBesideTab && !aBesideTab->Check()) { return; }
      }
    }
    return;
  }
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  }

  // indicate that the window has taken focus.
  if (aWindow->TakeFocus(true, focusMethod)) {
    aIsNewDocument = true;
  }

  SetFocusedWindowInternal(aWindow, aActionId);

  if (aAdjustWidget && !sTestMode) {
    if (nsCOMPtr<nsIWidget> widget = presShell->GetRootWidget()) {
      widget->SetFocus(nsIWidget::Raise::No, aFlags & FLAG_NONSYSTEMCALLER
''', r'''  }

  // indicate that the window has taken focus.
  if (aWindow->TakeFocus(true, focusMethod)) {
    if (aBesideTab) {
      aBesideTab->Abort("focus_changed");
      return;
    }
    aIsNewDocument = true;
  }

  if (aBesideTab && !aBesideTab->Check()) { return; }
  if (!aBesideTab) { SetFocusedWindowInternal(aWindow, aActionId); }

  if (aAdjustWidget && !sTestMode) {
    if (nsCOMPtr<nsIWidget> widget = presShell->GetRootWidget()) {
      widget->SetFocus(nsIWidget::Raise::No, aFlags & FLAG_NONSYSTEMCALLER
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''                (!aElement && doc->IsInDesignMode()))) {
      RefPtr<nsPresContext> presContext = presShell->GetPresContext();
      IMEStateManager::OnChangeFocus(presContext, nullptr,
                                     GetFocusMoveActionCause(aFlags));
      // IMEStateManager::OnChangeFocus() may commit extant composition and that
      // causes some DOM events so that it may cause moving focus recursively.
      if (XRE_IsContentProcess() &&
          ActionIdComparableAndLower(
''', r'''                (!aElement && doc->IsInDesignMode()))) {
      RefPtr<nsPresContext> presContext = presShell->GetPresContext();
      IMEStateManager::OnChangeFocus(presContext, nullptr,
                                     GetFocusMoveActionCause(aFlags));
      if (aBesideTab && !aBesideTab->Check()) { return; }
      // IMEStateManager::OnChangeFocus() may commit extant composition and that
      // causes some DOM events so that it may cause moving focus recursively.
      if (XRE_IsContentProcess() &&
          ActionIdComparableAndLower(
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      }
    }
    if (doc && !focusInOtherContentProcess) {
      SendFocusOrBlurEvent(eFocus, presShell, doc, doc, aWindowRaised);
    }
    if (GetFocusedBrowsingContext() == aWindow->GetBrowsingContext() &&
        !mFocusedElement && !focusInOtherContentProcess) {
      RefPtr innerWindow =
          nsGlobalWindowInner::Cast(aWindow->GetCurrentInnerWindow());
      SendFocusOrBlurEvent(eFocus, presShell, doc, innerWindow, aWindowRaised);
    }
  }

  const RefPtr<Element> elementToFocus = [&]() -> Element* {
''', r'''      }
    }
    if (doc && !focusInOtherContentProcess) {
      SendFocusOrBlurEvent(eFocus, presShell, doc, doc, aWindowRaised);
      if (aBesideTab && !aBesideTab->Check()) { return; }
    }
    if (GetFocusedBrowsingContext() == aWindow->GetBrowsingContext() &&
        !mFocusedElement && !focusInOtherContentProcess) {
      RefPtr innerWindow =
          nsGlobalWindowInner::Cast(aWindow->GetCurrentInnerWindow());
      SendFocusOrBlurEvent(eFocus, presShell, doc, innerWindow, aWindowRaised);
      if (aBesideTab && !aBesideTab->Check()) { return; }
    }
  }

  const RefPtr<Element> elementToFocus = [&]() -> Element* {
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  }

  if (elementToFocus && !mFocusedElement &&
      GetFocusedBrowsingContext() == aWindow->GetBrowsingContext()) {
    mFocusedElement = elementToFocus;

    nsIContent* focusedNode = aWindow->GetFocusedElement();
    const bool sendFocusEvent = elementToFocus->IsInComposedDoc() &&
''', r'''  }

  if (elementToFocus && !mFocusedElement &&
      GetFocusedBrowsingContext() == aWindow->GetBrowsingContext()) {
    if (aBesideTab && !aBesideTab->Check()) { return; }
    if (!aBesideTab) { mFocusedElement = elementToFocus; }

    nsIContent* focusedNode = aWindow->GetFocusedElement();
    const bool sendFocusEvent = elementToFocus->IsInComposedDoc() &&
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''    const bool shouldShowFocusRing =
        sendFocusEvent &&
        ShouldMatchFocusVisible(aWindow, *elementToFocus, aFlags);

    TextInputProcessor::BesideFocusChange(aWindow, elementToFocus);
    aWindow->SetFocusedElement(elementToFocus, focusMethod, false);

    const RefPtr<nsPresContext> presContext = presShell->GetPresContext();
    if (sendFocusEvent) {
      NotifyFocusStateChange(elementToFocus, nullptr, aFlags,
                             /* aGettingFocus = */ true, shouldShowFocusRing);

      // If this is a remote browser, focus its widget and activate remote
      // content.  Note that we might no longer be in the same document,
      // due to the events we fired above when aIsNewDocument.
''', r'''    const bool shouldShowFocusRing =
        sendFocusEvent &&
        ShouldMatchFocusVisible(aWindow, *elementToFocus, aFlags);

    if (aBesideTab) {
      nsCOMPtr<nsPIDOMWindowOuter> windowToFocus = aWindow;
      // All preparation precedes this one-shot approval. No failable check or
      // script may separate the manager/window assignments after it succeeds.
      if (!aBesideTab->WillSetFocus(windowToFocus, elementToFocus)) { return; }
      mFocusedElement = elementToFocus;
      windowToFocus->SetFocusedElement(elementToFocus, focusMethod, false);
    } else {
      TextInputProcessor::BesideFocusChange(aWindow, elementToFocus);
      aWindow->SetFocusedElement(elementToFocus, focusMethod, false);
    }

    const RefPtr<nsPresContext> presContext = presShell->GetPresContext();
    if (sendFocusEvent) {
      NotifyFocusStateChange(elementToFocus, nullptr, aFlags,
                             /* aGettingFocus = */ true, shouldShowFocusRing);
      if (aBesideTab && !aBesideTab->Check()) { return; }

      // If this is a remote browser, focus its widget and activate remote
      // content.  Note that we might no longer be in the same document,
      // due to the events we fired above when aIsNewDocument.
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      }

      IMEStateManager::OnChangeFocus(presContext, elementToFocus,
                                     GetFocusMoveActionCause(aFlags));
      // IMEStateManager::OnChangeFocus() may commit extant composition and that
      // causes some DOM events so that it may cause moving focus recursively.
      if (XRE_IsContentProcess() &&
          ActionIdComparableAndLower(
''', r'''      }

      IMEStateManager::OnChangeFocus(presContext, elementToFocus,
                                     GetFocusMoveActionCause(aFlags));
      if (aBesideTab && !aBesideTab->Check()) { return; }
      // IMEStateManager::OnChangeFocus() may commit extant composition and that
      // causes some DOM events so that it may cause moving focus recursively.
      if (XRE_IsContentProcess() &&
          ActionIdComparableAndLower(
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      // commands
      // XXXndeakin P2 someone could adjust the focus during the update
      if (!aWindowRaised) {
        aWindow->UpdateCommands(u"focus"_ns);
      }

      // If the focused element changed, scroll it into view
      if (aFocusChanged) {
        ScrollIntoView(presShell, elementToFocus, aFlags);
      }

      if (!focusInOtherContentProcess) {
        RefPtr<Document> composedDocument = elementToFocus->GetComposedDoc();
''', r'''      // commands
      // XXXndeakin P2 someone could adjust the focus during the update
      if (!aWindowRaised) {
        aWindow->UpdateCommands(u"focus"_ns);
        if (aBesideTab && !aBesideTab->Check()) { return; }
      }

      // If the focused element changed, scroll it into view
      if (aFocusChanged) {
        ScrollIntoView(presShell, elementToFocus, aFlags);
        if (aBesideTab && !aBesideTab->Check()) { return; }
      }

      if (!focusInOtherContentProcess) {
        RefPtr<Document> composedDocument = elementToFocus->GetComposedDoc();
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''            aBlurredElementInfo ? aBlurredElementInfo->mElement.get() : nullptr;
        SendFocusOrBlurEvent(eFocus, presShell, composedDocument,
                             elementToFocus, aWindowRaised, isRefocus,
                             relatedTargetElement);
      }
    } else {
      // We should notify IMEStateManager of actual focused element even if it
      // won't get focus event because the other IMEStateManager users do not
      // want to depend on this check, but IMEStateManager wants to verify
      // passed focused element for avoidng to overrride nested calls.
      IMEStateManager::OnChangeFocus(presContext, elementToFocus,
                                     GetFocusMoveActionCause(aFlags));
      // IMEStateManager::OnChangeFocus() may commit extant composition and that
      // causes some DOM events so that it may cause moving focus recursively.
      if (XRE_IsContentProcess() &&
          ActionIdComparableAndLower(
''', r'''            aBlurredElementInfo ? aBlurredElementInfo->mElement.get() : nullptr;
        SendFocusOrBlurEvent(eFocus, presShell, composedDocument,
                             elementToFocus, aWindowRaised, isRefocus,
                             relatedTargetElement);
        if (aBesideTab && !aBesideTab->Check()) { return; }
      }
    } else {
      // We should notify IMEStateManager of actual focused element even if it
      // won't get focus event because the other IMEStateManager users do not
      // want to depend on this check, but IMEStateManager wants to verify
      // passed focused element for avoidng to overrride nested calls.
      IMEStateManager::OnChangeFocus(presContext, elementToFocus,
                                     GetFocusMoveActionCause(aFlags));
      if (aBesideTab && !aBesideTab->Check()) { return; }
      // IMEStateManager::OnChangeFocus() may commit extant composition and that
      // causes some DOM events so that it may cause moving focus recursively.
      if (XRE_IsContentProcess() &&
          ActionIdComparableAndLower(
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''        return;
      }
      if (!aWindowRaised) {
        aWindow->UpdateCommands(u"focus"_ns);
      }
      if (aFocusChanged) {
        // If the focused element changed, scroll it into view
        ScrollIntoView(presShell, elementToFocus, aFlags);
      }
    }
  } else {
    // We only need this on this branch, on the branch above
    // NotifyFocusStateChange takes care of it.
    MaybeFixUpFocusWithinState(elementToFocus, mFocusedElement);
    if (!mFocusedElement && mFocusedWindow == aWindow) {
      // When there is no focused element, IMEStateManager needs to adjust IME
      // enabled state with the document.
      RefPtr<nsPresContext> presContext = presShell->GetPresContext();
      IMEStateManager::OnChangeFocus(presContext, nullptr,
                                     GetFocusMoveActionCause(aFlags));
      // IMEStateManager::OnChangeFocus() may commit extant composition and that
      // causes some DOM events so that it may cause moving focus recursively.
      if (XRE_IsContentProcess() &&
          ActionIdComparableAndLower(
''', r'''        return;
      }
      if (!aWindowRaised) {
        aWindow->UpdateCommands(u"focus"_ns);
        if (aBesideTab && !aBesideTab->Check()) { return; }
      }
      if (aFocusChanged) {
        // If the focused element changed, scroll it into view
        ScrollIntoView(presShell, elementToFocus, aFlags);
        if (aBesideTab && !aBesideTab->Check()) { return; }
      }
    }
  } else {
    // We only need this on this branch, on the branch above
    // NotifyFocusStateChange takes care of it.
    MaybeFixUpFocusWithinState(elementToFocus, mFocusedElement);
    if (aBesideTab && !aBesideTab->Check()) { return; }
    if (!mFocusedElement && mFocusedWindow == aWindow) {
      // When there is no focused element, IMEStateManager needs to adjust IME
      // enabled state with the document.
      RefPtr<nsPresContext> presContext = presShell->GetPresContext();
      IMEStateManager::OnChangeFocus(presContext, nullptr,
                                     GetFocusMoveActionCause(aFlags));
      if (aBesideTab && !aBesideTab->Check()) { return; }
      // IMEStateManager::OnChangeFocus() may commit extant composition and that
      // causes some DOM events so that it may cause moving focus recursively.
      if (XRE_IsContentProcess() &&
          ActionIdComparableAndLower(
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''    }

    if (!aWindowRaised) {
      aWindow->UpdateCommands(u"focus"_ns);
    }
  }

  // update the caret visibility and position to match the newly focused
''', r'''    }

    if (!aWindowRaised) {
      aWindow->UpdateCommands(u"focus"_ns);
      if (aBesideTab && !aBesideTab->Check()) { return; }
    }
  }

  // update the caret visibility and position to match the newly focused
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  if (mFocusedElement == elementToFocus) {
    RefPtr<Element> focusedElement = mFocusedElement;
    UpdateCaret(aFocusChanged && !(aFlags & FLAG_BYMOUSE), aIsNewDocument,
                focusedElement);
  }
}

class FocusBlurEvent : public Runnable {
''', r'''  if (mFocusedElement == elementToFocus) {
    RefPtr<Element> focusedElement = mFocusedElement;
    UpdateCaret(aFocusChanged && !(aFlags & FLAG_BYMOUSE), aIsNewDocument,
                focusedElement);
    if (aBesideTab && !aBesideTab->Check()) { return; }
  }
}

class FocusBlurEvent : public Runnable {
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''}

nsresult nsFocusManager::DetermineElementToMoveFocus(
    nsPIDOMWindowOuter* aWindow, nsIContent* aStartContent, int32_t aType,
    bool aNoParentTraversal, bool aNavigateByKey, nsIContent** aNextContent) {
  *aNextContent = nullptr;

  // This is used for document navigation only. It will be set to true if we
  // start navigating from a starting point. If this starting point is near the
  // end of the document (for example, an element on a statusbar), and there
''', r'''}

nsresult nsFocusManager::DetermineElementToMoveFocus(
    nsPIDOMWindowOuter* aWindow, nsIContent* aStartContent, int32_t aType,
    bool aNoParentTraversal, bool aNavigateByKey, nsIContent** aNextContent, BesideTabTransition* aBesideTab) {
  *aNextContent = nullptr;
  if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }

  // This is used for document navigation only. It will be set to true if we
  // start navigating from a starting point. If this starting point is near the
  // end of the document (for example, an element on a statusbar), and there
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      startContent = rootElement;
    }
    return GetNextTabbableContent(presShell, startContent, nullptr,
                                  startContent, true, 1, false, false,
                                  aNavigateByKey, false, aNextContent);
  }
  if (aType == MOVEFOCUS_LAST) {
    if (!aStartContent) {
      startContent = rootElement;
    }
    return GetNextTabbableContent(presShell, startContent, nullptr,
                                  startContent, false, 0, false, false,
                                  aNavigateByKey, false, aNextContent);
  }

  bool forward = (aType == MOVEFOCUS_FORWARD || aType == MOVEFOCUS_FORWARDDOC ||
                  aType == MOVEFOCUS_CARET);
''', r'''      startContent = rootElement;
    }
    return GetNextTabbableContent(presShell, startContent, nullptr,
                                  startContent, true, 1, false, false,
                                  aNavigateByKey, false, aNextContent, aBesideTab);
  }
  if (aType == MOVEFOCUS_LAST) {
    if (!aStartContent) {
      startContent = rootElement;
    }
    return GetNextTabbableContent(presShell, startContent, nullptr,
                                  startContent, false, 0, false, false,
                                  aNavigateByKey, false, aNextContent, aBesideTab);
  }

  bool forward = (aType == MOVEFOCUS_FORWARD || aType == MOVEFOCUS_FORWARDDOC ||
                  aType == MOVEFOCUS_CARET);
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''          MOZ_KnownLive(skipOriginalContentCheck ? nullptr
                                                 : originalStartContent.get()),
          startContent, forward, tabIndex, ignoreTabIndex,
          forDocumentNavigation, aNavigateByKey, false,
          getter_AddRefs(nextFocus));
      NS_ENSURE_SUCCESS(rv, rv);
      if (rv == NS_SUCCESS_DOM_NO_OPERATION) {
        // Navigation was redirected to a child process, so just return.
        return NS_OK;
      }

      // found a content node to focus.
      if (nextFocus) {
        if (startingFromDescendantOfFocusedContent && tabIndex >= 0 &&
            ignoreTabIndex &&
''', r'''          MOZ_KnownLive(skipOriginalContentCheck ? nullptr
                                                 : originalStartContent.get()),
          startContent, forward, tabIndex, ignoreTabIndex,
          forDocumentNavigation, aNavigateByKey, false,
          getter_AddRefs(nextFocus), aBesideTab);
      NS_ENSURE_SUCCESS(rv, rv);
      if (rv == NS_SUCCESS_DOM_NO_OPERATION) {
        // Navigation was redirected to a child process, so just return.
        return NS_OK;
      }

      if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }
      // found a content node to focus.
      if (nextFocus) {
        if (startingFromDescendantOfFocusedContent && tabIndex >= 0 &&
            ignoreTabIndex &&
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''        }
        return NS_OK;
      }

      if (popupFrame && !forDocumentNavigation) {
        // in a popup, so start again from the beginning of the popup. However,
        // if we already started at the beginning, then there isn't anything to
        // focus, so just return
''', r'''        }
        return NS_OK;
      }

      if (aBesideTab) {
        aBesideTab->Abort("tab_boundary");
        return NS_ERROR_ABORT;
      }
      if (popupFrame && !forDocumentNavigation) {
        // in a popup, so start again from the beginning of the popup. However,
        // if we already started at the beginning, then there isn't anything to
        // focus, so just return
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''        return NS_OK;
      }
    }

    doNavigation = true;
    skipOriginalContentCheck = forDocumentNavigation;
    ignoreTabIndex = false;

''', r'''        return NS_OK;
      }
    }

    if (aBesideTab) {
      // Before popup/document wrap, parent traversal or SendMoveFocus.
      aBesideTab->Abort("tab_boundary");
      return NS_ERROR_ABORT;
    }
    doNavigation = true;
    skipOriginalContentCheck = forDocumentNavigation;
    ignoreTabIndex = false;

'''),
    Edit('dom/base/nsFocusManager.cpp', r'''nsIContent* nsFocusManager::GetNextTabbableContentInScope(
    nsIContent* aOwner, nsIContent* aStartContent,
    nsIContent* aOriginalStartContent, bool aForward, int32_t aCurrentTabIndex,
    bool aIgnoreTabIndex, bool aForDocumentNavigation, bool aNavigateByKey,
    bool aSkipOwner, bool aReachedToEndForDocumentNavigation) {
  MOZ_ASSERT(aOwner, "aOwner must not be null");
  MOZ_ASSERT(IsScopeOwner(aOwner),
             "Scope owner should be host, slot or popover invoker set");

''', r'''nsIContent* nsFocusManager::GetNextTabbableContentInScope(
    nsIContent* aOwner, nsIContent* aStartContent,
    nsIContent* aOriginalStartContent, bool aForward, int32_t aCurrentTabIndex,
    bool aIgnoreTabIndex, bool aForDocumentNavigation, bool aNavigateByKey,
    bool aSkipOwner, bool aReachedToEndForDocumentNavigation, BesideTabTransition* aBesideTab) {
  if (aBesideTab && !aBesideTab->CheckContent(aOwner)) { return nullptr; }
  MOZ_ASSERT(aOwner, "aOwner must not be null");
  MOZ_ASSERT(IsScopeOwner(aOwner),
             "Scope owner should be host, slot or popover invoker set");

'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      aStartContent->IsInNativeAnonymousSubtree()
          ? aStartContent->FindFirstNonChromeOnlyAccessContent()
          : nullptr;
  while (true) {
    // Iterate tab index to find corresponding contents in scope

    while (true) {
      // Iterate remaining contents in scope to find next content to focus

      // Get next content
      aForward ? contentTraversal.Next() : contentTraversal.Prev();
''', r'''      aStartContent->IsInNativeAnonymousSubtree()
          ? aStartContent->FindFirstNonChromeOnlyAccessContent()
          : nullptr;
  while (true) {
    if (aBesideTab && !aBesideTab->Check()) { return nullptr; }
    // Iterate tab index to find corresponding contents in scope

    while (true) {
    if (aBesideTab && !aBesideTab->Check()) { return nullptr; }
      // Iterate remaining contents in scope to find next content to focus

      // Get next content
      aForward ? contentTraversal.Next() : contentTraversal.Prev();
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''        if (TryToMoveFocusToSubDocument(iterContent, aOriginalStartContent,
                                        aForward, aForDocumentNavigation,
                                        aNavigateByKey,
                                        aReachedToEndForDocumentNavigation,
                                        getter_AddRefs(elementInFrame))) {
          return elementInFrame;
        }

        // Found content to focus
        return iterContent;
      }

''', r'''        if (TryToMoveFocusToSubDocument(iterContent, aOriginalStartContent,
                                        aForward, aForDocumentNavigation,
                                        aNavigateByKey,
                                        aReachedToEndForDocumentNavigation,
                                        getter_AddRefs(elementInFrame), aBesideTab)) {
          return elementInFrame;
        }

        if (aBesideTab && !aBesideTab->Check()) { return nullptr; }
        // Found content to focus
        return iterContent;
      }

'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      nsIContent* contentToFocus = GetNextTabbableContentInScope(
          iterContent, iterContent, aOriginalStartContent, aForward,
          aForward ? 1 : 0, aIgnoreTabIndex, aForDocumentNavigation,
          aNavigateByKey, false /* aSkipOwner */,
          aReachedToEndForDocumentNavigation);
      if (contentToFocus) {
        return contentToFocus;
      }
    };
''', r'''      nsIContent* contentToFocus = GetNextTabbableContentInScope(
          iterContent, iterContent, aOriginalStartContent, aForward,
          aForward ? 1 : 0, aIgnoreTabIndex, aForDocumentNavigation,
          aNavigateByKey, false /* aSkipOwner */,
          aReachedToEndForDocumentNavigation, aBesideTab);
      if (aBesideTab && !aBesideTab->Check()) { return nullptr; }
      if (contentToFocus) {
        return contentToFocus;
      }
    };
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''nsIContent* nsFocusManager::GetNextTabbableContentInAncestorScopes(
    nsIContent* aStartOwner, nsCOMPtr<nsIContent>& aStartContent /* inout */,
    nsIContent* aOriginalStartContent, bool aForward, int32_t* aCurrentTabIndex,
    bool* aIgnoreTabIndex, bool aForDocumentNavigation, bool aNavigateByKey,
    bool aReachedToEndForDocumentNavigation) {
  MOZ_ASSERT(aStartOwner == FindScopeOwner(aStartContent),
             "aStartOwner should be the scope owner of aStartContent");
  MOZ_ASSERT(IsScopeOwner(aStartOwner),
             "scope owner should be host, slot, or popover");

  nsCOMPtr<nsIContent> owner = aStartOwner;
  nsCOMPtr<nsIContent> startContent = aStartContent;
  while (IsScopeOwner(owner)) {
    int32_t tabIndex = 0;
    if (IsScopeOwner(startContent)) {
      tabIndex = ScopeOwnerTabIndexValue(startContent);
    } else if (nsIFrame* frame = startContent->GetPrimaryFrame()) {
''', r'''nsIContent* nsFocusManager::GetNextTabbableContentInAncestorScopes(
    nsIContent* aStartOwner, nsCOMPtr<nsIContent>& aStartContent /* inout */,
    nsIContent* aOriginalStartContent, bool aForward, int32_t* aCurrentTabIndex,
    bool* aIgnoreTabIndex, bool aForDocumentNavigation, bool aNavigateByKey,
    bool aReachedToEndForDocumentNavigation, BesideTabTransition* aBesideTab) {
  if (aBesideTab && !aBesideTab->CheckContent(aStartOwner)) { return nullptr; }
  MOZ_ASSERT(aStartOwner == FindScopeOwner(aStartContent),
             "aStartOwner should be the scope owner of aStartContent");
  MOZ_ASSERT(IsScopeOwner(aStartOwner),
             "scope owner should be host, slot, or popover");

  nsCOMPtr<nsIContent> owner = aStartOwner;
  nsCOMPtr<nsIContent> startContent = aStartContent;
  while (IsScopeOwner(owner)) {
    if (aBesideTab && !aBesideTab->Check()) { return nullptr; }
    int32_t tabIndex = 0;
    if (IsScopeOwner(startContent)) {
      tabIndex = ScopeOwnerTabIndexValue(startContent);
    } else if (nsIFrame* frame = startContent->GetPrimaryFrame()) {
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''    }
    nsIContent* contentToFocus = GetNextTabbableContentInScope(
        owner, startContent, aOriginalStartContent, aForward, tabIndex,
        tabIndex < 0, aForDocumentNavigation, aNavigateByKey,
        false /* aSkipOwner */, aReachedToEndForDocumentNavigation);
    if (contentToFocus && contentToFocus != aStartContent) {
      return contentToFocus;
    }

''', r'''    }
    nsIContent* contentToFocus = GetNextTabbableContentInScope(
        owner, startContent, aOriginalStartContent, aForward, tabIndex,
        tabIndex < 0, aForDocumentNavigation, aNavigateByKey,
        false /* aSkipOwner */, aReachedToEndForDocumentNavigation, aBesideTab);
    if (aBesideTab && !aBesideTab->Check()) { return nullptr; }
    if (contentToFocus && contentToFocus != aStartContent) {
      return contentToFocus;
    }

'''),
    Edit('dom/base/nsFocusManager.cpp', r'''
static Maybe<nsresult> MaybeDelegateToRemoteFrame(nsIContent* aContent,
                                                  bool aNavigateByKey,
                                                  bool aForward,
                                                  bool aForDocumentNavigation) {
  // If this is a remote child browser, call NavigateByKey to have
  // the child process continue the navigation. Return a special error
  // code to have the caller return early. If the child ends up not
  // being focusable in some way, the child process will call back
  // into document navigation again by calling MoveFocus.
  if (BrowserParent* remote = BrowserParent::GetFrom(aContent)) {
    if (aNavigateByKey) {
      remote->NavigateByKey(aForward, aForDocumentNavigation);
      return Some(NS_SUCCESS_DOM_NO_OPERATION);
    }
''', r'''
static Maybe<nsresult> MaybeDelegateToRemoteFrame(nsIContent* aContent,
                                                  bool aNavigateByKey,
                                                  bool aForward,
                                                  bool aForDocumentNavigation,
                                                  BesideTabTransition* aBesideTab) {
  // If this is a remote child browser, call NavigateByKey to have
  // the child process continue the navigation. Return a special error
  // code to have the caller return early. If the child ends up not
  // being focusable in some way, the child process will call back
  // into document navigation again by calling MoveFocus.
  if (BrowserParent* remote = BrowserParent::GetFrom(aContent)) {
    if (aBesideTab) {
      aBesideTab->Abort("tab_boundary");
      return Some(NS_ERROR_ABORT);
    }
    if (aNavigateByKey) {
      remote->NavigateByKey(aForward, aForDocumentNavigation);
      return Some(NS_SUCCESS_DOM_NO_OPERATION);
    }
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  }

  // Same as above but for out-of-process iframes
  if (auto* bbc = BrowserBridgeChild::GetFrom(aContent)) {
    if (aNavigateByKey) {
      bbc->NavigateByKey(aForward, aForDocumentNavigation);
      return Some(NS_SUCCESS_DOM_NO_OPERATION);
    }
''', r'''  }

  // Same as above but for out-of-process iframes
  if (auto* bbc = BrowserBridgeChild::GetFrom(aContent)) {
    if (aBesideTab) {
      aBesideTab->Abort("tab_boundary");
      return Some(NS_ERROR_ABORT);
    }
    if (aNavigateByKey) {
      bbc->NavigateByKey(aForward, aForDocumentNavigation);
      return Some(NS_SUCCESS_DOM_NO_OPERATION);
    }
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''    PresShell* aPresShell, nsIContent* aRootContent,
    nsIContent* aOriginalStartContent, nsIContent* aStartContent, bool aForward,
    int32_t aCurrentTabIndex, bool aIgnoreTabIndex, bool aForDocumentNavigation,
    bool aNavigateByKey, bool aReachedToEndForDocumentNavigation,
    nsIContent** aResultContent) {
  *aResultContent = nullptr;

  if (!aStartContent) {
    return NS_OK;
''', r'''    PresShell* aPresShell, nsIContent* aRootContent,
    nsIContent* aOriginalStartContent, nsIContent* aStartContent, bool aForward,
    int32_t aCurrentTabIndex, bool aIgnoreTabIndex, bool aForDocumentNavigation,
    bool aNavigateByKey, bool aReachedToEndForDocumentNavigation,
    nsIContent** aResultContent, BesideTabTransition* aBesideTab) {
  if (aBesideTab && !aBesideTab->CheckContent(aStartContent)) { return NS_ERROR_ABORT; }
  *aResultContent = nullptr;

  if (!aStartContent) {
    return NS_OK;
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''    // If startContent is a scope owner, search in scope owned by startContent
    nsIContent* contentToFocus = GetNextTabbableContentInScope(
        startContent, startContent, aOriginalStartContent, aForward, 1,
        aIgnoreTabIndex, aForDocumentNavigation, aNavigateByKey,
        true /* aSkipOwner */, aReachedToEndForDocumentNavigation);
    if (contentToFocus) {
      if (auto rv =
              MaybeDelegateToRemoteFrame(contentToFocus, aNavigateByKey,
                                         aForward, aForDocumentNavigation)) {
        return *rv;
      }
      NS_ADDREF(*aResultContent = contentToFocus);
      return NS_OK;
''', r'''    // If startContent is a scope owner, search in scope owned by startContent
    nsIContent* contentToFocus = GetNextTabbableContentInScope(
        startContent, startContent, aOriginalStartContent, aForward, 1,
        aIgnoreTabIndex, aForDocumentNavigation, aNavigateByKey,
        true /* aSkipOwner */, aReachedToEndForDocumentNavigation, aBesideTab);
    if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }
    if (contentToFocus) {
      if (auto rv =
              MaybeDelegateToRemoteFrame(contentToFocus, aNavigateByKey,
                                         aForward, aForDocumentNavigation, aBesideTab)) {
        return *rv;
      }
      NS_ADDREF(*aResultContent = contentToFocus);
      return NS_OK;
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  if (nsCOMPtr<nsIContent> owner = FindScopeOwner(startContent)) {
    nsIContent* contentToFocus = GetNextTabbableContentInAncestorScopes(
        owner, startContent /* inout */, aOriginalStartContent, aForward,
        &aCurrentTabIndex, &aIgnoreTabIndex, aForDocumentNavigation,
        aNavigateByKey, aReachedToEndForDocumentNavigation);
    if (contentToFocus) {
      if (auto rv =
              MaybeDelegateToRemoteFrame(contentToFocus, aNavigateByKey,
                                         aForward, aForDocumentNavigation)) {
        return *rv;
      }
      NS_ADDREF(*aResultContent = contentToFocus);
      return NS_OK;
''', r'''  if (nsCOMPtr<nsIContent> owner = FindScopeOwner(startContent)) {
    nsIContent* contentToFocus = GetNextTabbableContentInAncestorScopes(
        owner, startContent /* inout */, aOriginalStartContent, aForward,
        &aCurrentTabIndex, &aIgnoreTabIndex, aForDocumentNavigation,
        aNavigateByKey, aReachedToEndForDocumentNavigation, aBesideTab);
    if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }
    if (contentToFocus) {
      if (auto rv =
              MaybeDelegateToRemoteFrame(contentToFocus, aNavigateByKey,
                                         aForward, aForDocumentNavigation, aBesideTab)) {
        return *rv;
      }
      NS_ADDREF(*aResultContent = contentToFocus);
      return NS_OK;
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''  nsCOMPtr<nsIContent> iterStartContent = startContent;
  nsIContent* topLevelScopeStartContent = startContent;
  // Iterate tab index to find corresponding contents
  while (true) {
    nsIFrame* frame = iterStartContent->GetPrimaryFrame();
    // if there is no frame, look for another content node that has a frame
    while (!frame) {
      // if the root content doesn't have a frame, just return
''', r'''  nsCOMPtr<nsIContent> iterStartContent = startContent;
  nsIContent* topLevelScopeStartContent = startContent;
  // Iterate tab index to find corresponding contents
  while (true) {
    if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }
    nsIFrame* frame = iterStartContent->GetPrimaryFrame();
    // if there is no frame, look for another content node that has a frame
    while (!frame) {
      // if the root content doesn't have a frame, just return
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''          nsIContent* contentToFocus = GetNextTabbableContentInScope(
              iterStartContent, iterStartContent, aOriginalStartContent,
              aForward, aForward ? 1 : 0, aIgnoreTabIndex,
              aForDocumentNavigation, aNavigateByKey, true /* aSkipOwner */,
              aReachedToEndForDocumentNavigation);
          if (contentToFocus) {
            if (auto rv = MaybeDelegateToRemoteFrame(contentToFocus,
                                                     aNavigateByKey, aForward,
                                                     aForDocumentNavigation)) {
              return *rv;
            }
            NS_ADDREF(*aResultContent = contentToFocus);
            return NS_OK;
''', r'''          nsIContent* contentToFocus = GetNextTabbableContentInScope(
              iterStartContent, iterStartContent, aOriginalStartContent,
              aForward, aForward ? 1 : 0, aIgnoreTabIndex,
              aForDocumentNavigation, aNavigateByKey, true /* aSkipOwner */,
              aReachedToEndForDocumentNavigation, aBesideTab);
          if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }
          if (contentToFocus) {
            if (auto rv = MaybeDelegateToRemoteFrame(contentToFocus,
                                                     aNavigateByKey, aForward,
                                                     aForDocumentNavigation, aBesideTab)) {
              return *rv;
            }
            NS_ADDREF(*aResultContent = contentToFocus);
            return NS_OK;
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''
    nsIContent* oldTopLevelScopeOwner = nullptr;
    // Walk frames to find something tabbable matching aCurrentTabIndex
    while (frame) {
      // Try to find the topmost scope owner, since we want to skip the node
      // that is not owned by document in frame traversal.
      const nsCOMPtr<nsIContent> currentContent = frame->GetContent();
      if (currentTopLevelScopeOwner) {
''', r'''
    nsIContent* oldTopLevelScopeOwner = nullptr;
    // Walk frames to find something tabbable matching aCurrentTabIndex
    while (frame) {
    if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }
      // Try to find the topmost scope owner, since we want to skip the node
      // that is not owned by document in frame traversal.
      const nsCOMPtr<nsIContent> currentContent = frame->GetContent();
      if (currentTopLevelScopeOwner) {
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''            // want to locate the first content, not the first document.
            nsresult rv = GetNextTabbableContent(
                aPresShell, currentContent, nullptr, currentContent, true, 1,
                false, false, aNavigateByKey,
                aReachedToEndForDocumentNavigation, aResultContent);
            if (NS_SUCCEEDED(rv) && *aResultContent) {
              return rv;
            }
          }
''', r'''            // want to locate the first content, not the first document.
            nsresult rv = GetNextTabbableContent(
                aPresShell, currentContent, nullptr, currentContent, true, 1,
                false, false, aNavigateByKey,
                aReachedToEndForDocumentNavigation, aResultContent, aBesideTab);
            if (NS_SUCCEEDED(rv) && *aResultContent) {
              return rv;
            }
          }
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''          nsIContent* contentToFocus = GetNextTabbableContentInScope(
              currentTopLevelScopeOwner, currentTopLevelScopeOwner,
              aOriginalStartContent, aForward, aForward ? 1 : 0,
              aIgnoreTabIndex, aForDocumentNavigation, aNavigateByKey,
              true /* aSkipOwner */, aReachedToEndForDocumentNavigation);
          if (contentToFocus) {
            if (auto rv = MaybeDelegateToRemoteFrame(contentToFocus,
                                                     aNavigateByKey, aForward,
                                                     aForDocumentNavigation)) {
              return *rv;
            }
            NS_ADDREF(*aResultContent = contentToFocus);
            return NS_OK;
''', r'''          nsIContent* contentToFocus = GetNextTabbableContentInScope(
              currentTopLevelScopeOwner, currentTopLevelScopeOwner,
              aOriginalStartContent, aForward, aForward ? 1 : 0,
              aIgnoreTabIndex, aForDocumentNavigation, aNavigateByKey,
              true /* aSkipOwner */, aReachedToEndForDocumentNavigation, aBesideTab);
          if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }
          if (contentToFocus) {
            if (auto rv = MaybeDelegateToRemoteFrame(contentToFocus,
                                                     aNavigateByKey, aForward,
                                                     aForDocumentNavigation, aBesideTab)) {
              return *rv;
            }
            NS_ADDREF(*aResultContent = contentToFocus);
            return NS_OK;
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''          }

          if (auto rv = MaybeDelegateToRemoteFrame(currentContent,
                                                   aNavigateByKey, aForward,
                                                   aForDocumentNavigation)) {
            return *rv;
          }

          // Next, for document navigation, check if this a non-remote child
''', r'''          }

          if (auto rv = MaybeDelegateToRemoteFrame(currentContent,
                                                   aNavigateByKey, aForward,
                                                   aForDocumentNavigation, aBesideTab)) {
            return *rv;
          }

          // Next, for document navigation, check if this a non-remote child
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''            // frame. If so, navigate into the child frame instead.
            if (TryToMoveFocusToSubDocument(
                    currentContent, aOriginalStartContent, aForward,
                    aForDocumentNavigation, aNavigateByKey,
                    aReachedToEndForDocumentNavigation, aResultContent)) {
              MOZ_ASSERT(*aResultContent);
              return NS_OK;
            }
            // otherwise, use this as the next content node to tab to, unless
''', r'''            // frame. If so, navigate into the child frame instead.
            if (TryToMoveFocusToSubDocument(
                    currentContent, aOriginalStartContent, aForward,
                    aForDocumentNavigation, aNavigateByKey,
                    aReachedToEndForDocumentNavigation, aResultContent, aBesideTab)) {
              MOZ_ASSERT(*aResultContent);
              return NS_OK;
            }
            // otherwise, use this as the next content node to tab to, unless
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''            // return it. This latter case would happen only if someone made a
            // popup focusable.
            else if (currentContent == aRootContent ||
                     currentContent != startContent) {
              NS_ADDREF(*aResultContent = currentContent);
              return NS_OK;
            }
          } else if (currentContent && aReachedToEndForDocumentNavigation &&
''', r'''            // return it. This latter case would happen only if someone made a
            // popup focusable.
            else if (currentContent == aRootContent ||
                     currentContent != startContent) {
              if (aBesideTab && !aBesideTab->Check()) { return NS_ERROR_ABORT; }
              NS_ADDREF(*aResultContent = currentContent);
              return NS_OK;
            }
          } else if (currentContent && aReachedToEndForDocumentNavigation &&
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''
bool nsFocusManager::TryToMoveFocusToSubDocument(
    nsIContent* aCurrentContent, nsIContent* aOriginalStartContent,
    bool aForward, bool aForDocumentNavigation, bool aNavigateByKey,
    bool aReachedToEndForDocumentNavigation, nsIContent** aResultContent) {
  Document* doc = aCurrentContent->GetComposedDoc();
  NS_ASSERTION(doc, "content not in document");
  Document* subdoc = doc->GetSubDocumentFor(aCurrentContent);
  if (subdoc && !subdoc->EventHandlingSuppressed()) {
''', r'''
bool nsFocusManager::TryToMoveFocusToSubDocument(
    nsIContent* aCurrentContent, nsIContent* aOriginalStartContent,
    bool aForward, bool aForDocumentNavigation, bool aNavigateByKey,
    bool aReachedToEndForDocumentNavigation, nsIContent** aResultContent, BesideTabTransition* aBesideTab) {
  if (aBesideTab) {
    if (!aBesideTab->CheckContent(aCurrentContent)) { return false; }
    // Test the frame owner without initializing a loader or entering its child.
    if (RefPtr<nsFrameLoaderOwner> owner = do_QueryObject(aCurrentContent)) {
      aBesideTab->Abort("tab_boundary");
      return false;
    }
  }
  Document* doc = aCurrentContent->GetComposedDoc();
  NS_ASSERTION(doc, "content not in document");
  Document* subdoc = doc->GetSubDocumentFor(aCurrentContent);
  if (subdoc && !subdoc->EventHandlingSuppressed()) {
'''),
    Edit('dom/base/nsFocusManager.cpp', r'''      if (RefPtr<PresShell> subPresShell = subdoc->GetPresShell()) {
        nsresult rv = GetNextTabbableContent(
            subPresShell, rootElement, aOriginalStartContent, rootElement,
            aForward, (aForward ? 1 : 0), false, aForDocumentNavigation,
            aNavigateByKey, aReachedToEndForDocumentNavigation, aResultContent);
        NS_ENSURE_SUCCESS(rv, false);
        if (*aResultContent) {
          return true;
        }
''', r'''      if (RefPtr<PresShell> subPresShell = subdoc->GetPresShell()) {
        nsresult rv = GetNextTabbableContent(
            subPresShell, rootElement, aOriginalStartContent, rootElement,
            aForward, (aForward ? 1 : 0), false, aForDocumentNavigation,
            aNavigateByKey, aReachedToEndForDocumentNavigation, aResultContent, aBesideTab);
        NS_ENSURE_SUCCESS(rv, false);
        if (*aResultContent) {
          return true;
        }
'''),
    Edit('dom/events/EventStateManager.cpp', r'''  //     Therefore, we still need to handle this with keyCode.
  switch (aKeyboardEvent->mKeyCode) {
    case NS_VK_TAB:
    case NS_VK_F6:
      // This is to prevent keyboard scrolling while alt modifier in use.
      if (!aKeyboardEvent->IsAlt()) {
''', r'''  //     Therefore, we still need to handle this with keyCode.
  switch (aKeyboardEvent->mKeyCode) {
    case NS_VK_TAB:
      if (TextInputProcessor::IsBesideKey(aKeyboardEvent)) {
        // Only this original scoped native default can mint a transition.
        TextInputProcessor::HandleBesideTab(aKeyboardEvent);
        aStatus = nsEventStatus_eConsumeNoDefault;
        return;
      }
      [[fallthrough]];
    case NS_VK_F6:
      // This is to prevent keyboard scrolling while alt modifier in use.
      if (!aKeyboardEvent->IsAlt()) {
'''),
]
EDITS += TAB_EDITS


# T15 candidate delta: five existing native targets only.
TRACE_EDITS = [
    Edit('dom/base/TextInputProcessor.h', 'class nsIContent;\n', 'class nsIContent;\nclass nsINode;\n'),
    Edit('dom/base/TextInputProcessor.h', 'class Element;\n', 'class Element;\nclass Document;\n'),
    Edit('dom/base/TextInputProcessor.h', '// Only the original scoped Tab default', '\n// T15: diagnostic ownership never grants an input/focus capability.\nclass TextInputProcessor;\nclass BesideKeyTrace final {\n public:\n  NS_INLINE_DECL_REFCOUNTING(BesideKeyTrace)\n  enum class Site : uint32_t {\n    Start = 1, Bind, OwnedAssign, Commit, Pair, Retained, FocusEnter,\n    FocusReturn, Decision, InOutEnter, InOutReturn, AfterSend,\n    OrdinaryFocus, Removal, Location, Abort, KeyEnter, KeyReturn,\n    Cleanup, End, Deferred, PreRootFlush, InvocationReturn\n  };\n  enum class Cause : uint32_t {\n    Other = 0, CheckDeadline, CheckOwner, CheckURL, CheckFocus,\n    CheckSuccessorOwner, ElementDetached, RemovalObserver, LocationObserver,\n    FocusHook, AttributeObserver, DocumentObserver\n  };\n  enum class Incomplete : uint32_t {\n    Overflow = 1, Deferred = 2, MissingPair = 4, Unsupported = 8\n  };\n  // Stable source sites for the existing pre-assignment observer, not DOM data.\n  enum class FocusSite : uint32_t {\n    Other = 0, ClearFocus614, ContentRemoved1075, WindowHidden1358,\n    WindowHiddenParent1425, SetFocusInner2075, AdjustClear2304,\n    AdjustFrame2310, BlurClear2479, BlurAncestor2488, BlurImplClear2621,\n    BlurImplAncestor2729, FocusRefocus2901, FocusAssign3035, TraverseClear4210\n  };\n  BesideKeyTrace(TextInputProcessor* aTIP, dom::Element* aA,\n                 dom::Element* aB, dom::Element* aC, uint32_t aTag,\n                 uint64_t aSerial);\n  bool Owns(TextInputProcessor* aTIP) const;\n  void Attach();\n  void Record(Site aSite, uint32_t aPair = 0, EventMessage aMessage = eVoidEvent,\n              nsINode* aTarget = nullptr, nsINode* aRelated = nullptr,\n              nsINode* aOld = nullptr, nsINode* aNew = nullptr,\n              nsPIDOMWindowOuter* aWindow = nullptr, uint32_t aValue = 0,\n              uint32_t aFlags = 0);\n  uint32_t NewPair(EventMessage aMessage, nsINode* aTarget,\n                   nsINode* aRelated);\n  void Retained(uint32_t aPair, nsPIDOMWindowOuter* aWindow,\n                 nsIContent* aContent);\n  void Enter(uint32_t aPair, EventMessage aMessage);\n  void Leave(uint32_t aPair, EventMessage aMessage, nsresult aResult);\n  void Decision(uint32_t aPair, EventMessage aMessage,\n                 nsIContent* aOriginal, nsIContent* aCurrent,\n                 nsPIDOMWindowOuter* aWindow, bool aTaken);\n  void RunnerReturned(uint32_t aPair, bool aFocus);\n  void MarkIncomplete(Incomplete aWhy);\n  void IdentityError();\n  void CheckBound(nsINode* aNext);\n  void Event(const WidgetEvent* aEvent, bool aEnter);\n  bool IsEvent(const WidgetEvent* aEvent) const;\n  void Seal();\n  void Serialize(nsACString& aOut) const;\n private:\n  ~BesideKeyTrace();\n  uint32_t Role(const nsINode* aNode) const;\n  static uint32_t Message(EventMessage aMessage);\n  struct RecordData {\n    uint32_t site, pair, event, target, related, oldFocus, newFocus;\n    uint32_t window, value, flags;\n    uint64_t inner, context;\n  };\n  struct PairData {\n    uint32_t event = 0;\n    bool retained = false, focusEnter = false, focusReturn = false;\n    bool decision = false, taken = false, inEnter = false, inReturn = false;\n  };\n  RecordData mRecords[128] = {};\n  PairData mPairs[2];\n  uint32_t mLength = 0, mPairCount = 0, mInterval = 0, mIncomplete = 0;\n  bool mSealed = false, mError = false, mAttached = false, mCleaned = false;\n  const uint32_t mTag;\n  const uint64_t mSerial;\n  TextInputProcessor* mTIP;  // identity only; cleared on seal, never dereferenced\n  const WidgetEvent* mEvent = nullptr;  // exact dispatch interval, never output\n  RefPtr<dom::Element> mA, mB, mC;\n  RefPtr<dom::Document> mDocument;\n  nsCOMPtr<nsPIDOMWindowOuter> mWindow;\n};\n\nstruct BesideFocusTrace {\n  MOZ_KNOWN_LIVE RefPtr<BesideKeyTrace> state;\n  uint32_t pair = 0;\n};\n\n// Only the original scoped Tab default'),
    Edit('dom/base/TextInputProcessor.h', '  dom::Element* Origin() const;\n', '  dom::Element* Origin() const;\n  BesideFocusTrace TraceFocus(EventMessage aMessage, dom::Element* aTarget,\n                              dom::Element* aRelated) const;\n  void TraceAssignment(nsPIDOMWindowOuter* aWindow, dom::Element* aNext,\n                       dom::Element* aManager) const;\n  bool CheckAfterFocus(const BesideFocusTrace& aTrace) const;\n'),
    Edit('dom/base/TextInputProcessor.h', '                                dom::Element* aElement);', '                                dom::Element* aElement,\n                                BesideKeyTrace::FocusSite aSite = BesideKeyTrace::FocusSite::Other);'),
    Edit('dom/base/TextInputProcessor.h', ' private:\n  BesideKeyScope* mBesideKeyScope', ' private:\n  MOZ_CAN_RUN_SCRIPT nsresult BesideKeyPrototypeInternal(dom::Element* aTarget,\n      const nsAString& aKey, bool aShift, uint32_t aTimeout, nsACString& aResult,\n      BesideKeyTrace* aTrace);\n  BesideKeyScope* mBesideKeyScope'),
    Edit('dom/interfaces/base/nsITextInputProcessor.idl', '      in AString key, in boolean shift, in unsigned long timeoutMs);', '      in AString key, in boolean shift, in unsigned long timeoutMs);\n\n  // Disposable local diagnostic. Separate default-off pref; no public CLI.\n  // B/C and traceTag correlate observations only, never select a successor.\n  [can_run_script] ACString besideKeyPrototypeWithTrace(in Element target,\n      in AString key, in boolean shift, in unsigned long timeoutMs,\n      in Element observedSuccessor, in Element witness, in unsigned long traceTag,\n      out ACString trace);'),
    Edit('dom/base/TextInputProcessor.cpp', '// This prototype requires existing local focus.', '\n// Main-thread invocation serial; no clock/IPC/random source or ambient trace.\nstatic uint64_t sBesideTraceSerial = 0;\nBesideKeyTrace::BesideKeyTrace(TextInputProcessor* aTIP, dom::Element* aA,\n    dom::Element* aB, dom::Element* aC, uint32_t aTag, uint64_t aSerial)\n    : mTag(aTag), mSerial(aSerial), mTIP(aTIP), mA(aA), mB(aB), mC(aC),\n      mDocument(aA->OwnerDoc()), mWindow(mDocument->GetWindow()) {}\nBesideKeyTrace::~BesideKeyTrace() = default;\nbool BesideKeyTrace::Owns(TextInputProcessor* aTIP) const {\n  return !mSealed && !mAttached && mTIP == aTIP;\n}\nvoid BesideKeyTrace::Attach() {\n  if (mSealed || mAttached) { IdentityError(); return; }\n  mAttached = true;\n  Record(Site::Start, 0, eVoidEvent, mA, mB, nullptr, mC, mWindow);\n}\nuint32_t BesideKeyTrace::Role(const nsINode* aNode) const {\n  return !aNode ? 0 : aNode == mA ? 1 : aNode == mB ? 2 : aNode == mC ? 3 : 4;\n}\nuint32_t BesideKeyTrace::Message(EventMessage aMessage) {\n  switch (aMessage) {\n    case eFocus: return 1; case eBlur: return 2;\n    case eFocusIn: return 3; case eFocusOut: return 4;\n    case eKeyDown: return 5; case eKeyPress: return 6; case eKeyUp: return 7;\n    default: return 0;\n  }\n}\nvoid BesideKeyTrace::Record(Site aSite, uint32_t aPair, EventMessage aMessage,\n    nsINode* aTarget, nsINode* aRelated, nsINode* aOld, nsINode* aNew,\n    nsPIDOMWindowOuter* aWindow, uint32_t aValue, uint32_t aFlags) {\n  if (mSealed) { return; }\n  if (mLength == 128) { MarkIncomplete(Incomplete::Overflow); return; }\n  auto* inner = aWindow ? aWindow->GetCurrentInnerWindow() : nullptr;\n  auto* context = aWindow ? aWindow->GetBrowsingContext() : nullptr;\n  const bool sameDoc = (!aTarget || aTarget->OwnerDoc() == mDocument) &&\n                       (!aRelated || aRelated->OwnerDoc() == mDocument) &&\n                       (!aOld || aOld->OwnerDoc() == mDocument) &&\n                       (!aNew || aNew->OwnerDoc() == mDocument);\n  uint64_t innerID = inner ? inner->WindowID() : 0;\n  uint64_t contextID = context ? context->Id() : 0;\n  if (innerID > 9007199254740991ULL || contextID > 9007199254740991ULL) {\n    MarkIncomplete(Incomplete::Unsupported);\n    innerID = contextID = 0;  // do not round an identity in JSON consumers\n  }\n  mRecords[mLength++] = {uint32_t(aSite), aPair ? aPair : mInterval,\n      Message(aMessage), Role(aTarget), Role(aRelated), Role(aOld), Role(aNew),\n      !aWindow ? 0u : aWindow == mWindow ? 1u : 2u, aValue,\n      aFlags | (sameDoc ? 1u : 0u), innerID, contextID};\n  if (aSite == Site::Cleanup && aValue == 2) { mCleaned = true; }\n}\nvoid BesideKeyTrace::MarkIncomplete(Incomplete aWhy) {\n  if (!mSealed) { mIncomplete |= uint32_t(aWhy); }\n}\nvoid BesideKeyTrace::IdentityError() { if (!mSealed) { mError = true; } }\nvoid BesideKeyTrace::CheckBound(nsINode* aNext) {\n  if (!mSealed && (aNext != mB || aNext->OwnerDoc() != mDocument)) {\n    IdentityError();\n  }\n}\nvoid BesideKeyTrace::Event(const WidgetEvent* aEvent, bool aEnter) {\n  if (mSealed) { return; }\n  if (aEnter) {\n    if (mEvent || !aEvent) { IdentityError(); }\n    mEvent = aEvent;\n  } else {\n    if (mEvent != aEvent) { IdentityError(); }\n    mEvent = nullptr;\n  }\n}\nbool BesideKeyTrace::IsEvent(const WidgetEvent* aEvent) const {\n  return !mSealed && mAttached && aEvent && mEvent == aEvent;\n}\nuint32_t BesideKeyTrace::NewPair(EventMessage aMessage, nsINode* aTarget,\n                                nsINode* aRelated) {\n  if (mSealed) { return 0; }\n  if (!mEvent || mEvent->mMessage != eKeyPress ||\n      (aMessage != eFocus && aMessage != eBlur) ||\n      aTarget != (aMessage == eBlur ? mA : mB) ||\n      (aRelated && aRelated != (aMessage == eBlur ? mB : mA))) {\n    IdentityError(); return 0;\n  }\n  if (mPairCount == 2) { MarkIncomplete(Incomplete::Unsupported); return 0; }\n  const uint32_t pair = ++mPairCount;\n  mPairs[pair - 1].event = Message(aMessage);\n  Record(Site::Pair, pair, aMessage, aTarget, aRelated);\n  return pair;\n}\nvoid BesideKeyTrace::Retained(uint32_t aPair, nsPIDOMWindowOuter* aWindow,\n                             nsIContent* aContent) {\n  if (mSealed) { return; }\n  if (!aPair || aPair > mPairCount || mPairs[aPair - 1].retained) {\n    IdentityError(); return;\n  }\n  mPairs[aPair - 1].retained = true;\n  if ((aWindow && aWindow != mWindow) ||\n      (aContent && aContent->OwnerDoc() != mDocument)) { IdentityError(); }\n  Record(Site::Retained, aPair, eVoidEvent, nullptr, nullptr, aContent,\n         nullptr, aWindow);\n}\nvoid BesideKeyTrace::Enter(uint32_t aPair, EventMessage aMessage) {\n  if (mSealed) { return; }\n  if (!aPair || aPair > mPairCount || mInterval) { IdentityError(); return; }\n  auto& p = mPairs[aPair - 1];\n  const bool focus = aMessage == eFocus || aMessage == eBlur;\n  if ((focus ? p.focusEnter || p.event != Message(aMessage)\n             : p.inEnter || !p.decision || !p.taken ||\n               p.event + 2 != Message(aMessage)) || !p.retained) {\n    IdentityError(); return;\n  }\n  if (focus) { p.focusEnter = true; } else { p.inEnter = true; }\n  mInterval = aPair;\n  Record(focus ? Site::FocusEnter : Site::InOutEnter, aPair, aMessage);\n}\nvoid BesideKeyTrace::Leave(uint32_t aPair, EventMessage aMessage,\n                          nsresult aResult) {\n  if (mSealed) { return; }\n  if (!aPair || aPair > mPairCount || mInterval != aPair) {\n    IdentityError(); return;\n  }\n  auto& p = mPairs[aPair - 1];\n  const bool focus = aMessage == eFocus || aMessage == eBlur;\n  if (focus) { p.focusReturn = true; } else { p.inReturn = true; }\n  Record(focus ? Site::FocusReturn : Site::InOutReturn, aPair, aMessage,\n         nullptr, nullptr, nullptr, nullptr, nullptr, uint32_t(aResult));\n  mInterval = 0;\n}\nvoid BesideKeyTrace::Decision(uint32_t aPair, EventMessage aMessage,\n    nsIContent* aOriginal, nsIContent* aCurrent, nsPIDOMWindowOuter* aWindow,\n    bool aTaken) {\n  if (mSealed) { return; }\n  if (!aPair || aPair > mPairCount || mPairs[aPair - 1].decision) {\n    IdentityError(); return;\n  }\n  auto& p = mPairs[aPair - 1];\n  if (!p.focusReturn) { MarkIncomplete(Incomplete::Deferred); }\n  p.decision = true; p.taken = aTaken;\n  Record(Site::Decision, aPair, aMessage, nullptr, nullptr, aOriginal,\n         aCurrent, aWindow, aTaken);\n}\nvoid BesideKeyTrace::RunnerReturned(uint32_t aPair, bool aFocus) {\n  if (mSealed) { return; }\n  if (!aPair || aPair > mPairCount) { IdentityError(); return; }\n  const auto& p = mPairs[aPair - 1];\n  if (aFocus ? !p.focusReturn : !p.decision || (p.taken && !p.inReturn)) {\n    MarkIncomplete(Incomplete::Deferred);\n    Record(Site::Deferred, aPair, eVoidEvent, nullptr, nullptr, nullptr,\n           nullptr, nullptr, aFocus ? 2 : 3);\n  }\n}\nvoid BesideKeyTrace::Seal() {\n  if (mSealed) { return; }\n  if (!mAttached || !mCleaned || !mPairCount) {\n    MarkIncomplete(Incomplete::MissingPair);\n  }\n  for (uint32_t i = 0; i < mPairCount; ++i) {\n    const auto& p = mPairs[i];\n    if (!p.retained || !p.focusEnter || !p.focusReturn || !p.decision ||\n        (p.taken && (!p.inEnter || !p.inReturn))) {\n      MarkIncomplete(Incomplete::Deferred);\n    }\n  }\n  Record(Site::End);\n  // Seal before releasing any objects: even teardown reentry cannot append.\n  mSealed = true;\n  mEvent = nullptr; mTIP = nullptr;\n  mA = nullptr; mB = nullptr; mC = nullptr;\n  mDocument = nullptr; mWindow = nullptr;\n}\nvoid BesideKeyTrace::Serialize(nsACString& aOut) const {\n  MOZ_ASSERT(mSealed);\n  aOut = nsPrintfCString("{\\"version\\":1,\\"serial\\":%llu,\\"tag\\":%u,"\n      "\\"sealed\\":true,\\"error\\":%s,\\"incomplete\\":%u,\\"records\\":[",\n      static_cast<unsigned long long>(mSerial), mTag,\n      mError ? "true" : "false", mIncomplete);\n  for (uint32_t i = 0; i < mLength; ++i) {\n    const auto& r = mRecords[i];\n    if (i) { aOut.Append(\',\'); }\n    aOut.Append(nsPrintfCString("[%u,%u,%u,%u,%u,%u,%u,%u,%u,%u,%llu,%llu]",\n        r.site, r.pair, r.event, r.target, r.related, r.oldFocus, r.newFocus,\n        r.window, r.value, r.flags, static_cast<unsigned long long>(r.inner),\n        static_cast<unsigned long long>(r.context)));\n  }\n  aOut.AppendLiteral("]}");\n  // 128 primitive records are below this even at each integer\'s maximum.\n  if (aOut.Length() > 65536) {\n    aOut.AssignLiteral("{\\"version\\":1,\\"sealed\\":true,\\"error\\":true,"\n                       "\\"incomplete\\":1,\\"records\\":[]}");\n  }\n}\nclass MOZ_STACK_CLASS AutoBesideTraceSeal final {\n public:\n  explicit AutoBesideTraceSeal(BesideKeyTrace* aTrace) : mTrace(aTrace) {}\n  ~AutoBesideTraceSeal() { mTrace->Seal(); }\n private:\n  RefPtr<BesideKeyTrace> mTrace;\n};\n\n// This prototype requires existing local focus.'),
    Edit('dom/base/TextInputProcessor.cpp', '  RefPtr<dom::Element> mTabNext;\n', '  RefPtr<dom::Element> mTabNext;\n  RefPtr<BesideKeyTrace> mTrace;\n'),
    Edit('dom/base/TextInputProcessor.cpp', '  void Abort(const char* aReason) {\n    if (!mReason)', '  void Abort(const char* aReason, BesideKeyTrace::Cause aSite = BesideKeyTrace::Cause::Other) {\n    if (mTrace) {\n      mTrace->Record(BesideKeyTrace::Site::Abort, 0, eVoidEvent, mTarget,\n                    nullptr, mExpectedFocus, nullptr, nullptr, uint32_t(aSite),\n                    !mReason ? 2u : 0u);\n    }\n    if (!mReason)'),
    Edit('dom/base/TextInputProcessor.cpp', 'false;\n    }\n    if (TimeStamp::Now() >= mDeadline) {\n      Abort("deadline");\n      return false;\n    }\n    for (size_t i = 0; i < mOwner', 'false;\n    }\n    if (TimeStamp::Now() >= mDeadline) {\n      Abort("deadline", BesideKeyTrace::Cause::CheckDeadline);\n      return false;\n    }\n    for (size_t i = 0; i < mOwner'),
    Edit('dom/base/TextInputProcessor.cpp', 'xt && mTabNext->OwnerDoc() != mOwners[0].mDocument) {\n      Abort("document_or_owner_changed");\n      return false;\n    }\n    return CheckElement(mTarget, ', 'xt && mTabNext->OwnerDoc() != mOwners[0].mDocument) {\n      Abort("document_or_owner_changed", BesideKeyTrace::Cause::CheckSuccessorOwner);\n      return false;\n    }\n    return CheckElement(mTarget, '),
    Edit('dom/base/TextInputProcessor.cpp', 'ntext\n               : !owner.mContext->IsTop())) {\n        Abort("document_or_owner_changed");\n        return false;\n      }\n      bool equal = false;\n   ', 'ntext\n               : !owner.mContext->IsTop())) {\n        Abort("document_or_owner_changed", BesideKeyTrace::Cause::CheckOwner);\n        return false;\n      }\n      bool equal = false;\n   '),
    Edit('dom/base/TextInputProcessor.cpp', 'FAILED(owner.mURI->Equals(aURI, &equal)) || !equal) {\n      Abort("url_changed");\n    }\n  }\n  return NS_OK;\n}\nNS_IMETHODIMP BesideKeyScope::O', 'FAILED(owner.mURI->Equals(aURI, &equal)) || !equal) {\n      Abort("url_changed", BesideKeyTrace::Cause::LocationObserver);\n    }\n  }\n  return NS_OK;\n}\nNS_IMETHODIMP BesideKeyScope::O'),
    Edit('dom/base/TextInputProcessor.cpp', '->GetDocumentURI(), &equal)) ||\n          !equal) {\n        Abort("url_changed");\n        return false;\n      }\n    }\n    if (mOwners.IsEmpty', '->GetDocumentURI(), &equal)) ||\n          !equal) {\n        Abort("url_changed", BesideKeyTrace::Cause::CheckURL);\n        return false;\n      }\n    }\n    if (mOwners.IsEmpty'),
    Edit('dom/base/TextInputProcessor.cpp', 'terWindow()->GetFocusedElement() != mExpectedFocus) {\n      Abort("focus_changed");\n      return false;\n    }\n    if (mTabNext && mTabNext->Own', 'terWindow()->GetFocusedElement() != mExpectedFocus) {\n      Abort("focus_changed", BesideKeyTrace::Cause::CheckFocus);\n      return false;\n    }\n    if (mTabNext && mTabNext->Own'),
    Edit('dom/base/TextInputProcessor.cpp', 'o&) override {\n    if (mAncestors.Contains(aChild)) {\n      Abort("detached");\n    }\n  }\n  void AttributeChanged(dom::Element* aElement, i', 'o&) override {\n    if (mAncestors.Contains(aChild)) {\n      Abort("detached", BesideKeyTrace::Cause::RemovalObserver);\n    }\n  }\n  void AttributeChanged(dom::Element* aElement, i'),
    Edit('dom/base/TextInputProcessor.cpp', 'yout = true) {\n    if (!aTarget->IsInComposedDoc()) {\n      Abort("detached");\n      return false;\n    }\n    // Traversal may visit UA int', 'yout = true) {\n    if (!aTarget->IsInComposedDoc()) {\n      Abort("detached", BesideKeyTrace::Cause::ElementDetached);\n      return false;\n    }\n    // Traversal may visit UA int'),
    Edit('dom/base/TextInputProcessor.cpp', 'ms::_class || aAttribute == nsGkAtoms::aria_hidden) {\n      Abort("target_changed");\n    }\n  }\n  void Result(nsACString& aResult) const {\n    aR', 'ms::_class || aAttribute == nsGkAtoms::aria_hidden) {\n      Abort("target_changed", BesideKeyTrace::Cause::AttributeObserver);\n    }\n  }\n  void Result(nsACString& aResult) const {\n    aR'),
    Edit('dom/base/TextInputProcessor.cpp', 'Owners) {\n      if (owner.mProgress == aProgress) {\n        Abort("document_changed");\n      }\n    }\n  }\n  return NS_OK;\n}\nNS_IMETHODIMP BesideKey', 'Owners) {\n      if (owner.mProgress == aProgress) {\n        Abort("document_changed", BesideKeyTrace::Cause::DocumentObserver);\n      }\n    }\n  }\n  return NS_OK;\n}\nNS_IMETHODIMP BesideKey'),
    Edit('dom/base/TextInputProcessor.cpp', '    if (mAncestors.Contains(aChild)) {\n      Abort', '    if (mAncestors.Contains(aChild)) {\n      if (mTrace) { mTrace->Record(BesideKeyTrace::Site::Removal, 0,\n          eVoidEvent, aChild, nullptr, mExpectedFocus); }\n      Abort'),
    Edit('dom/base/TextInputProcessor.cpp', '    if (!aURI || NS_FAILED(owner.mURI->Equals(aURI, &equal)) || !equal) {\n      Abort', '    const bool changed = !aURI || NS_FAILED(owner.mURI->Equals(aURI, &equal)) || !equal;\n    if (mTrace) { mTrace->Record(BesideKeyTrace::Site::Location, 0,\n        eVoidEvent, mTarget, nullptr, mExpectedFocus, nullptr,\n        owner.mInner->GetOuterWindow(), changed); }\n    if (changed) {\n      Abort'),
    Edit('dom/base/TextInputProcessor.cpp', '      owner.mProgress->RemoveProgressListener(this);\n    }\n  }\n};', '      owner.mProgress->RemoveProgressListener(this);\n    }\n    if (mTrace) { mTrace->Record(BesideKeyTrace::Site::Cleanup, 0,\n        eVoidEvent, nullptr, nullptr, nullptr, nullptr, nullptr, 2); }\n  }\n};'),
    Edit('dom/base/TextInputProcessor.cpp', '  mScope->mTabNext = aNext;\n', '  mScope->mTabNext = aNext;\n  if (mScope->mTrace) {\n    mScope->mTrace->CheckBound(aNext);\n    mScope->mTrace->Record(BesideKeyTrace::Site::Bind, 0, eKeyPress,\n                          aNext, nullptr, mScope->mExpectedFocus);\n  }\n'),
    Edit('dom/base/TextInputProcessor.cpp', '  mScope->mTabCommitted = true;\n', '  mScope->mTabCommitted = true;\n  if (mScope->mTrace) { mScope->mTrace->Record(BesideKeyTrace::Site::Commit,\n      0, eKeyPress, mScope->mTabNext); }\n'),
    Edit('dom/base/TextInputProcessor.cpp', 'void TextInputProcessor::HandleBesideTab(', 'BesideFocusTrace BesideTabTransition::TraceFocus(EventMessage aMessage,\n    dom::Element* aTarget, dom::Element* aRelated) const {\n  if (!mScope->mTrace) { return {}; }\n  // Identity checks only. Never call the failable/time-dependent lease Check.\n  if (sBesideKeyScope != mScope || mScope->mTab != this ||\n      mScope->mEvent != mEvent || !mScope->mTrace->IsEvent(mEvent)) {\n    mScope->mTrace->IdentityError(); return {};\n  }\n  BesideFocusTrace trace{mScope->mTrace};\n  trace.pair = trace.state->NewPair(aMessage, aTarget, aRelated);\n  return trace;\n}\nvoid BesideTabTransition::TraceAssignment(nsPIDOMWindowOuter* aWindow,\n    dom::Element* aNext, dom::Element* aManager) const {\n  if (mScope->mTrace) { mScope->mTrace->Record(BesideKeyTrace::Site::OwnedAssign,\n      0, eKeyPress, aNext, nullptr, aManager,\n      aWindow ? aWindow->GetFocusedElement() : nullptr, aWindow); }\n}\nbool BesideTabTransition::CheckAfterFocus(const BesideFocusTrace& aTrace) const {\n  const bool valid = Check();  // the existing post-Send check, exactly once\n  if (aTrace.state) { aTrace.state->Record(BesideKeyTrace::Site::AfterSend,\n      aTrace.pair, eKeyPress, mScope->mTarget, nullptr, mScope->mExpectedFocus,\n      nullptr, nullptr, valid); }\n  return valid;\n}\nvoid TextInputProcessor::HandleBesideTab('),
    Edit('dom/base/TextInputProcessor.cpp', 'void TextInputProcessor::BesideFocusChange(nsPIDOMWindowOuter* aWindow,\n                                          dom::Element* aElement) {\n  if (sBesideKeyScope && aWindow &&\n      aWindow == sBesideKeyScope->mTarget->OwnerDoc()->GetWindow() &&\n      aWindow->GetFocusedElement() != aElement) {\n    sBesideKeyScope->Abort("focus_changed");\n  }\n}', 'void TextInputProcessor::BesideFocusChange(nsPIDOMWindowOuter* aWindow,\n    dom::Element* aElement, BesideKeyTrace::FocusSite aSite) {\n  if (sBesideKeyScope && aWindow &&\n      aWindow == sBesideKeyScope->mTarget->OwnerDoc()->GetWindow()) {\n    // Reuse the original condition\'s getter once, before any assignment.\n    dom::Element* oldFocus = aWindow->GetFocusedElement();\n    if (oldFocus != aElement) {\n    if (sBesideKeyScope->mTrace) {\n      sBesideKeyScope->mTrace->Record(BesideKeyTrace::Site::OrdinaryFocus,\n          0, eVoidEvent, sBesideKeyScope->mTarget, nullptr,\n          oldFocus, aElement, aWindow, uint32_t(aSite),\n          !sBesideKeyScope->mReason ? 2u : 0u);\n    }\n    sBesideKeyScope->Abort("focus_changed", BesideKeyTrace::Cause::FocusHook);\n    }\n  }\n}'),
    Edit('dom/base/TextInputProcessor.cpp', '  nsresult rv = shell->HandleEventWithTarget(&aEvent, nullptr, target, &aStatus);', '  if (scope->mTrace) {\n    scope->mTrace->Event(&aEvent, true);\n    scope->mTrace->Record(BesideKeyTrace::Site::KeyEnter, 0, aEvent.mMessage,\n        target, nullptr, scope->mExpectedFocus, nullptr, nullptr, scope->mDispatched);\n  }\n  nsresult rv = shell->HandleEventWithTarget(&aEvent, nullptr, target, &aStatus);\n  if (scope->mTrace) {\n    scope->mTrace->Record(BesideKeyTrace::Site::KeyReturn, 0, aEvent.mMessage,\n        target, nullptr, scope->mExpectedFocus, nullptr, nullptr,\n        uint32_t(rv), aStatus == nsEventStatus_eConsumeNoDefault ? 2u : 0u);\n    scope->mTrace->Event(&aEvent, false);\n  }'),
    Edit('dom/base/TextInputProcessor.cpp', 'NS_IMETHODIMP TextInputProcessor::BesideKeyPrototype(dom::Element* aTarget,\n    const nsAString& aKey, bool aShift, uint32_t aTimeout, nsACString& aResult) {', 'NS_IMETHODIMP TextInputProcessor::BesideKeyPrototype(dom::Element* aTarget,\n    const nsAString& aKey, bool aShift, uint32_t aTimeout, nsACString& aResult) {\n  RefPtr<TextInputProcessor> self = this;\n  RefPtr<dom::Element> target = aTarget;\n  return self->BesideKeyPrototypeInternal(target, aKey, aShift, aTimeout,\n                                         aResult, nullptr);\n}\nNS_IMETHODIMP TextInputProcessor::BesideKeyPrototypeWithTrace(dom::Element* aTarget,\n    const nsAString& aKey, bool aShift, uint32_t aTimeout,\n    dom::Element* aObservedSuccessor, dom::Element* aWitness, uint32_t aTraceTag,\n    nsACString& aTraceResult, nsACString& aResult) {\n  aTraceResult.Truncate();\n  if (!nsContentUtils::IsCallerChrome() || !XRE_IsContentProcess() ||\n      !Preferences::GetBool("beside.control.keyPrototype.enabled", false) ||\n      !Preferences::GetBool("beside.control.keyPrototype.trace.enabled", false)) {\n    return NS_ERROR_NOT_AVAILABLE;\n  }\n  if (!aKey.EqualsLiteral("Tab") || aShift || !aTarget ||\n      !aObservedSuccessor || !aWitness || aTarget == aObservedSuccessor ||\n      aTarget == aWitness || aObservedSuccessor == aWitness ||\n      !aTarget->IsInComposedDoc() || !aObservedSuccessor->IsInComposedDoc() ||\n      !aWitness->IsInComposedDoc() ||\n      aObservedSuccessor->OwnerDoc() != aTarget->OwnerDoc() ||\n      aWitness->OwnerDoc() != aTarget->OwnerDoc() ||\n      !aTarget->OwnerDoc()->IsCurrentActiveDocument()) {\n    return NS_ERROR_INVALID_ARG;\n  }\n  // The regular scope still checks HTTP(S), ownership and every input guard.\n  // No trace anchor contributes to native traversal or input authorization.\n  nsCOMPtr<nsIURI> uri = aTarget->OwnerDoc()->GetDocumentURI();\n  if (!uri || (!uri->SchemeIs("http") && !uri->SchemeIs("https"))) {\n    return NS_ERROR_INVALID_ARG;\n  }\n  if (sBesideTraceSerial == 9007199254740991ULL) { return NS_ERROR_NOT_AVAILABLE; }\n  RefPtr<TextInputProcessor> self = this;\n  RefPtr<dom::Element> target = aTarget;\n  RefPtr<BesideKeyTrace> trace = new BesideKeyTrace(self, target,\n      aObservedSuccessor, aWitness, aTraceTag, ++sBesideTraceSerial);\n  AutoBesideTraceSeal seal(trace);\n  nsresult rv = self->BesideKeyPrototypeInternal(target, aKey, aShift, aTimeout,\n                                                aResult, trace);\n  trace->Record(BesideKeyTrace::Site::InvocationReturn, 0, eVoidEvent,\n      nullptr, nullptr, nullptr, nullptr, nullptr, uint32_t(rv));\n  trace->Seal();\n  trace->Serialize(aTraceResult);\n  return rv;\n}\nnsresult TextInputProcessor::BesideKeyPrototypeInternal(dom::Element* aTarget,\n    const nsAString& aKey, bool aShift, uint32_t aTimeout, nsACString& aResult,\n    BesideKeyTrace* aTrace) {'),
    Edit('dom/base/TextInputProcessor.cpp', '  RefPtr<BesideKeyScope> scope = new BesideKeyScope(aTarget, aTimeout);\n', '  RefPtr<BesideKeyScope> scope = new BesideKeyScope(aTarget, aTimeout);\n  if (aTrace) {\n    if (aTrace->Owns(this)) { scope->mTrace = aTrace; aTrace->Attach(); }\n    else { aTrace->IdentityError(); }\n  }\n'),
    Edit('dom/base/TextInputProcessor.cpp', '  scope->Result(aResult);\n  return NS_OK;\n}\n', '  if (scope->mTrace) { scope->mTrace->Record(BesideKeyTrace::Site::Cleanup, 0,\n      eVoidEvent, nullptr, nullptr, nullptr, nullptr, nullptr, 1); }\n  scope->Result(aResult);\n  return NS_OK;\n}\n'),
    Edit('dom/base/nsFocusManager.h', 'class BesideTabTransition;\n', 'class BesideTabTransition;\nclass BesideKeyTrace;\n'),
    Edit('dom/base/nsFocusManager.cpp', 'DOMWindowOuter> window = docShell->GetWindow();\n            TextInputProcessor::BesideFocusChange(window, nullptr);\n            window->SetFocusedElement(nullptr);\n          }', 'DOMWindowOuter> window = docShell->GetWindow();\n            TextInputProcessor::BesideFocusChange(window, nullptr, BesideKeyTrace::FocusSite::TraverseClear4210);\n            window->SetFocusedElement(nullptr);\n          }'),
    Edit('dom/base/nsFocusManager.cpp', 'ent(elementToFocus, focusMethod, false);\n    } else {\n      TextInputProcessor::BesideFocusChange(aWindow, elementToFocus);\n      aWindow->SetFocusedElement(elementToFocus, focusMetho', 'ent(elementToFocus, focusMethod, false);\n    } else {\n      TextInputProcessor::BesideFocusChange(aWindow, elementToFocus, BesideKeyTrace::FocusSite::FocusAssign3035);\n      aWindow->SetFocusedElement(elementToFocus, focusMetho'),
    Edit('dom/base/nsFocusManager.cpp', 'ocus(aWindow, aElement)) { return; }\n      } else {\n        TextInputProcessor::BesideFocusChange(aWindow, aElement);\n      }\n      aWindow->SetFocusedElement(aElement, focusMet', 'ocus(aWindow, aElement)) { return; }\n      } else {\n        TextInputProcessor::BesideFocusChange(aWindow, aElement, BesideKeyTrace::FocusSite::FocusRefocus2901);\n      }\n      aWindow->SetFocusedElement(aElement, focusMet'),
    Edit('dom/base/nsFocusManager.cpp', '>GetDOMWindow();\n      if (ancestorWindowToFocus) {\n        TextInputProcessor::BesideFocusChange(ancestorWindowToFocus, nullptr);\n        ancestorWindowToFocus->SetFocusedElement(nullptr, 0', '>GetDOMWindow();\n      if (ancestorWindowToFocus) {\n        TextInputProcessor::BesideFocusChange(ancestorWindowToFocus, nullptr, BesideKeyTrace::FocusSite::BlurImplAncestor2729);\n        ancestorWindowToFocus->SetFocusedElement(nullptr, 0'),
    Edit('dom/base/nsFocusManager.cpp', 'ToClear->GetDOMWindow();\n      if (windowToClear) {\n        TextInputProcessor::BesideFocusChange(windowToClear, nullptr);\n        windowToClear->SetFocusedElement(nullptr);\n      }\n', 'ToClear->GetDOMWindow();\n      if (windowToClear) {\n        TextInputProcessor::BesideFocusChange(windowToClear, nullptr, BesideKeyTrace::FocusSite::BlurImplClear2621);\n        windowToClear->SetFocusedElement(nullptr);\n      }\n'),
    Edit('dom/base/nsFocusManager.cpp', '>GetDOMWindow();\n    MOZ_ASSERT(ancestorWindowToFocus);\n    TextInputProcessor::BesideFocusChange(ancestorWindowToFocus, nullptr);\n    ancestorWindowToFocus->SetFocusedElement(nullptr, 0, tr', '>GetDOMWindow();\n    MOZ_ASSERT(ancestorWindowToFocus);\n    TextInputProcessor::BesideFocusChange(ancestorWindowToFocus, nullptr, BesideKeyTrace::FocusSite::BlurAncestor2488);\n    ancestorWindowToFocus->SetFocusedElement(nullptr, 0, tr'),
    Edit('dom/base/nsFocusManager.cpp', 'ToClear->GetDOMWindow();\n    MOZ_ASSERT(windowToClear);\n    TextInputProcessor::BesideFocusChange(windowToClear, nullptr);\n    windowToClear->SetFocusedElement(nullptr);\n    windowTo', 'ToClear->GetDOMWindow();\n    MOZ_ASSERT(windowToClear);\n    TextInputProcessor::BesideFocusChange(windowToClear, nullptr, BesideKeyTrace::FocusSite::BlurClear2479);\n    windowToClear->SetFocusedElement(nullptr);\n    windowTo'),
    Edit('dom/base/nsFocusManager.cpp', '   if (frameElement != window->GetFocusedElement()) {\n      TextInputProcessor::BesideFocusChange(window, frameElement);\n      window->SetFocusedElement(frameElement);\n\n      RefPt', '   if (frameElement != window->GetFocusedElement()) {\n      TextInputProcessor::BesideFocusChange(window, frameElement, BesideKeyTrace::FocusSite::AdjustFrame2310);\n      window->SetFocusedElement(frameElement);\n\n      RefPt'),
    Edit('dom/base/nsFocusManager.cpp', 'storBrowsingContextToFocus) {\n        break;\n      }\n\n      TextInputProcessor::BesideFocusChange(window, nullptr);\n      window->SetFocusedElement(nullptr);\n      continue;\n ', 'storBrowsingContextToFocus) {\n        break;\n      }\n\n      TextInputProcessor::BesideFocusChange(window, nullptr, BesideKeyTrace::FocusSite::AdjustClear2304);\n      window->SetFocusedElement(nullptr);\n      continue;\n '),
    Edit('dom/base/nsFocusManager.cpp', 'mentToFocus)) { return Some(actionId); }\n    } else {\n      TextInputProcessor::BesideFocusChange(newWindow, elementToFocus);\n    }\n    newWindow->SetFocusedElement(elementToFocus, focu', 'mentToFocus)) { return Some(actionId); }\n    } else {\n      TextInputProcessor::BesideFocusChange(newWindow, elementToFocus, BesideKeyTrace::FocusSite::SetFocusInner2075);\n    }\n    newWindow->SetFocusedElement(elementToFocus, focu'),
    Edit('dom/base/nsFocusManager.cpp', 'ndow =\n                parentDsti->GetWindow()) {\n          TextInputProcessor::BesideFocusChange(parentWindow, nullptr);\n          parentWindow->SetFocusedElement(nullptr);\n       ', 'ndow =\n                parentDsti->GetWindow()) {\n          TextInputProcessor::BesideFocusChange(parentWindow, nullptr, BesideKeyTrace::FocusSite::WindowHiddenParent1425);\n          parentWindow->SetFocusedElement(nullptr);\n       '),
    Edit('dom/base/nsFocusManager.cpp', 'window, aActionId);\n    }\n    mFocusedWindow = nullptr;\n    TextInputProcessor::BesideFocusChange(window, nullptr);\n    window->SetFocusedElement(nullptr);\n    return;\n  }\n\n  ', 'window, aActionId);\n    }\n    mFocusedWindow = nullptr;\n    TextInputProcessor::BesideFocusChange(window, nullptr, BesideKeyTrace::FocusSite::WindowHidden1358);\n    window->SetFocusedElement(nullptr);\n    return;\n  }\n\n  '),
    Edit('dom/base/nsFocusManager.cpp', 'put)\n          ? focusWithinElement\n          : nullptr;\n\n  TextInputProcessor::BesideFocusChange(window, newFocusedElement);\n  window->SetFocusedElement(newFocusedElement);\n\n  // if th', 'put)\n          ? focusWithinElement\n          : nullptr;\n\n  TextInputProcessor::BesideFocusChange(window, newFocusedElement, BesideKeyTrace::FocusSite::ContentRemoved1075);\n  window->SetFocusedElement(newFocusedElement);\n\n  // if th'),
    Edit('dom/base/nsFocusManager.cpp', '     GenerateFocusActionId());\n      }\n    }\n  } else {\n    TextInputProcessor::BesideFocusChange(window, nullptr);\n    window->SetFocusedElement(nullptr);\n  }\n\n  LOGFOCUS(("<', '     GenerateFocusActionId());\n      }\n    }\n  } else {\n    TextInputProcessor::BesideFocusChange(window, nullptr, BesideKeyTrace::FocusSite::ClearFocus614);\n    window->SetFocusedElement(nullptr);\n  }\n\n  LOGFOCUS(("<'),
    Edit('dom/base/nsFocusManager.h', '  MOZ_CAN_RUN_SCRIPT void SendFocusOrBlurEvent(\n      mozilla::EventMessage aEventMessage, mozilla::PresShell* aPresShell,\n      Document* aDocument, mozilla::dom::EventTarget* aTarget,\n      bool aWindowRaised, bool aIsRefocus = false,\n      mozilla::dom::EventTarget* aRelatedTarget = nullptr);', '  MOZ_CAN_RUN_SCRIPT void SendFocusOrBlurEvent(\n      mozilla::EventMessage aEventMessage, mozilla::PresShell* aPresShell,\n      Document* aDocument, mozilla::dom::EventTarget* aTarget,\n      bool aWindowRaised, bool aIsRefocus = false,\n      mozilla::dom::EventTarget* aRelatedTarget = nullptr,\n      mozilla::BesideKeyTrace* aTrace = nullptr, uint32_t aPair = 0);'),
    Edit('dom/base/nsFocusManager.h', '  MOZ_CAN_RUN_SCRIPT void FireFocusOrBlurEvent(\n      mozilla::EventMessage aEventMessage, mozilla::PresShell* aPresShell,\n      mozilla::dom::EventTarget* aTarget, bool aWindowRaised,\n      bool aIsRefocus = false,\n      mozilla::dom::EventTarget* aRelatedTarget = nullptr);', '  MOZ_CAN_RUN_SCRIPT void FireFocusOrBlurEvent(\n      mozilla::EventMessage aEventMessage, mozilla::PresShell* aPresShell,\n      mozilla::dom::EventTarget* aTarget, bool aWindowRaised,\n      bool aIsRefocus = false,\n      mozilla::dom::EventTarget* aRelatedTarget = nullptr,\n      mozilla::BesideKeyTrace* aTrace = nullptr, uint32_t aPair = 0);'),
    Edit('dom/base/nsFocusManager.h', '  MOZ_CAN_RUN_SCRIPT void FireFocusInOrOutEvent(\n      mozilla::EventMessage aEventMessage, mozilla::PresShell* aPresShell,\n      mozilla::dom::EventTarget* aTarget,\n      nsPIDOMWindowOuter* aCurrentFocusedWindow,\n      nsIContent* aCurrentFocusedContent,\n      mozilla::dom::EventTarget* aRelatedTarget = nullptr);', '  MOZ_CAN_RUN_SCRIPT void FireFocusInOrOutEvent(\n      mozilla::EventMessage aEventMessage, mozilla::PresShell* aPresShell,\n      mozilla::dom::EventTarget* aTarget,\n      nsPIDOMWindowOuter* aCurrentFocusedWindow,\n      nsIContent* aCurrentFocusedContent,\n      mozilla::dom::EventTarget* aRelatedTarget = nullptr,\n      mozilla::BesideKeyTrace* aTrace = nullptr, uint32_t aPair = 0);'),
    Edit('dom/base/nsFocusManager.cpp', '    SendFocusOrBlurEvent(eBlur, presShell, doc, element, false, false,\n                         aElementToFocus);\n    if (aBesideTab && !aBesideTab->Check()) { return false; }', '    const BesideFocusTrace trace = aBesideTab\n        ? aBesideTab->TraceFocus(eBlur, element, aElementToFocus)\n        : BesideFocusTrace{};\n    SendFocusOrBlurEvent(eBlur, presShell, doc, element, false, false,\n                         aElementToFocus, trace.state, trace.pair);\n    if (aBesideTab && !aBesideTab->CheckAfterFocus(trace)) { return false; }'),
    Edit('dom/base/nsFocusManager.cpp', '        SendFocusOrBlurEvent(eFocus, presShell, composedDocument,\n                             elementToFocus, aWindowRaised, isRefocus,\n                             relatedTargetElement);\n        if (aBesideTab && !aBesideTab->Check()) { return; }', '        const BesideFocusTrace trace = aBesideTab\n            ? aBesideTab->TraceFocus(eFocus, elementToFocus, relatedTargetElement)\n            : BesideFocusTrace{};\n        SendFocusOrBlurEvent(eFocus, presShell, composedDocument,\n                             elementToFocus, aWindowRaised, isRefocus,\n                             relatedTargetElement, trace.state, trace.pair);\n        if (aBesideTab && !aBesideTab->CheckAfterFocus(trace)) { return; }'),
    Edit('dom/base/nsFocusManager.cpp', '    mFocusedElement = nullptr;\n    windowToClear->SetFocusedElement(nullptr);', '    mFocusedElement = nullptr;\n    windowToClear->SetFocusedElement(nullptr);\n    aBesideTab->TraceAssignment(windowToClear, nullptr, mFocusedElement);'),
    Edit('dom/base/nsFocusManager.cpp', '      windowToFocus->SetFocusedElement(elementToFocus, focusMethod, false);', '      windowToFocus->SetFocusedElement(elementToFocus, focusMethod, false);\n      aBesideTab->TraceAssignment(windowToFocus, elementToFocus, mFocusedElement);'),
    Edit('dom/base/nsFocusManager.cpp', '    newWindow->SetFocusedElement(elementToFocus, focusMethod);', '    newWindow->SetFocusedElement(elementToFocus, focusMethod);\n    if (aBesideTab) { aBesideTab->TraceAssignment(newWindow, elementToFocus, mFocusedElement); }'),
    Edit('dom/base/nsFocusManager.cpp', '      aWindow->SetFocusedElement(aElement, focusMethod);', '      aWindow->SetFocusedElement(aElement, focusMethod);\n      if (aBesideTab) { aBesideTab->TraceAssignment(aWindow, aElement, mFocusedElement); }'),
    Edit('dom/base/nsFocusManager.cpp', 'class FocusBlurEvent : public Runnable {\n public:\n  FocusBlurEvent(EventTarget* aTarget, EventMessage aEventMessage,\n                 nsPresContext* aContext, bool aWindowRaised, bool aIsRefocus,\n                 EventTarget* aRelatedTarget)\n      : mozilla::Runnable("FocusBlurEvent"),\n        mTarget(aTarget),\n        mContext(aContext),\n        mEventMessage(aEventMessage),\n        mWindowRaised(aWindowRaised),\n        mIsRefocus(aIsRefocus),\n        mRelatedTarget(aRelatedTarget) {}\n\n  // TODO: Convert this to MOZ_CAN_RUN_SCRIPT (bug 1415230, bug 1535398)\n  MOZ_CAN_RUN_SCRIPT_BOUNDARY NS_IMETHOD Run() override {\n    InternalFocusEvent event(true, mEventMessage);\n    event.mFlags.mBubbles = false;\n    event.mFlags.mCancelable = false;\n    event.mFromRaise = mWindowRaised;\n    event.mIsRefocus = mIsRefocus;\n    event.mRelatedTarget = mRelatedTarget;\n    return EventDispatcher::Dispatch(mTarget, mContext, &event);\n  }\n\n  const nsCOMPtr<EventTarget> mTarget;\n  const RefPtr<nsPresContext> mContext;\n  EventMessage mEventMessage;\n  bool mWindowRaised;\n  bool mIsRefocus;\n  nsCOMPtr<EventTarget> mRelatedTarget;\n};\n\nclass FocusInOutEvent : public Runnable {\n public:\n  FocusInOutEvent(EventTarget* aTarget, EventMessage aEventMessage,\n                  nsPresContext* aContext,\n                  nsPIDOMWindowOuter* aOriginalFocusedWindow,\n                  nsIContent* aOriginalFocusedContent,\n                  EventTarget* aRelatedTarget)\n      : mozilla::Runnable("FocusInOutEvent"),\n        mTarget(aTarget),\n        mContext(aContext),\n        mEventMessage(aEventMessage),\n        mOriginalFocusedWindow(aOriginalFocusedWindow),\n        mOriginalFocusedContent(aOriginalFocusedContent),\n        mRelatedTarget(aRelatedTarget) {}\n\n  // TODO: Convert this to MOZ_CAN_RUN_SCRIPT (bug 1415230, bug 1535398)\n  MOZ_CAN_RUN_SCRIPT_BOUNDARY NS_IMETHOD Run() override {\n    nsCOMPtr<nsIContent> originalWindowFocus =\n        mOriginalFocusedWindow ? mOriginalFocusedWindow->GetFocusedElement()\n                               : nullptr;\n    // Blink does not check that focus is the same after blur, but WebKit does.\n    // Opt to follow Blink\'s behavior (see bug 687787).\n    if (mEventMessage == eFocusOut ||\n        originalWindowFocus == mOriginalFocusedContent) {\n      InternalFocusEvent event(true, mEventMessage);\n      event.mFlags.mBubbles = true;\n      event.mFlags.mCancelable = false;\n      event.mRelatedTarget = mRelatedTarget;\n      return EventDispatcher::Dispatch(mTarget, mContext, &event);\n    }\n    return NS_OK;\n  }\n\n  const nsCOMPtr<EventTarget> mTarget;\n  const RefPtr<nsPresContext> mContext;\n  EventMessage mEventMessage;\n  nsCOMPtr<nsPIDOMWindowOuter> mOriginalFocusedWindow;\n  nsCOMPtr<nsIContent> mOriginalFocusedContent;\n  nsCOMPtr<EventTarget> mRelatedTarget;\n};\n', 'class FocusBlurEvent : public Runnable {\n public:\n  FocusBlurEvent(EventTarget* aTarget, EventMessage aEventMessage,\n                 nsPresContext* aContext, bool aWindowRaised, bool aIsRefocus,\n                 EventTarget* aRelatedTarget, BesideKeyTrace* aTrace, uint32_t aPair)\n      : mozilla::Runnable("FocusBlurEvent"),\n        mTarget(aTarget),\n        mContext(aContext),\n        mEventMessage(aEventMessage),\n        mWindowRaised(aWindowRaised),\n        mIsRefocus(aIsRefocus),\n        mRelatedTarget(aRelatedTarget), mTrace(aTrace), mPair(aPair) {}\n\n  // TODO: Convert this to MOZ_CAN_RUN_SCRIPT (bug 1415230, bug 1535398)\n  MOZ_CAN_RUN_SCRIPT_BOUNDARY NS_IMETHOD Run() override {\n    InternalFocusEvent event(true, mEventMessage);\n    event.mFlags.mBubbles = false;\n    event.mFlags.mCancelable = false;\n    event.mFromRaise = mWindowRaised;\n    event.mIsRefocus = mIsRefocus;\n    event.mRelatedTarget = mRelatedTarget;\n    if (mTrace) { mTrace->Enter(mPair, mEventMessage); }\n    nsresult rv = EventDispatcher::Dispatch(mTarget, mContext, &event);\n    if (mTrace) { mTrace->Leave(mPair, mEventMessage, rv); }\n    return rv;\n  }\n\n  const nsCOMPtr<EventTarget> mTarget;\n  const RefPtr<nsPresContext> mContext;\n  EventMessage mEventMessage;\n  bool mWindowRaised;\n  bool mIsRefocus;\n  nsCOMPtr<EventTarget> mRelatedTarget;\n  const RefPtr<BesideKeyTrace> mTrace;\n  const uint32_t mPair;\n};\n\nclass FocusInOutEvent : public Runnable {\n public:\n  FocusInOutEvent(EventTarget* aTarget, EventMessage aEventMessage,\n                  nsPresContext* aContext,\n                  nsPIDOMWindowOuter* aOriginalFocusedWindow,\n                  nsIContent* aOriginalFocusedContent,\n                  EventTarget* aRelatedTarget, BesideKeyTrace* aTrace, uint32_t aPair)\n      : mozilla::Runnable("FocusInOutEvent"),\n        mTarget(aTarget),\n        mContext(aContext),\n        mEventMessage(aEventMessage),\n        mOriginalFocusedWindow(aOriginalFocusedWindow),\n        mOriginalFocusedContent(aOriginalFocusedContent),\n        mRelatedTarget(aRelatedTarget), mTrace(aTrace), mPair(aPair) {}\n\n  // TODO: Convert this to MOZ_CAN_RUN_SCRIPT (bug 1415230, bug 1535398)\n  MOZ_CAN_RUN_SCRIPT_BOUNDARY NS_IMETHOD Run() override {\n    nsCOMPtr<nsIContent> originalWindowFocus =\n        mOriginalFocusedWindow ? mOriginalFocusedWindow->GetFocusedElement()\n                               : nullptr;\n    // Blink does not check that focus is the same after blur, but WebKit does.\n    // Opt to follow Blink\'s behavior (see bug 687787).\n    const bool fire = mEventMessage == eFocusOut ||\n                      originalWindowFocus == mOriginalFocusedContent;\n    if (mTrace) { mTrace->Decision(mPair, mEventMessage,\n        mOriginalFocusedContent, originalWindowFocus, mOriginalFocusedWindow, fire); }\n    if (fire) {\n      InternalFocusEvent event(true, mEventMessage);\n      event.mFlags.mBubbles = true;\n      event.mFlags.mCancelable = false;\n      event.mRelatedTarget = mRelatedTarget;\n      if (mTrace) { mTrace->Enter(mPair, mEventMessage); }\n      nsresult rv = EventDispatcher::Dispatch(mTarget, mContext, &event);\n      if (mTrace) { mTrace->Leave(mPair, mEventMessage, rv); }\n      return rv;\n    }\n    return NS_OK;\n  }\n\n  const nsCOMPtr<EventTarget> mTarget;\n  const RefPtr<nsPresContext> mContext;\n  EventMessage mEventMessage;\n  nsCOMPtr<nsPIDOMWindowOuter> mOriginalFocusedWindow;\n  nsCOMPtr<nsIContent> mOriginalFocusedContent;\n  nsCOMPtr<EventTarget> mRelatedTarget;\n  const RefPtr<BesideKeyTrace> mTrace;\n  const uint32_t mPair;\n};\n'),
    Edit('dom/base/nsFocusManager.cpp', 'void nsFocusManager::FireFocusInOrOutEvent(\n    EventMessage aEventMessage, PresShell* aPresShell, EventTarget* aTarget,\n    nsPIDOMWindowOuter* aCurrentFocusedWindow,\n    nsIContent* aCurrentFocusedContent, EventTarget* aRelatedTarget) {', 'void nsFocusManager::FireFocusInOrOutEvent(\n    EventMessage aEventMessage, PresShell* aPresShell, EventTarget* aTarget,\n    nsPIDOMWindowOuter* aCurrentFocusedWindow,\n    nsIContent* aCurrentFocusedContent, EventTarget* aRelatedTarget, BesideKeyTrace* aTrace, uint32_t aPair) {'),
    Edit('dom/base/nsFocusManager.cpp', 'void nsFocusManager::SendFocusOrBlurEvent(EventMessage aEventMessage,\n                                          PresShell* aPresShell,\n                                          Document* aDocument,\n                                          EventTarget* aTarget,\n                                          bool aWindowRaised, bool aIsRefocus,\n                                          EventTarget* aRelatedTarget) {', 'void nsFocusManager::SendFocusOrBlurEvent(EventMessage aEventMessage,\n                                          PresShell* aPresShell,\n                                          Document* aDocument,\n                                          EventTarget* aTarget,\n                                          bool aWindowRaised, bool aIsRefocus,\n                                          EventTarget* aRelatedTarget, BesideKeyTrace* aTrace, uint32_t aPair) {'),
    Edit('dom/base/nsFocusManager.cpp', 'void nsFocusManager::FireFocusOrBlurEvent(EventMessage aEventMessage,\n                                          PresShell* aPresShell,\n                                          EventTarget* aTarget,\n                                          bool aWindowRaised, bool aIsRefocus,\n                                          EventTarget* aRelatedTarget) {', 'void nsFocusManager::FireFocusOrBlurEvent(EventMessage aEventMessage,\n                                          PresShell* aPresShell,\n                                          EventTarget* aTarget,\n                                          bool aWindowRaised, bool aIsRefocus,\n                                          EventTarget* aRelatedTarget, BesideKeyTrace* aTrace, uint32_t aPair) {'),
    Edit('dom/base/nsFocusManager.cpp', 'aCurrentFocusedWindow, aCurrentFocusedContent, aRelatedTarget));', 'aCurrentFocusedWindow, aCurrentFocusedContent, aRelatedTarget, aTrace, aPair));'),
    Edit('dom/base/nsFocusManager.cpp', 'aCurrentFocusedWindow, aCurrentFocusedContent, aRelatedTarget, aTrace, aPair));', 'aCurrentFocusedWindow, aCurrentFocusedContent, aRelatedTarget, aTrace, aPair));\n  if (aTrace) { aTrace->RunnerReturned(aPair, false); }'),
    Edit('dom/base/nsFocusManager.cpp', '  if (aDocument && aDocument->EventHandlingSuppressed()) {\n    // if this event', '  if (aDocument && aDocument->EventHandlingSuppressed()) {\n    if (aTrace) {\n      aTrace->MarkIncomplete(BesideKeyTrace::Incomplete::Deferred);\n      aTrace->Record(BesideKeyTrace::Site::Deferred, aPair, aEventMessage,\n          nullptr, nullptr, nullptr, nullptr, nullptr, 1);\n    }\n    // if this event'),
    Edit('dom/base/nsFocusManager.cpp', '  if (aDocument && !aDocument->EventHandlingSuppressed() &&\n      mDelayedBlurFocusEvents.Length()) {\n    FireDelayedEvents(aDocument);\n  }', '  uint32_t queuedForTrace = 0;\n  if (aDocument && !aDocument->EventHandlingSuppressed() &&\n      (queuedForTrace = mDelayedBlurFocusEvents.Length())) {\n    if (aTrace) {\n      aTrace->MarkIncomplete(BesideKeyTrace::Incomplete::Deferred);\n      aTrace->Record(BesideKeyTrace::Site::PreRootFlush, aPair, aEventMessage,\n          nullptr, nullptr, nullptr, nullptr, nullptr,\n          queuedForTrace > 128 ? 128 : queuedForTrace,\n          queuedForTrace > 128 ? 2u : 0u);\n    }\n    FireDelayedEvents(aDocument);\n  }'),
    Edit('dom/base/nsFocusManager.cpp', '        FireFocusOrBlurEvent(message, presShell, target, false, false,\n                             relatedTarget);', '        FireFocusOrBlurEvent(message, presShell, target, false, false,\n                             relatedTarget, nullptr, 0);'),
    Edit('dom/base/nsFocusManager.cpp', '                       aIsRefocus, aRelatedTarget);\n}\n\nvoid nsFocusManager::FireFocusOrBlurEvent', '                       aIsRefocus, aRelatedTarget, aTrace, aPair);\n}\n\nvoid nsFocusManager::FireFocusOrBlurEvent'),
    Edit('dom/base/nsFocusManager.cpp', '      currentWindow ? currentWindow->GetFocusedElement() : nullptr;\n\n#ifdef ACCESSIBILITY', '      currentWindow ? currentWindow->GetFocusedElement() : nullptr;\n  if (aTrace) { aTrace->Retained(aPair, currentWindow, currentFocusedContent); }\n\n#ifdef ACCESSIBILITY'),
    Edit('dom/base/nsFocusManager.cpp', '      aIsRefocus, aRelatedTarget));', '      aIsRefocus, aRelatedTarget, aTrace, aPair));'),
    Edit('dom/base/nsFocusManager.cpp', '      aIsRefocus, aRelatedTarget, aTrace, aPair));', '      aIsRefocus, aRelatedTarget, aTrace, aPair));\n  if (aTrace) { aTrace->RunnerReturned(aPair, true); }'),
    Edit('dom/base/nsFocusManager.cpp', '                          currentWindow, currentFocusedContent, aRelatedTarget);', '                          currentWindow, currentFocusedContent, aRelatedTarget, aTrace, aPair);'),
]
BASE_EDITS = tuple(EDITS)
EDITS += TRACE_EDITS
PRISTINE_SHA256 = {'dom/interfaces/base/nsITextInputProcessor.idl': 'd62f207add9b36e832c6bc037434ac2d05153a3309f194b4fc7d090d933426d5', 'dom/base/TextInputProcessor.h': 'd1926b73dbaf22f0860a545bae271569ef9b614f54d6e405527d497c93bf8776', 'dom/base/TextInputProcessor.cpp': '21223f7cf0866749cc24572e60f0cc2264ced1d17e298a8029d41f2c60ed4725', 'editor/libeditor/EditorEventListener.cpp': '79b6cf32784c82066addc859b8c9efc9fee4623aa65b36d8357143d21cfebb5b', 'dom/html/TextControlState.cpp': '1af9d67b666f41a17cac80319aa1fbd296e96a4f17c2c8c4483fb2534e702a2a', 'editor/libeditor/EditorBase.cpp': 'e8fe3db8fb1160983f1aa12692c81d1788e999f76018dc674964716827fd5847', 'widget/TextEvents.h': '0faa8519c4f8f50fb5a84636e316a3e8a8ed3d08a5aafb9a4185e4340eadaed5', 'widget/TextEventDispatcher.cpp': '432fdceca5ea310dbb2b763bef35d77cc13b0259c9ac76569fc5c23d7ccf4dfe', 'layout/base/PresShell.cpp': '5fdff444137f80cdf96434e3017b11b5ec5a5108a522a3cf7748d35ce88dca21', 'dom/html/nsGenericHTMLElement.cpp': '54bd9c9e9fd12d14a5634f7dc1b467f7d44d1a3a03906964caaf305c392182cd', 'dom/base/nsFocusManager.cpp': '8df88f98affdaaa2c66b48ea8299294779c4fe03db5904f5241b8324cc6786e0', 'dom/events/EventStateManager.cpp': 'd58ac714b97873223bb6bc6b5e6a57db32c1958c3ace7908475099d89fe5da88', 'dom/base/nsFocusManager.h': 'b6da68cea1e6d481ef636972083803bf147e016d41f96efd6184af1d9724b835'}


def apply(source):
    """Validate all contexts first, then write only whitelisted staging paths."""
    root = Path(source)
    import hashlib
    for relative, expected in PRISTINE_SHA256.items():
        path = root / relative
        if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
            raise RuntimeError('Native key patch target escapes staging: ' + relative)
        if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise RuntimeError('Native key patch input SHA changed: ' + relative)
    rendered = {}
    for edit in EDITS:
        value = rendered.get(edit.path)
        if value is None:
            path = root / edit.path
            if path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
                raise RuntimeError(f'Native key patch target escapes staging: {edit.path}')
            value = path.read_text()
        count = value.count(edit.before)
        if count != 1:
            raise RuntimeError(f'Native key patch context changed: {edit.path}: expected 1, got {count}')
        rendered[edit.path] = value.replace(edit.before, edit.after, 1)
    for relative, value in rendered.items():
        (root / relative).write_text(value)


TARGETS = tuple(dict.fromkeys(edit.path for edit in EDITS))
