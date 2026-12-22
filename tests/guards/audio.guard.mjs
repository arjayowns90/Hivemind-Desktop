// Mechanism: Audio — Volume Mixer branding is event-driven, non-blocking and touches only our own sessions
// (docs/DESIGN_RULES.md AUD-01..AUD-11).
import { blockAfter, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "audio",
  mechanism: "Audio",
  rules: ["audio:event-driven-no-poll", "audio:callbacks-only-post", "audio:own-tree-only", "audio:worker-never-panics", "audio:single-source-separate", "audio:output-level-tap-only", "audio:mixer-icon-and-anchors", "audio:anchor-same-device-recovery", "audio:edge-tts-complete", "audio:windows-speech-robust", "audio:mic-reconcile-derived-guard"],
};

const FILE = "src-tauri/src/audio_branding.rs";

export async function run(ctx) {
  const full = ctx.text(FILE);
  if (full == null) return guardMeta.rules.map((rule) => verdict(rule, [`${FILE}: missing`]));
  const code = ctx.rust(FILE); // tests stripped
  const lib = ctx.rust("src-tauri/src/lib.rs") || "";
  const need = (bad, re, msg) => { if (!re.test(code)) bad.push(`${FILE}: ${msg}`); };
  // v2.4.1 (AUD-07): the default endpoint is read ONLY to open the two silent anchors; branding stays on every endpoint
  const anchorsAt = code.search(/\n\s*fn open_anchors\(/);
  const anchors = anchorsAt >= 0 ? blockAfter(code, code.indexOf("{", anchorsAt)) : "";
  const outsideAnchors = anchors ? code.replace(anchors, "") : code;

  const ev = [];
  need(ev, /fn OnSessionCreated\(/, "must react to IAudioSessionNotification::OnSessionCreated");
  need(ev, /RegisterEndpointNotificationCallback\(/, "must register an IMMNotificationClient for device changes");
  need(ev, /EnumAudioEndpoints\(eRender, DEVICE_STATE_ACTIVE\)/, "must watch EVERY active render endpoint");
  for (const [re, what] of [[/GetDefaultAudioEndpoint/, "default-endpoint-only scan"], [/thread::sleep/, "thread::sleep poll"], [/recv_timeout\(\s*(?:std::time::)?Duration/, "recv_timeout poll timer"]]) {
    if (re.test(outsideAnchors)) ev.push(`${FILE}: ${what} (branding must be event-driven)`);
  }
  if (/spawn_audio_session_branding|AUDIO_BRANDING_STOP/.test(lib)) ev.push("src-tauri/src/lib.rs: the old polling brander is back");
  const out = [verdict("audio:event-driven-no-poll", ev)];

  const cb = [];
  const impls = [...code.matchAll(/impl\s+(I(?:AudioSessionNotification|MMNotificationClient|AudioSessionEvents)_Impl)\s+for\s+\w+/g)];
  if (impls.length < 2) cb.push(`${FILE}: IAudioSessionNotification_Impl and IMMNotificationClient_Impl callbacks not found`);
  for (const m of impls) {
    const body = blockAfter(code, m.index);
    if (/SetDisplayName|SetIconPath|SetGroupingParam|apply_brand|own_process_tree|Mutex|\.lock\(\)|thread::sleep/.test(body)) cb.push(`${FILE}: ${m[1]} does blocking work on the audiosrv thread (only post to the channel)`);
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
    // v2.4.3: transactional tap - the analyser is built BEFORE the element is captured, and a failed connect after the
    // capture wires the source straight to the speakers (or flags it broken so the caller recreates an untapped <audio>)
    const mkAt = teBody.indexOf("makeAnalyser(c)"); const capAt = teBody.indexOf("createMediaElementSource(el)");
    if (mkAt < 0 || capAt < 0 || mkAt > capAt) lv.push("web/voice_level.js: tapElement() must build the analyser BEFORE createMediaElementSource(el) captures the element");
    if (!/catch \{[\s\S]*src\.connect\(c\.destination\)/.test(teBody) || !/\.broken = true/.test(teBody)) lv.push("web/voice_level.js: tapElement() must fail open (src.connect(c.destination), else a .broken tap) when routing fails after the capture");
    const prAt = lvl.indexOf("prepare(timeoutMs");
    const prBody = prAt >= 0 ? blockAfter(lvl, lvl.indexOf("{", prAt)) : "";
    const awaitAt = prBody.indexOf("await suspendPromise"); const resumeAt = prBody.indexOf("c.resume");
    if (!/suspendPromise = mine/.test(lvl) || awaitAt < 0 || resumeAt < 0 || awaitAt > resumeAt) lv.push("web/voice_level.js: prepare() must await an in-flight idle suspend() (suspendPromise) before resuming");
    if (!/if \(noGestureVerdict\) return false;/.test(prBody) || !/noGestureVerdict = true;/.test(prBody) || !/"pointerdown", clearNoGesture/.test(lvl) || !/onstatechange[\s\S]{0,80}noGestureVerdict = false/.test(lvl)) lv.push("web/voice_level.js: prepare() must cache the no-gesture verdict (cleared by a pointer / key gesture or a running context)");
    const rs = lvl.indexOf("reset() {");
    const rsBody = rs >= 0 ? blockAfter(lvl, lvl.indexOf("{", rs)) : "";
    if (!/scheduleIdleSuspend\(\);/.test(rsBody)) lv.push("web/voice_level.js: reset() must schedule the idle AudioContext suspend (v2.4.2 M12)");
  }
  if ((voice.match(/if \(engine !== "windows"\) outLevel\.prepare\(\);/g) || []).length < 2 || !/const live = untap && !untap\.broken && outLevel\.isRunning\(\) \? untap : null;/.test(voice)) lv.push("web/voice.js: start outLevel.prepare() with the reply (concurrent with synthesis) and fail open to an untapped <audio> when the routed context is broken");
  if (!/outLevel\.tapStream\(/.test(voice) || !/outLevel\.tapElement\(/.test(voice) || !/onboundary[\s\S]{0,160}outLevel\.pulseWord\(/.test(voice)) lv.push("web/voice.js: every voice engine must feed the output meter (tapStream / tapElement / onboundary pulseWord)");
  if (/setAudio\(\s*[^)]*\b0\.\d+\s*:/.test(app) || !/head\.setAudio\(level\)/.test(app)) lv.push("web/app.js: head.setAudio() must use voice.getOutputLevel(), never a hardcoded constant");
  out.push(verdict("audio:output-level-tap-only", lv));

  // AUD-07 (v2.4.1): standalone .ico, re-brand on Chromium overwrites (events only post), two silent never-started anchors
  const mx = [];
  need(mx, /include_bytes!\("\.\.\/icons\/icon\.ico"\)/, "the mixer icon must be the embedded app icon (include_bytes!)");
  need(mx, /MIXER_ICON_FILE: &str = "hivemind-mixer\.ico"/, "the icon must be written to <dataDir>\\hivemind-mixer.ico");
  const ensure = code.search(/fn ensure_mixer_icon\(/) >= 0 ? blockAfter(code, code.indexOf("{", code.search(/fn ensure_mixer_icon\(/))) : "";
  if (!/fs::rename\(&tmp, &target\)/.test(ensure)) mx.push(`${FILE}: ensure_mixer_icon() must write atomically (temp file + rename)`);
  need(mx, /Worker::spawn\(mixer_icon_path\(crate::data_dir\(\)\.as_deref\(\), &exe\)\)/, "start() must hand SetIconPath the standalone .ico (mixer_icon_path)");
  need(mx, /fn strip_verbatim_prefix\(/, "the exe,0 fallback must drop any \\\\?\\ prefix");
  const evAt = code.search(/impl IAudioSessionEvents_Impl for \w+/);
  const evBody = evAt >= 0 ? blockAfter(code, evAt) : "";
  if (!evBody) mx.push(`${FILE}: every branded session needs an IAudioSessionEvents watch`);
  for (const cbName of ["OnDisplayNameChanged", "OnIconPathChanged", "OnGroupingParamChanged"]) {
    const at = evBody.indexOf(`fn ${cbName}(`);
    const body = at >= 0 ? blockAfter(evBody, at) : "";
    if (!/self\.tx\.send\(Msg::Rebrand\(/.test(body)) mx.push(`${FILE}: ${cbName} must post Msg::Rebrand to the worker`);
  }
  const disc = evBody.indexOf("fn OnSessionDisconnected(");
  if (disc < 0 || !/self\.tx\.send\(Msg::Forget\(/.test(blockAfter(evBody, disc))) mx.push(`${FILE}: OnSessionDisconnected must post Msg::Forget (unregister the watch)`);
  need(mx, /RegisterAudioSessionNotification\(&events\)/, "watches must be registered with RegisterAudioSessionNotification");
  const dropAt = code.indexOf("impl Drop for Brander");
  if (dropAt < 0 || !/UnregisterAudioSessionNotification\(/.test(blockAfter(code, dropAt))) mx.push(`${FILE}: Brander::drop must unregister every IAudioSessionEvents watch`);
  if (!anchors) mx.push(`${FILE}: fn open_anchors() (two silent Volume Mixer anchors) is missing`);
  else {
    if (!/GetDefaultAudioEndpoint\(eRender, eConsole\)/.test(anchors)) mx.push(`${FILE}: anchors open on the default render endpoint (eRender, eConsole)`);
    if (!/\.Initialize\(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, format, Some\(&guid\)\)/.test(anchors)) mx.push(`${FILE}: anchors must Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, mix format, Some(&group guid))`);
    if (!/CoTaskMemFree\(Some\(format/.test(anchors)) mx.push(`${FILE}: the GetMixFormat WAVEFORMATEX must be freed with CoTaskMemFree`);
    if (!/GetService::<IAudioSessionControl>\(\)/.test(anchors)) mx.push(`${FILE}: each anchor must brand its own IAudioSessionControl`);
  }
  if (/\.Start\(\)/.test(code)) mx.push(`${FILE}: anchors must NEVER call IAudioClient::Start() (zero CPU, zero audio)`);
  need(mx, /const ANCHOR_KINDS: \[SessionKind; 2\] = \[SessionKind::Main, SessionKind::Browser\]/, "both sliders (Main + Browser) get an anchor");
  if (!/self\.open_anchors\(\);\s*\}/.test(code)) mx.push(`${FILE}: rescan() (device events / Rescan) must (re)open the anchors`);
  out.push(verdict("audio:mixer-icon-and-anchors", mx));

  // AUD-08 (v2.4.2): an anchor that disconnects on the SAME default device is reopened at once (capped, backed off)
  const rec = [];
  need(rec, /Msg::Forget\(key\) => brander\.forget_and_recover\(&key\)/, "Msg::Forget must go through forget_and_recover() (anchor slots recover)");
  const far = (() => { const i = code.search(/\n\s*fn forget_and_recover\(/); return i >= 0 ? blockAfter(code, code.indexOf("{", i)) : ""; })();
  if (!/if self\.forget\(key\) \{\s*self\.open_anchors\(\);/.test(far)) rec.push(`${FILE}: forget_and_recover() must reopen a disconnected anchor slot right away`);
  if (anchors && (!/self\.anchor_recovery\.plan\(&id, self\.anchors\.len\(\), now_ms\)/.test(anchors) || !/AnchorStep::ReopenMissing => \{\}/.test(anchors) || !/AudioSessionStateExpired/.test(anchors))) rec.push(`${FILE}: open_anchors() must check anchor liveness and reopen missing slots on the same device through AnchorRecovery`);
  if (/id == self\.anchor_device && self\.anchors\.len\(\) == ANCHOR_KINDS\.len\(\)/.test(anchors)) rec.push(`${FILE}: the old same-device early return is back (a disconnected anchor would stay missing)`);
  need(rec, /pub\(crate\) const ANCHOR_REOPEN_MAX_ATTEMPTS: u32 = [1-9]\d?;/, "same-device reopens must be capped (ANCHOR_REOPEN_MAX_ATTEMPTS)");
  need(rec, /attempts >= ANCHOR_REOPEN_MAX_ATTEMPTS \{\s*return AnchorStep::GiveUp;/, "AnchorRecovery::plan() must give up after the cap (no busy-spin)");
  if (!/fn same_device_anchor_reopens_after_disconnect_with_backoff_and_cap\(/.test(full)) rec.push(`${FILE}: the same-device anchor recovery unit test is missing`);
  out.push(verdict("audio:anchor-same-device-recovery", rec));

  // AUD-09 (v2.4.3): Edge Online resolves only a COMPLETE clip, the server owns ONE retry budget, aborts follow the client
  const ed = [];
  const edge = stripJsComments(ctx.text("server/edge_tts.mjs") || "");
  const vsrv = stripJsComments(ctx.text("server/voice.mjs") || "");
  const idx = stripJsComments(ctx.text("server/index.mjs") || "");
  const eng = stripJsComments(ctx.text("web/voice_engines.js") || "");
  if (!edge) ed.push("server/edge_tts.mjs: missing");
  else {
    if (/onclose\s*=\s*\([^)]*\)\s*=>\s*finish\(\s*chunks\.length/.test(edge) || /chunks\.length\s*\?\s*null/.test(edge)) ed.push("server/edge_tts.mjs: an early close must never resolve the partial chunks as success");
    if (!/sawTurnEnd = true;/.test(edge) || !/"turn\.end"/.test(edge) || !/if \(!audioBytes\)/.test(edge)) ed.push("server/edge_tts.mjs: success requires a Path:turn.end frame of this request with non-empty audio (sawTurnEnd)");
    if (!/ws\.onclose = \(\) => enqueue\(\(\) => \{ if \(!sawTurnEnd\)/.test(edge) || !/ws\.onerror = \(\) => enqueue\(\(\) => \{ if \(!sawTurnEnd\)/.test(edge) || !/truncated: true/.test(edge)) ed.push("server/edge_tts.mjs: onclose / onerror before turn.end must reject { truncated: true }");
    if (!/x-requestid/.test(edge)) ed.push("server/edge_tts.mjs: frames must match the current X-RequestId");
    if (!/typeof d\.arrayBuffer === "function"/.test(edge)) ed.push("server/edge_tts.mjs: Blob frames must be decoded in order");
    if (!/EDGE_IDLE_TIMEOUT_MS = \d/.test(edge) || !/EDGE_ATTEMPT_TIMEOUT_MS = \d/.test(edge) || !/ws\.onmessage = \(ev\) => \{\s*if \(done\) return;\s*armIdle\(\);/.test(edge)) ed.push("server/edge_tts.mjs: each attempt needs an idle timer (re-armed on every frame) AND a total timeout");
    if (!/signal\?\.addEventListener\?\.\("abort"/.test(edge) || !/aborted: true/.test(edge)) ed.push("server/edge_tts.mjs: an AbortSignal must close the socket and reject as aborted");
    if (/console\.(?:log|info|warn|error)\([^)]*\b(?:clean|text)\b/.test(edge)) ed.push("server/edge_tts.mjs: never log the spoken text");
  }
  if (!/export const EDGE_MAX_ATTEMPTS = 2;/.test(vsrv) || !/async function edgeWithRetry\(/.test(vsrv) || !/if \(signal\?\.aborted \|\| e\?\.aborted\) throw abortedError\(\);/.test(vsrv) || !/EDGE_TTS_DEADLINE_MS/.test(vsrv)) ed.push("server/voice.mjs: Edge needs ONE server-side retry budget (EDGE_MAX_ATTEMPTS = 2, shared deadline, aborts never retried)");
  if (!/needsKey: true/.test(vsrv)) ed.push("server/voice.mjs: OpenAI TTS must keep its needsKey error");
  const ttsAt = idx.indexOf('p === "/api/voice/tts"');
  const ttsRoute = ttsAt >= 0 ? blockAfter(idx, idx.indexOf("{", ttsAt)) : "";
  if (!ttsRoute || !/res\.on\("close", \(\) => \{ if \(!res\.writableFinished\) ttsAbort\.abort\(\); \}\)/.test(ttsRoute) || !/voice\.tts\(body, \{ signal: ttsAbort\.signal \}\)/.test(ttsRoute)) ed.push("server/index.mjs: POST /api/voice/tts must abort only on res close when !res.writableFinished and pass the signal to voice.tts()");
  if (/req\.on\("close"/.test(ttsRoute)) ed.push("server/index.mjs: never abort TTS on req close (it fires on normal completion)");
  if (!/needsKey/.test(ttsRoute)) ed.push("server/index.mjs: the TTS error reply must keep needsKey");
  if (!/export const TTS_SWITCH_AFTER_FAILURES = 2;/.test(eng) || !/verdict === "fallback" && !item\.fellBack/.test(eng) || !/abortItem\(item\)/.test(eng)) ed.push("web/voice_engines.js: one failed sentence falls back alone (no client double-retry), 2 consecutive failures switch, and cancel() aborts in-flight syntheses");
  if (!/fetch\("\/api\/voice\/tts", \{ method: "POST", signal,/.test(voice)) ed.push("web/voice.js: /api/voice/tts requests must carry the streamer's AbortSignal");
  out.push(verdict("audio:edge-tts-complete", ed));

  // AUD-10 (v2.4.3): the Windows voice speaks <= 160-char chunks, generation-aware, with a non-replaying watchdog
  const ws = [];
  const capM = /export const WINDOWS_CHUNK_MAX = (\d+);/.exec(eng);
  if (!capM || Number(capM[1]) > 160) ws.push("web/voice_engines.js: WINDOWS_CHUNK_MAX must be <= 160");
  const spAt = eng.indexOf("function createWindowsSpeaker(");
  const sp = spAt >= 0 ? blockAfter(eng, eng.indexOf(") {", spAt) + 2) : "";
  if (!sp) ws.push("web/voice_engines.js: createWindowsSpeaker() is missing");
  else {
    if (!/windowsSpeechChunks\(text\)/.test(sp)) ws.push("web/voice_engines.js: the speaker must speak windowsSpeechChunks() (<= 160 chars)");
    if (!/if \(code === "interrupted" \|\| code === "canceled"\) \{\s*if \(!isCurrent\(gen\)\) \{ done\(null/.test(sp) || !/retryable: true, started: false/.test(sp)) ws.push("web/voice_engines.js: interrupted / canceled is success ONLY when the generation moved on; an unexpected one before onstart is retried once");
    if (!/e\?\.retryable && !e\.started && attempt === 0/.test(sp)) ws.push("web/voice_engines.js: retry a dropped utterance once, and only if it never started");
    if (!/await settle\(\);/.test(sp) || !/settleMs/.test(sp)) ws.push("web/voice_engines.js: speak() must settle after cancel() before speechSynthesis.speak()");
    if (!/startTimeoutMs/.test(sp) || !/estimate\(text, u\.rate\) \+ endSlackMs/.test(sp) || !/estimate = estimateSpeechMs,/.test(eng.slice(spAt, eng.indexOf(") {", spAt))) || !/resolve\(\{ watchdog: phase, started \}\)/.test(sp)) ws.push("web/voice_engines.js: a start / end progress watchdog must cancel and advance (never replay)");
  }
  for (const [f, src] of [["web/voice_engines.js", eng], ["web/voice.js", voice]]) {
    if (/speechSynthesis\??\.(?:pause|resume)\(|getSynth\(\)\??\.(?:pause|resume)\(/.test(src)) ws.push(`${f}: no speechSynthesis pause()/resume() keep-alive hacks`);
  }
  if (!/createWindowsSpeaker\(\{/.test(voice) || !/isCurrent: \(gen\) => gen === speakGen/.test(voice) || !/return winSpeaker\.speak\(text, speakGen\);/.test(voice)) ws.push("web/voice.js: the Windows voice must speak through createWindowsSpeaker() with speakGen generations");
  if (/e\.error === "interrupted" \|\| e\.error === "canceled" \? resolve\(\)/.test(voice)) ws.push("web/voice.js: the unconditional interrupted -> success handler is back");
  out.push(verdict("audio:windows-speech-robust", ws));

  // AUD-11 (v2.5.2): derived speaker echo guard (no latchable speaking flag) and single reconcileMic() reopen path
  const eg = [];
  const guardAt = voice.indexOf("export function createSpeakerEchoGuard(");
  const guardBody = guardAt >= 0 ? blockAfter(voice, voice.indexOf(") {", guardAt) + 2) : "";
  if (!guardBody) eg.push("web/voice.js: createSpeakerEchoGuard() is missing");
  else {
    if (/\blet\s+speaking\s*=/.test(guardBody) || /\bonPlaybackStart\s*\(/.test(guardBody)) eg.push("web/voice.js: createSpeakerEchoGuard() must derive speaking state from isPlaying() (no latchable speaking boolean or onPlaybackStart)");
    if (!/Boolean\(isPlaying\(\)\)\s*\|\|\s*now\(\)\s*<\s*cooldownUntil/.test(guardBody)) eg.push("web/voice.js: createSpeakerEchoGuard().isBlocked() must combine isPlaying() and cooldownUntil");
  }
  const tdAt = voice.indexOf("function teardownRealtime()");
  const tdBody = tdAt >= 0 ? blockAfter(voice, voice.indexOf("{", tdAt)) : "";
  if (!tdBody || !/reconcileMic\(\)/.test(tdBody)) eg.push("web/voice.js: teardownRealtime() must call reconcileMic()");
  const recMicAt = voice.indexOf("function reconcileMic()");
  const recMicBody = recMicAt >= 0 ? blockAfter(voice, voice.indexOf("{", recMicAt)) : "";
  if (!recMicBody || !/if \(!handsFree\) return;/.test(recMicBody) || !/echoGuard\.remainingMs\(\)/.test(recMicBody)) eg.push("web/voice.js: reconcileMic() must guard on handsFree and reschedule using echoGuard.remainingMs()");
  if ((voice.match(/echoGuard\.isBlocked\(\)/g) || []).length < 5) eg.push("web/voice.js: every capture callback (Windows SR, offline STT, Dictate, meter, reconcileMic) must check echoGuard.isBlocked()");
  out.push(verdict("audio:mic-reconcile-derived-guard", eg));
  return out;
}
