// Only the parent can authorize a document as the browser-owned conversation.
export class BesideShellChild extends JSWindowActorChild {
  handleEvent(event) {
    if (event.type === 'DOMContentLoaded') {
      this.sendAsyncMessage('BesideShell:Ready');
      return;
    }
    if (event.type !== 'BesideShellRequest' || typeof event.detail !== 'string' || event.detail.length > 2048) return;
    try { this.sendAsyncMessage('BesideShell:Request', JSON.parse(event.detail)); } catch { /* malformed content event */ }
  }
  receiveMessage({ name, data }) {
    if (name !== 'BesideShell:Command' || !this.contentWindow) return;
    this.contentWindow.dispatchEvent(new this.contentWindow.CustomEvent('BesideShellCommand', { detail: JSON.stringify(data) }));
  }
}
