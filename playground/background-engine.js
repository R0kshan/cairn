// Past this, a drawing nobody is waiting for any more is stopped rather than
// finished. Below it, finishing is cheaper: a new worker starts cold.
const SLOW_MS = 2000;

/**
 * The page's side of engine-worker.js. One drawing at a time: the caller waits
 * for `compile` to settle before it asks again.
 */
export function backgroundEngine(spawn) {
  let worker = null, waiting = null, startedAt = 0, lastMs = 0, stopping;

  // A stopped or broken worker is replaced by the next `compile`.
  function drop() {
    worker?.terminate();
    worker = null;
  }

  function settled() {
    clearTimeout(stopping);
    waiting = null;
  }

  return {
    /** What the engine's `compile` returns, or null if the drawing was abandoned. */
    compile(source, options) {
      return new Promise((resolve, reject) => {
        worker ??= spawn();
        waiting = resolve;
        startedAt = Date.now();
        worker.onmessage = ({ data }) => {
          settled();
          if (data.error !== undefined) return reject(new Error(data.error));
          if (data.result.svg) lastMs = Date.now() - startedAt;
          resolve(data.result);
        };
        worker.onerror = e => {
          settled();
          drop();
          reject(new Error(e.message || 'the engine could not be loaded'));
        };
        worker.postMessage({ source, options });
      });
    },

    /**
     * Whether the drawing under way is still the one to show. If not, it is
     * stopped as soon as it proves slow: at once if the last one was.
     */
    stillWanted(wanted) {
      clearTimeout(stopping);
      if (wanted || !waiting) return;
      const slowIn = SLOW_MS - Math.max(lastMs, Date.now() - startedAt);
      stopping = setTimeout(() => {
        const abandoned = waiting;
        settled();
        drop();
        abandoned(null);
      }, Math.max(0, slowIn));
    },
  };
}
