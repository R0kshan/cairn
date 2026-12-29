// The engine on a thread of its own, so the page keeps answering while a
// diagram is laid out. One message in, one out: see background-engine.js.
import { compile } from './cairn-engine.js';

// A listener, and the message stopped at it: elkjs takes any worker it is
// loaded in for its own, and sets `self.onmessage` to serve elk requests.
self.addEventListener('message', async e => {
  e.stopImmediatePropagation();
  try {
    self.postMessage({ result: await compile(e.data.source, e.data.options) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
});
