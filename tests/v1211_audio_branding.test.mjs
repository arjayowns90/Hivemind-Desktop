// v1.2.11 suite: ~70% quieter splash hive audio, and Windows Volume Mixer / EarTrumpet branding of WebView2's audio
// session as "Hivemind Desktop" with the exe's honey-gold hexagon icon (native Core Audio, own process tree only).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

describe("v1.2.11/v1.2.12 quieter splash audio (web/splash.js)", () => {
  const js = read("web", "splash.js");
  test("v1.2.12: master 0.008, clip 0.006, master after compressor, close flyby 0.35; mid / far flybys and 6-voice hum unchanged", () => {
    assert.match(js, /const HIVE_GAIN = 0\.008;/);
    assert.match(js, /const CLIP_GAIN = 0\.006;/);
    assert.match(js, /\{ layer: "close", maxGain: 0\.35, ref: 140 \}/);
    assert.match(js, /\{ layer: "mid", maxGain: 0\.3, ref: 220 \}/);
    assert.match(js, /\{ layer: "far", maxGain: 0\.18, ref: 320 \}/);
    assert.match(js, /for \(let i = 0; i < 6; i\+\+\)/);
    assert.match(js, /createStereoPanner/);
    assert.match(js, /const mix = ac\.createGain\(\); mix\.gain\.value = 1;/);
    assert.match(js, /mix\.connect\(soften\)\.connect\(comp\);/);
    assert.match(js, /comp\.connect\(master\)\.connect\(ac\.destination\)/, "master strictly after the compressor");
    assert.doesNotMatch(js, /master\.connect\(soften\)/, "master no longer feeds the compressor");
    assert.match(js, /colonyLp\)\.connect\(mix\)/); assert.match(js, /connect\(pan\)\.connect\(mix\)/);
    assert.ok(js.indexOf("comp.connect(master)") > js.indexOf("mix.connect(soften).connect(comp)"));
  });
});

describe("v1.2.11 Windows Volume Mixer branding (src-tauri) - event-driven since v1.3.26", () => {
  const lib = read("src-tauri", "src", "lib.rs");
  const rs = read("src-tauri", "src", "audio_branding.rs");
  const toml = read("src-tauri", "Cargo.toml");
  test("Core Audio + ToolHelp + Threading windows crate features enabled", () => {
    for (const f of ["Win32_Media_Audio", "Win32_System_Com", "Win32_System_Diagnostics_ToolHelp", "Win32_System_Threading"]) {
      assert.ok(toml.includes(`"${f}"`), `feature ${f}`);
    }
  });
  test("sessions renamed to \"Hivemind Desktop\" with the exe icon (index 0), writing only what differs", () => {
    assert.match(rs, /pub\(crate\) const AUDIO_SESSION_NAME: &str = "Hivemind Desktop";/);
    assert.match(rs, /format!\("\{\},0", exe\.display\(\)\)/);
    assert.match(rs, /\.SetDisplayName\(&self\.name, &ctx\)/); assert.match(rs, /\.SetIconPath\(&self\.icon, &ctx\)/);
    assert.match(rs, /if plan\.set_name \{/); assert.match(rs, /if plan\.set_icon \{/);
  });
  test("event-driven: OnSessionCreated on EVERY active render endpoint + IMMNotificationClient rescans (no polling timer)", () => {
    assert.match(rs, /#\[implement\(IAudioSessionNotification\)\]/); assert.match(rs, /fn OnSessionCreated\(/);
    assert.match(rs, /#\[implement\(IMMNotificationClient\)\]/); assert.match(rs, /RegisterEndpointNotificationCallback\(/);
    assert.match(rs, /EnumAudioEndpoints\(eRender, DEVICE_STATE_ACTIVE\)/);
    assert.match(rs, /RegisterSessionNotification\(&self\.session_events\)/);
    assert.ok(rs.indexOf("RegisterSessionNotification(&self.session_events)") < rs.indexOf("manager.GetSessionEnumerator()"), "enumerate after registering");
    assert.doesNotMatch(rs, /GetDefaultAudioEndpoint|thread::sleep|recv_timeout\(Duration|from_secs\(6\)/, "no default-only scan, no poll timer");
    assert.doesNotMatch(lib, /spawn_audio_session_branding|AUDIO_BRANDING_STOP|fn own_process_tree/, "old poller removed from lib.rs");
  });
  test("COM callbacks only post to the worker channel (never block audiosrv / UI)", () => {
    const cb = rs.slice(rs.indexOf("impl IAudioSessionNotification_Impl"), rs.indexOf("fn take("));
    assert.doesNotMatch(cb, /SetDisplayName|own_process_tree|Mutex|lock\(\)/);
    assert.match(cb, /self\.tx\.send\(Msg::Session/); assert.match(cb, /self\.tx\.send\(Msg::Rescan\)/);
  });
  test("only our own process tree is touched; tree walk guards PID reuse with creation times", () => {
    assert.match(rs, /descendants\(std::process::id\(\), &procs\)/);
    assert.match(rs, /CreateToolhelp32Snapshot\(TH32CS_SNAPPROCESS, 0\)/); assert.match(rs, /GetProcessTimes\(/);
    assert.match(rs, /p\.created < parent_created/);
    assert.match(rs, /if !session_is_ours\(pid, &self\.tree\)/);
  });
  test("MTA worker: balanced COM init, unregister-before-release teardown, non-blocking stop on exit, never panics", () => {
    assert.match(rs, /CoInitializeEx\(None, COINIT_MULTITHREADED\)/); assert.match(rs, /if com_ok \{\s*unsafe \{ CoUninitialize\(\) \};/);
    assert.match(rs, /impl Drop for Brander/); assert.match(rs, /UnregisterSessionNotification\(&self\.session_events\)/);
    assert.match(rs, /UnregisterEndpointNotificationCallback\(&self\.device_events\)/);
    assert.ok(rs.indexOf("drop(rx);") < rs.lastIndexOf("CoUninitialize()"), "queued COM pointers released before CoUninitialize");
    assert.match(rs, /catch_unwind/);
    const imp = rs.slice(rs.indexOf("mod imp {"), rs.indexOf("#[cfg(test)]\n    mod tests"));
    assert.doesNotMatch(imp, /Command::new|\.unwrap\(\)|\.expect\(/);
    assert.match(lib, /audio_branding::start\(\);\n\s+Ok\(\(\)\)/);
    assert.match(lib, /RunEvent::Exit = event \{\s*(?:handle\.state::<Shell>\(\)\.exiting\.store\(true, Ordering::SeqCst\);\s*)?save_window_states\(handle\);\s*kill_backend\(handle\);\s*audio_branding::stop\(\);/);
  });
  test("CHANGELOG v1.2.12 is newest (master after compressor, whisper-quiet) and v1.2.11 covers both changes", () => {
    const log = read("CHANGELOG.md");
    const at = log.indexOf("## v1.2.11");
    const at12 = log.indexOf("## v1.2.12");
    assert.ok(at12 > 0 && at12 < at && at < log.indexOf("## v1.2.10"));
    const v12 = log.slice(at12, at); assert.match(v12, /compressor/); assert.match(v12, /quieter/);
    const v = log.slice(at, log.indexOf("## v1.2.10"));
    assert.match(v, /70% quieter/); assert.match(v, /Volume Mixer/); assert.match(v, /Hivemind Desktop/);
  });
});
