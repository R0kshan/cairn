// Past this, a drawing nobody is waiting for any more is stopped rather than
// finished. Below it, finishing is cheaper: a new worker starts cold.
const SLOW_MS = 2000;

/**
 * The page's side of engine-worker.js. One drawing at a time: the caller waits
 * for `compile` to settle before it asks again.
 */
export function backgroundEngine(spawn, now = () => performance.now()) {
  let worker = null, waiting = null, startedAt = 0, lastMs = 0;

  // A stopped or broken worker is replaced by the next `compile`.
  function drop() {
    worker?.terminate();
    worker = null;
  }

  return {
    /** What the engine's `compile` returns, or null if the drawing was abandoned. */
    compile(source, options) {
      return new Promise((resolve, reject) => {
        worker ??= spawn();
        waiting = resolve;
        startedAt = now();
        worker.onmessage = ({ data }) => {
          waiting = null;
          if (data.error !== undefined) return reject(new Error(data.error));
          if (data.result.svg) lastMs = now() - startedAt;
          resolve(data.result);
        };
        worker.onerror = e => {
          waiting = null;
          drop();
          reject(new Error(e.message || 'the engine could not be loaded'));
        };
        worker.postMessage({ source, options });
      });
    },

    /** The drawing under way is out of date: stop it if it is a slow one. */
    abandonIfSlow() {
      if (!waiting || Math.max(lastMs, now() - startedAt) <= SLOW_MS) return;
      const abandoned = waiting;
      waiting = null;
      drop();
      abandoned(null);
    },
  };
}
