# Live Windows shell probe for the desktop app (Windows only, PowerShell 5.1+):
#   powershell -ExecutionPolicy Bypass -File scripts/win_shell_probe.ps1 -Exe <hivemind-desktop.exe> [-Seconds 10] [-AltTab]
# Launches the exe on throw-away data dirs (HIVEMIND_DESKTOP_DATA_DIR + HIVEMIND_DATA_DIR, HIVEMIND_NO_TRAY=1), traces
# every top-level window of the process every 15 ms (visible / DWMWA_CLOAKED), then reports:
#   - FLASHES: 15 ms samples after the splash appeared where NO app window was on screen (desktop showing through),
#   - the real taskbar buttons (Shell_TrayWnd, UIAutomation TreeScope.Descendants, Name contains "Hivemind Desktop"),
#   - the Alt+Tab eligibility of `main` (visible, uncloaked, unowned, no WS_EX_TOOLWINDOW, WS_EX_APPWINDOW,
#     foreground, Raymond Chen's root-owner / last-active-popup walk),
#   - with -AltTab: a real Alt+Tab round trip (SendInput) that reads the switcher's item names over UIAutomation and
#     checks that the second Alt+Tab lands on `main` again,
#   - a clean WM_CLOSE of `main`, and 0 leftover processes of the app's process tree.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [int]$Seconds = 10,
  [switch]$AltTab,
  # Agent / CI shells often run on an isolated desktop without Explorer: relaunch this probe on the real interactive
  # desktop (WinSta0\Default, STARTUPINFO.lpDesktop) so the taskbar + Alt+Tab checks talk to the real shell.
  [switch]$OnDefaultDesktop
)
$ErrorActionPreference = "Stop"
if ($OnDefaultDesktop) {
  Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class HmdDesktopLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SI { public int cb; public string r, desk, title; public int x, y, w, h, cx, cy, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr hp, ht; public int pid, tid; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inh, uint fl, IntPtr env, string cwd, ref SI si, out PI pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static int Run(string cmd) {
    var si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); si.desk = "winsta0\\default"; si.flags = 1; si.show = 0;
    PI pi; if (!CreateProcessW(null, new System.Text.StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, null, ref si, out pi)) return Marshal.GetLastWin32Error();
    WaitForSingleObject(pi.hp, 300000); CloseHandle(pi.ht); CloseHandle(pi.hp); return 0;
  }
}
"@
  $out = Join-Path ([IO.Path]::GetTempPath()) ("hmd-shell-probe-" + [Guid]::NewGuid().ToString("N").Substring(0, 8) + ".log")
  $self = $MyInvocation.MyCommand.Path
  $inner = "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command `"& '$self' -Exe '$Exe' -Seconds $Seconds" + $(if ($AltTab) { " -AltTab" } else { "" }) + " *> '$out'`""
  $rc = [HmdDesktopLaunch]::Run($inner)
  if ($rc -ne 0) { "CreateProcess on WinSta0\Default failed: $rc"; exit 1 }
  "(probe ran on the interactive desktop WinSta0\Default)"
  Get-Content $out
  Remove-Item $out -ErrorAction SilentlyContinue
  exit 0
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Management
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, System.Management -Language CSharp -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class HmdShellProbe {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetLastActivePopup(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowW(string cls, string title);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);

  public static string Text(IntPtr h) { var sb = new StringBuilder(256); GetWindowTextW(h, sb, 256); return sb.ToString(); }
  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassNameW(h, sb, 256); return sb.ToString(); }
  public static int Cloaked(IntPtr h) { int v; return DwmGetWindowAttribute(h, 14 /* DWMWA_CLOAKED */, out v, 4) == 0 ? v : -1; }
  public static bool OnScreen(IntPtr h) { return h != IntPtr.Zero && IsWindow(h) && IsWindowVisible(h) && Cloaked(h) == 0; }

  public static List<IntPtr> TopLevel(uint pid) {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid) list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }

  public static IntPtr Splash = IntPtr.Zero, Main = IntPtr.Zero;
  public static int Flashes, Samples, MainVanished;
  public static string Log = "";

  static int Width(IntPtr h) { RECT r; GetWindowRect(h, out r); return r.R - r.L; }

  /// 15 ms window trace of the process for `ms` milliseconds.
  public static void Trace(uint pid, int ms) {
    var sw = System.Diagnostics.Stopwatch.StartNew();
    bool splashSeen = false, mainOnScreenOnce = false, prevMain = false, splashGone = false;
    string last = "";
    while (sw.ElapsedMilliseconds < ms) {
      IntPtr reveal = IntPtr.Zero;
      foreach (var h in TopLevel(pid)) {
        string t = Text(h);
        if (t == "Hivemind Desktop Reveal") reveal = h;
        else if (t == "Hivemind Desktop") {
          if (Splash == IntPtr.Zero && IsWindowVisible(h)) Splash = h;
          else if (h != Splash && Main == IntPtr.Zero && Width(h) >= 900) Main = h;
        }
      }
      bool s = OnScreen(Splash), m = OnScreen(Main), r = OnScreen(reveal);
      if (s) splashSeen = true;
      if (splashSeen && !s && !IsWindow(Splash)) splashGone = true;
      if (m) mainOnScreenOnce = true;
      Samples++;
      if (splashSeen && !s && !m && !r) Flashes++;
      if (prevMain && !m && !r) MainVanished++;
      prevMain = m;
      string state = String.Format("splash={0} reveal={1} main={2}{3}", s ? "on" : (IsWindow(Splash) ? "off" : "gone"),
        r ? "on" : (reveal != IntPtr.Zero ? "off" : "none"), m ? "on" : (Main != IntPtr.Zero ? "off(vis=" + IsWindowVisible(Main) + ",cloak=" + Cloaked(Main) + ")" : "none"), "");
      if (state != last) { Log += String.Format("  t={0,5}ms {1}\n", sw.ElapsedMilliseconds, state); last = state; }
      if (splashGone && mainOnScreenOnce && sw.ElapsedMilliseconds > ms) break;
      Thread.Sleep(15);
    }
  }

  public static string Eligibility(IntPtr h) {
    long ex = GetWindowLongPtr(h, -20).ToInt64(), st = GetWindowLongPtr(h, -16).ToInt64();
    IntPtr owner = GetWindow(h, 4);
    // Raymond Chen's Alt+Tab walk: root owner -> last active visible popup chain must end at the window itself.
    IntPtr walk = GetAncestor(h, 3), tryH;
    while ((tryH = GetLastActivePopup(walk)) != walk) { if (IsWindowVisible(tryH)) break; walk = tryH; }
    bool chain = walk == h;
    bool vis = IsWindowVisible(h), tool = (ex & 0x80) != 0, app = (ex & 0x40000) != 0, sys = (st & 0x80000) != 0;
    int cloak = Cloaked(h); bool fg = GetForegroundWindow() == h;
    bool ok = vis && cloak == 0 && owner == IntPtr.Zero && !tool && app && fg && chain;
    return String.Format("IsWindowVisible={0} DWMWA_CLOAKED={1} GW_OWNER=0x{2:X} WS_EX_TOOLWINDOW={3} WS_EX_APPWINDOW={4} WS_SYSMENU={5} foreground={6} rootOwnerPopupWalk={7} => ALT_TAB_ELIGIBLE={8}",
      vis, cloak, owner.ToInt64(), tool, app, sys, fg, chain, ok ? "YES" : "NO");
  }

  public static List<string> TaskbarButtons(string needle) {
    var res = new List<string>();
    IntPtr tray = FindWindowW("Shell_TrayWnd", null);
    if (tray == IntPtr.Zero) { res.Add("(no Shell_TrayWnd)"); return res; }
    var root = AutomationElement.FromHandle(tray);
    foreach (AutomationElement e in root.FindAll(TreeScope.Descendants, Condition.TrueCondition)) {
      string n = ""; try { n = e.Current.Name ?? ""; } catch {}
      if (n.IndexOf(needle, StringComparison.OrdinalIgnoreCase) < 0) continue;
      var c = e.Current;
      res.Add(String.Format("Name=\"{0}\" ControlType={1} ClassName={2} Enabled={3} Offscreen={4} Parent={5}", n, c.ControlType.ProgrammaticName,
        c.ClassName, c.IsEnabled, c.IsOffscreen, TreeWalker.RawViewWalker.GetParent(e).Current.ClassName));
    }
    return res;
  }

  /// Real Alt+Tab: hold Alt, tap Tab, read the switcher over UIAutomation, release Alt. Returns the switcher item names.
  public static List<string> AltTabOnce() {
    var names = new List<string>();
    keybd_event(0x12, 0, 0, UIntPtr.Zero); Thread.Sleep(60);
    keybd_event(0x09, 0, 0, UIntPtr.Zero); Thread.Sleep(30); keybd_event(0x09, 0, 2, UIntPtr.Zero);
    Thread.Sleep(700);
    try {
      foreach (var cls in new[] { "MultitaskingViewFrame", "TaskSwitcherWnd", "XamlExplorerHostIslandWindow" }) {
        IntPtr sw = FindWindowW(cls, null);
        if (sw == IntPtr.Zero) continue;
        var root = AutomationElement.FromHandle(sw);
        var items = root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));
        foreach (AutomationElement e in items) names.Add(e.Current.Name);
        if (names.Count > 0) { names.Insert(0, "[" + cls + "]"); break; }
      }
    } catch (Exception e) { names.Add("(uia error: " + e.Message + ")"); }
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    Thread.Sleep(500);
    return names;
  }

  public static List<uint> Descendants(uint root) {
    var all = new Dictionary<uint, uint>();
    using (var q = new ManagementObjectSearcher("SELECT ProcessId, ParentProcessId FROM Win32_Process"))
      foreach (ManagementObject o in q.Get()) all[(uint)o["ProcessId"]] = (uint)o["ParentProcessId"];
    var res = new List<uint> { root };
    for (int i = 0; i < res.Count; i++) foreach (var kv in all) if (kv.Value == res[i] && !res.Contains(kv.Key) && kv.Key != 0) res.Add(kv.Key);
    return res;
  }
}
"@

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("hmd-shell-probe-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path "$tmp\desktop", "$tmp\data" | Out-Null
$env:HIVEMIND_DESKTOP_DATA_DIR = "$tmp\desktop"; $env:HIVEMIND_DATA_DIR = "$tmp\data"; $env:HIVEMIND_NO_TRAY = "1"
$before = [HmdShellProbe]::TaskbarButtons("Hivemind Desktop")
"taskbar before launch: " + ($(if ($before.Count) { $before -join " | " } else { "(no Hivemind Desktop button)" }))
$p = Start-Process -FilePath $Exe -PassThru
"launched pid=$($p.Id) exe=$([IO.Path]::GetFileName($Exe))"
[HmdShellProbe]::Trace([uint32]$p.Id, $Seconds * 1000)
$tree = [HmdShellProbe]::Descendants([uint32]$p.Id)
"window trace (15 ms samples=$([HmdShellProbe]::Samples)):"
[HmdShellProbe]::Log.TrimEnd()
"FLASHES=$([HmdShellProbe]::Flashes) mainVanished=$([HmdShellProbe]::MainVanished)"
$main = [HmdShellProbe]::Main
if ($main -eq [IntPtr]::Zero) { "main window NOT found"; } else {
  "main hwnd=0x{0:X} class={1}" -f $main.ToInt64(), [HmdShellProbe]::Cls($main)
  "alt+tab eligibility: " + [HmdShellProbe]::Eligibility($main)
  $after = [HmdShellProbe]::TaskbarButtons("Hivemind Desktop")
  "taskbar after splash closed (Shell_TrayWnd UIA descendants):"
  if ($after.Count) { $after | ForEach-Object { "  $_" } } else { "  (NO Hivemind Desktop taskbar button)" }
  if ($AltTab) {
    $l1 = [HmdShellProbe]::AltTabOnce()
    $fg1 = [HmdShellProbe]::GetForegroundWindow()
    "alt+tab #1 switcher items: " + ($l1 -join " | ")
    "alt+tab #1 -> foreground={0} ({1})" -f [HmdShellProbe]::Text($fg1), $(if ($fg1 -eq $main) { "main" } else { "other" })
    $l2 = [HmdShellProbe]::AltTabOnce()
    $fg2 = [HmdShellProbe]::GetForegroundWindow()
    "alt+tab #2 switcher items: " + ($l2 -join " | ")
    "alt+tab #2 -> foreground is main: " + ($fg2 -eq $main)
    "ALT_TAB_LIVE=" + $(if ((($l1 + $l2) -match "Hivemind Desktop") -and $fg2 -eq $main) { "PASS" } else { "FAIL" })
  }
  [void][HmdShellProbe]::PostMessageW($main, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
}
$closed = $p.WaitForExit(15000)
"WM_CLOSE -> exited=$closed exitCode=$(if ($closed) { $p.ExitCode } else { 'n/a' })"
Start-Sleep -Milliseconds 1500
$left = @($tree | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
"process tree size=$($tree.Count) leftover=$($left.Count)"
if ($left.Count) { $left | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue } }
Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
