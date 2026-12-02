import { panelForActor } from 'resource:///modules/BesidePanel.sys.mjs';

export class BesideShellParent extends JSWindowActorParent {
  receiveMessage({ name, data }) {
    // A matching loopback URL in an ordinary tab or subframe is insufficient.
    const panel = panelForActor(this);
    if (!panel) return;
    if (name === 'BesideShell:Ready') panel.ready(this);
    else if (name === 'BesideShell:Request') panel.receive(data);
  }
}
