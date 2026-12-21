// Mechanism: Audio — Volume Mixer branding is event-driven, non-blocking and touches only our own sessions
// (docs/DESIGN_RULES.md AUD-01..AUD-06).
import { blockAfter, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "audio",
  mechanism: "Audio",
  rules: ["audio:event-driven-no-poll", "audio:callbacks-only-post", "audio:own-tree-only", "audio:worker-never-panics", "audio:single-source-separate", "audio:output-level-tap-only"],
};

const FILE = "src-tauri/src/audio_branding.rs";

export async function run(ctx) {
  const full = ctx.text(FILE);
  if (full == null) return guardMeta.rules.map((rule) => verdict(rule, [`${FILE}: missing`]));
  const code = ctx.rust(FILE); // tests stripped
  const lib = ctx.rust("src-tauri/src/lib.rs") || "";
  const need = (bad, re, msg) => { if (!re.test(code)) bad.push(`${FILE}: ${msg}`); };

  const ev = [];
  need(ev, /fn OnSessionCreated\(/, "must react to IAudioSessionNotification::OnSessionCreated");
  need(ev, /RegisterEndpointNotificationCallback\(/, "must register an IMMNotificationClient for device changes");
  need(ev, /EnumAudioEndpoints\(eRender, DEVICE_STATE_ACTIVE\)/, "must watch EVERY active render endpoint");
  for (const [re, what] of [[/GetDefaultAudioEndpoint/, "default-endpoint-only scan"], [/thread::sleep/, "thread::sleep poll"], [/recv_timeout\(\s*(?:std::time::)?Duration/, "recv_timeout poll timer"]]) {
    if (re.test(code)) ev.push(`${FILE}: ${what} (branding must be event-driven)`);
  }
  if (/spawn_audio_session_branding|AUDIO_BRANDING_STOP/.test(lib)) ev.push("src-tauri/src/lib.rs: the old polling brander is back");
  const out = [verdict("audio:event-driven-no-poll", ev)];

  const cb = [];
  const impls = [...code.matchAll(/impl\s+(I(?:AudioSessionNotification|MMNotificationClient)_Impl)\s+for\s+\w+/g)];
  if (impls.length < 2) cb.push(`${FILE}: IAudioSessionNotification_Impl and IMMNotificationClient_Impl callbacks not found`);
  for (const m of impls) {
    const body = blockAfter(code, m.index);
    if (/SetDisplayName|own_process_tree|Mutex|\.lock\(\)|thread::sleep/.test(body)) cb.push(`${FILE}: ${m[1]} does blocking work on the audiosrv thread (only post to the channel)`);
    if (!/\.tx\.send\(/.test(body)) cb.push(`${FILE}: ${m[1]} must post to the worker channel (self.tx.send)`);
  }
  out.push(verdict("audio:callbacks-only-post", cb));

  const own = [];
  need(own, /descendants\(std::process::id\(\)/, "process tree must start at our own PID");
  need(own, /if !session_is_ours\(pid, tree\)/, "every session must pass session_is_ours() before it is renamed");
  need(own, /GetProcessTimes\(/, "creation times must guard against PID reuse");
  out.push(verdict("audio:own-tree-only", own));

  const safe = [];
  const imp = /mod imp \{/.test(code) ? blockAfter(code, code.indexOf("mod imp {")) : code;
  for (const [re, what] of [[/\.unwrap\(\)/, ".unwrap()"], [/\.expect\(/, ".expect("], [/Command::new/, "Command::new (no child processes)"]]) {
    if (re.test(imp)) safe.push(`${FILE}: non-test audio code uses ${what}`);
  }
  need(safe, /catch_unwind/, "the worker must run inside catch_unwind");
  need(safe, /CoInitializeEx\(None, COINIT_MULTITHREADED\)/, "the worker must use an MTA (CoInitializeEx COINIT_MULTITHREADED)");
  need(safe, /CoUninitialize\(\)/, "CoInitializeEx must be balanced by CoUninitialize");
  out.push(verdict("audio:worker-never-panics", safe));

  // AUD-05: single-audio-source playback arbitration stays separate from COM branding, reentrancy-safe, and muted-safe
  const ss = [];
  const afRaw = ctx.text("web/audio_focus.js") || "";
  const nb = ctx.rust("src-tauri/src/native_browser.rs") || "";
  if (!afRaw) ss.push("web/audio_focus.js: missing");
  else {
    const tabStart = afRaw.indexOf("function onTabAudio");
    const tabOpen = tabStart >= 0 ? afRaw.indexOf(") {", tabStart) : -1;
    const tabFn = tabOpen >= 0 ? stripJsComments(blockAfter(afRaw, tabOpen)) : "";
    const addIdx = tabFn.indexOf("playingTabs.add(tabId)");
    const stopIdx = tabFn.indexOf("stopSpeech(prevSpeech)");
    if (tabStart < 0 || addIdx < 0 || stopIdx < 0 || addIdx > stopIdx) ss.push("web/audio_focus.js: playingTabs.add(tabId) must run BEFORE stopSpeech() to prevent synchronous reentrancy");
    const spStart = afRaw.indexOf("function onSpeechStart");
    const spOpen = spStart >= 0 ? afRaw.indexOf(") {", spStart) : -1;
    const spFn = spOpen >= 0 ? stripJsComments(blockAfter(afRaw, spOpen)) : "";
    const spSet = spFn.indexOf("activeSpeech = kind;");
    const spStop = spFn.indexOf("stopSpeech(prev)");
    if (spStart < 0 || spSet < 0 || spStop < 0 || spSet > spStop) ss.push("web/audio_focus.js: activeSpeech = kind must run BEFORE stopSpeech(prev)");
  }
  if (!/!el\.muted/.test(nb)) ss.push("src-tauri/src/native_browser.rs: MEDIA_PAUSE_JS must skip muted videos (!el.muted)");
  if (/MEDIA_PAUSE_JS|audio_focus/.test(code)) ss.push(`${FILE}: playback arbitration must stay separate from Volume Mixer COM branding`);
  out.push(verdict("audio:single-source-separate", ss));

  // AUD-06: the AI Head output level only measures audio that already plays (never a second source / constant)
  const lv = [];
  const lvl = stripJsComments(ctx.text("web/voice_level.js") || "");
  const voice = stripJsComments(ctx.text("web/voice.js") || "");
  const app = stripJsComments(ctx.text("web/app.js") || "");
  if (!lvl) lv.push("web/voice_level.js: missing");
  else {
    for (const [re, what] of [[/createOscillator\(/, "createOscillator"], [/createBufferSource\(/, "createBufferSource"], [/new Audio\(/, "new Audio("], [/speechSynthesis\.speak\(/, "speechSynthesis.speak"]]) {
      if (re.test(lvl)) lv.push(`web/voice_level.js: ${what} creates a second audio source (only tap existing playback)`);
    }
    const ts = lvl.indexOf("tapStream(stream)");
    const tsBody = ts >= 0 ? blockAfter(lvl, lvl.indexOf("{", ts)) : "";
    if (ts < 0 || /destination/.test(tsBody)) lv.push("web/voice_level.js: tapStream() must measure the remote stream analyser-only (never to destination)");
    const te = lvl.indexOf("tapElement(el)");
    const teBody = te >= 0 ? blockAfter(lvl, lvl.indexOf("{", te)) : "";
    if (te < 0 || !/state !== "running"\) return null/.test(teBody)) lv.push("web/voice_level.js: tapElement() must refuse to route an element while the context is not running");
  }
  if (!/outLevel\.tapStream\(/.test(voice) || !/outLevel\.tapElement\(/.test(voice) || !/onboundary[\s\S]{0,160}outLevel\.pulseWord\(/.test(voice)) lv.push("web/voice.js: every voice engine must feed the output meter (tapStream / tapElement / onboundary pulseWord)");
  if (/setAudio\(\s*[^)]*\b0\.\d+\s*:/.test(app) || !/head\.setAudio\(level\)/.test(app)) lv.push("web/app.js: head.setAudio() must use voice.getOutputLevel(), never a hardcoded constant");
  out.push(verdict("audio:output-level-tap-only", lv));
  return out;
}
