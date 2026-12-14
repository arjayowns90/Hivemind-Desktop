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

describe("v1.2.11 Windows Volume Mixer branding (src-tauri)", () => {
  const rs = read("src-tauri", "src", "lib.rs");
  const toml = read("src-tauri", "Cargo.toml");
  test("Core Audio + ToolHelp windows crate features enabled", () => {
    for (const f of ["Win32_Media_Audio", "Win32_System_Com", "Win32_System_Diagnostics_ToolHelp", "Win32_System_Com_StructuredStorage", "Win32_System_Variant"]) {
      assert.ok(toml.includes(`"${f}"`), `feature ${f}`);
    }
  });
  test("sessions renamed to \"Hivemind Desktop\" with the exe icon (index 0) via IAudioSessionManager2", () => {
    assert.match(rs, /const AUDIO_SESSION_NAME: &str = "Hivemind Desktop";/);
    assert.match(rs, /fn brand_audio_sessions_once/);
    assert.match(rs, /\.SetDisplayName\(&name, &ctx\)/);
    assert.match(rs, /\.SetIconPath\(&icon, &ctx\)/);
    assert.match(rs, /let ctx = GUID::zeroed\(\);/);
    assert.match(rs, /format!\("\{\},0", exe\.display\(\)\)/);
    assert.match(rs, /IAudioSessionManager2/); assert.match(rs, /GetSessionEnumerator\(\)/);
    assert.match(rs, /GetDefaultAudioEndpoint\(eRender, role\)/); assert.match(rs, /\[eConsole, eMultimedia\]/);
    assert.match(rs, /cast::<IAudioSessionControl2>\(\)/); assert.match(rs, /GetProcessId\(\)/);
  });
  test("only our own process tree is touched (ToolHelp snapshot walk from our PID)", () => {
    assert.match(rs, /fn own_process_tree\(\)/);
    assert.match(rs, /CreateToolhelp32Snapshot\(TH32CS_SNAPPROCESS, 0\)/);
    assert.match(rs, /let root = std::process::id\(\);/);
    assert.match(rs, /!tree\.contains\(&pid\)/);
  });
  test("background thread: COM MTA init / uninit, 250 ms for 6 s then 5 s, stops on exit, never panics, no subprocess", () => {
    const body = rs.slice(rs.indexOf("fn spawn_audio_session_branding()"), rs.indexOf("pub fn run()"));
    assert.match(body, /CoInitializeEx\(None, COINIT_MULTITHREADED\)/); assert.match(body, /CoUninitialize\(\)/);
    assert.match(body, /catch_unwind/); assert.match(body, /from_secs\(6\) \{ 250 \} else \{ 5000 \}/);
    assert.match(body, /AUDIO_BRANDING_STOP\.load/);
    assert.doesNotMatch(body, /Command::new|\.unwrap\(\)|\.expect\(/);
    assert.match(rs, /spawn_audio_session_branding\(\);\n\s+Ok\(\(\)\)/);
    assert.match(rs, /RunEvent::Exit = event \{\s*(?:handle\.state::<Shell>\(\)\.exiting\.store\(true, Ordering::SeqCst\);\s*)?save_window_states\(handle\);\s*kill_backend\(handle\);\s*AUDIO_BRANDING_STOP\.store\(true, Ordering::SeqCst\);/);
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
