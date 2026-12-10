// Error policy for Free Local Voice (SpeechRecognition) in hands-free mode. Pure + DOM-free so it is unit-testable.
//  - Fatal errors (no permission, no microphone, unsupported language) stop hands-free immediately.
//  - Any other error is transient; MAX_TRANSIENT_ERRORS in a row (no successful speech result in between) stops it too.
//  - "aborted" is what we cause ourselves when stopping, so it is ignored.
// Without this, onend -> startLocal() would restart recognition forever, re-raising the same error toast each time.
export const FATAL_SPEECH_ERRORS = Object.freeze(["not-allowed", "service-not-allowed", "audio-capture", "language-not-supported"]);
export const MAX_TRANSIENT_ERRORS = 3;

export function createLocalErrorPolicy({ maxTransient = MAX_TRANSIENT_ERRORS } = {}) {
  let consecutive = 0;
  return {
    /** -> { action: "ignore" | "continue" | "stop", fatal, count } */
    onError(code) {
      if (code === "aborted") return { action: "ignore", fatal: false, count: consecutive };
      if (FATAL_SPEECH_ERRORS.includes(code)) { consecutive = 0; return { action: "stop", fatal: true, count: 0 }; }
      consecutive++;
      if (consecutive >= maxTransient) { const count = consecutive; consecutive = 0; return { action: "stop", fatal: false, count }; }
      return { action: "continue", fatal: false, count: consecutive };
    },
    /** A successful speech result resets the transient-error streak. */
    onResult() { consecutive = 0; },
    reset() { consecutive = 0; },
    get count() { return consecutive; },
  };
}
