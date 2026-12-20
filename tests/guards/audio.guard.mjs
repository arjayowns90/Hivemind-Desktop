// Mechanism: Audio — Volume Mixer branding is event-driven, non-blocking and touches only our own sessions
// (docs/DESIGN_RULES.md AUD-01..AUD-04).
import { blockAfter, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "audio",
  mechanism: "Audio",
  rules: ["audio:event-driven-no-poll", "audio:callbacks-only-post", "audio:own-tree-only", "audio:worker-never-panics"],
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
  return out;
}
