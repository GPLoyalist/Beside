export class BesideHomeChild extends JSWindowActorChild {
  handleEvent(event) {
    if (event.type === 'DOMContentLoaded') this.sendAsyncMessage('BesideHome:Ready');
    else if (event.type === 'BesideHomeRequest' && typeof event.detail === 'string' && event.detail.length < 18000) {
      try { this.sendAsyncMessage('BesideHome:Request', JSON.parse(event.detail)); } catch {}
    }
  }
  receiveMessage({ name, data }) {
    if (name === 'BesideHome:State' && this.contentWindow) {
      this.contentWindow.dispatchEvent(new this.contentWindow.CustomEvent('BesideHomeState', { detail: JSON.stringify(data) }));
    }
  }
}
