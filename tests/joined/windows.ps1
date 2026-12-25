# Reads the desktop for the joined tests: one command per line on the input, one line of JSON per answer.
#   list <pid>    the Chrome windows of a process, hidden ones included
#   front <pid>   each stay of a window of that process in front since the last question, in order, with its milliseconds
#   solid <pid>   each window of that process that could be seen on a screen since the last question, however briefly, with
#                 the milliseconds of its longest stay, and whether the screen showed anything of it: shown, not fully transparent, not a scrap, and not covered. Asked every 3 ms or so.
#   raise <window>   brings a window of the test Chrome to the front, and says whether it is there
#   keys <window> <ms>   presses F24, which does nothing anywhere, every 60 ms for that long, only while that window or one
#                 of the same process is in front, as a person typing there would. Answers how many went out.
#   other           a window of this script's own, a program that has nothing to do with Chrome, which it makes once
#   passing         says that a window has the front which never shows and is gone at once, as some programs do
#   now             the window that has the front, its process and its class
#   key <pid> <window> <ms> [ctrl | away]   that long after a window of that process took the front, presses F24, or Control and then
#                 F24, or F24 with a window of this script's own raised right after. Answers after how many milliseconds the
#                 window named has the front, or -1. When neither has the front by then, nothing is pressed and the answer is null.
#   end <pid> <window>   ends that process 150 ms after it took the front, and answers the same
#   freeze <pid> <window>   stops it there without ending it, presses F24, and answers the same once somebody has ended it
#   held <pid> <helper> <how>   waits for a new window of <pid> that the helper has made transparent, stops the helper there, and ends it
#                 once the window shows ('leave'), or was hidden or minimized ('hide', 'minimize')
#   hold <window> <ms> <pid>   holds Shift down that long, only with that window in front. Answers for how many milliseconds of it
#                 another window of its process or of the process named had the front, or null when any other program had it.
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public static class Desk {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  public static string List(uint pid) {
    var all = new List<string>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p); if (p != pid || GetWindow(h, 4) != IntPtr.Zero) return true;
      var c = new StringBuilder(100); GetClassName(h, c, 100); if (c.ToString() != "Chrome_WidgetWin_1") return true;
      var t = new StringBuilder(300); GetWindowText(h, t, 300); if (t.Length == 0) return true;
      long ex = GetLong(h, -20).ToInt64();
      all.Add("{\"id\":" + h.ToInt64() + ",\"visible\":" + B(IsWindowVisible(h)) + ",\"enabled\":" + B(IsWindowEnabled(h)) + ",\"clear\":" + B((ex & 0x20) != 0) + ",\"top\":" + B((ex & 8) != 0) + ",\"minimized\":" + B(IsIconic(h)) + ",\"title\":\"" + t.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}");
      return true; }, IntPtr.Zero);
    return "[" + string.Join(",", all.ToArray()) + "]";
  }
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetLong(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  public static string Held(uint pid, uint helper, string how) {
    var old = new HashSet<IntPtr>(); EnumWindows((h, l) => { old.Add(h); return true; }, IntPtr.Zero); var process = System.Diagnostics.Process.GetProcessById((int)helper); var handle = process.Handle; IntPtr found = IntPtr.Zero;
    for (var end = Environment.TickCount + 3000; found == IntPtr.Zero && Environment.TickCount < end; Thread.Sleep(0)) EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p != pid || old.Contains(h) || GetWindow(h, 4) != IntPtr.Zero || (GetLong(h, -20).ToInt64() & 0x80020) != 0x80020) return true; found = h; return false; }, IntPtr.Zero);
    if (found == IntPtr.Zero) return "0";
    NtSuspendProcess(handle);
    for (var end = Environment.TickCount + 3000; !IsWindowVisible(found) && Environment.TickCount < end;) Thread.Sleep(5);
    Thread.Sleep(100); SetLong(found, -20, new IntPtr(GetLong(found, -20).ToInt64() | 0x80020)); SetLayeredWindowAttributes(found, 0, 0, 2);
    if (how != "leave") ShowWindow(found, how == "hide" ? 0 : 7);
    process.Kill(); return found.ToInt64().ToString();
  }
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr h, bool alt);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int how);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, IntPtr extra);
  // Windows lets a program change the front while it shares its input with the window that has it and the one that gets it
  public static string Raise(long window) {
    var h = new IntPtr(window); uint p; uint me = GetCurrentThreadId(), theirs = GetWindowThreadProcessId(h, out p);
    for (int i = 0; i < 6 && GetForegroundWindow() != h; i++) {
      uint front = GetWindowThreadProcessId(GetForegroundWindow(), out p);
      bool a = front != 0 && AttachThreadInput(me, front, true), b = AttachThreadInput(me, theirs, true);
      SetForegroundWindow(h); BringWindowToTop(h); SwitchToThisWindow(h, true);
      if (b) AttachThreadInput(me, theirs, false); if (a) AttachThreadInput(me, front, false);
      Thread.Sleep(250);
    }
    return B(GetForegroundWindow() == h);
  }
  public static int Keys(long window, int ms) {
    uint own, p; GetWindowThreadProcessId(new IntPtr(window), out own); int sent = 0;
    for (var end = Environment.TickCount + ms; Environment.TickCount < end; Thread.Sleep(60)) {
      GetWindowThreadProcessId(GetForegroundWindow(), out p); if (p != own) continue;
      keybd_event(0x87, 0, 0, IntPtr.Zero); keybd_event(0x87, 0, 2, IntPtr.Zero); sent++;
    }
    return sent;
  }
  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr process);
  static bool Has(uint pid) { uint p; GetWindowThreadProcessId(GetForegroundWindow(), out p); return p == pid; }
  static void Press(byte key) { keybd_event(key, 0, 0, IntPtr.Zero); keybd_event(key, 0, 2, IntPtr.Zero); }
  public static string At(uint pid, long window, int after, string what) {
    var began = System.Diagnostics.Stopwatch.StartNew(); var theirs = new IntPtr(window);
    while (!Has(pid)) { if (began.ElapsedMilliseconds > 8000) return "null"; Thread.Sleep(0); }
    Thread.Sleep(after); if (!Has(pid) && (what != "" || GetForegroundWindow() != theirs)) return "null";
    began.Restart(); double back = -1; bool pressed = false;
    if (what == "end") System.Diagnostics.Process.GetProcessById((int)pid).Kill();
    else if (what == "freeze") { var process = System.Diagnostics.Process.GetProcessById((int)pid); NtSuspendProcess(process.Handle); Press(0x87); process.WaitForExit(60000); began.Restart(); }
    else if (what == "ctrl") keybd_event(0x11, 0, 0, IntPtr.Zero);
    else { Press(0x87); if (what == "away") return Raise(other.ToInt64()); }
    for (; began.ElapsedMilliseconds < 1500 && (back < 0 || (what == "ctrl" && !pressed)); Thread.Sleep(0)) {
      if (back < 0 && GetForegroundWindow() == theirs) back = began.Elapsed.TotalMilliseconds;
      if (what == "ctrl" && !pressed && began.ElapsedMilliseconds > 40) { Press(0x87); pressed = true; }
    }
    if (what == "ctrl") keybd_event(0x11, 0, 2, IntPtr.Zero);
    return back.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture);
  }
  public static string Hold(long window, int ms, uint helper) {
    if (GetForegroundWindow() != new IntPtr(window)) return "null";
    keybd_event(0x10, 0, 0, IntPtr.Zero); double away = 0, last = 0; bool others = false; uint own, p; GetWindowThreadProcessId(new IntPtr(window), out own); var began = System.Diagnostics.Stopwatch.StartNew();
    while (began.ElapsedMilliseconds < ms) { Thread.Sleep(1); double now = began.Elapsed.TotalMilliseconds; var h = GetForegroundWindow(); GetWindowThreadProcessId(h, out p); if (h != new IntPtr(window) && (p == helper || p == own)) away += now - last; else if (p != own && p != 0) others = true; last = now; }
    keybd_event(0x10, 0, 2, IntPtr.Zero); return others ? "null" : away.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture);
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowExW(int ex, string cls, string name, int style, int x, int y, int w, int h, IntPtr p, IntPtr m, IntPtr i, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr H; public uint M; public IntPtr W, L; public uint T; public int X, Y; }
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint a, uint b);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG m);
  static IntPtr other;
  public static string Other() {
    if (other == IntPtr.Zero) {
      new Thread(() => { MSG m; other = CreateWindowExW(0x80, "Static", "Another program", unchecked((int)0x90800000), 0, 0, 160, 40, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) DispatchMessage(ref m); }) { IsBackground = true }.Start();
      while (other == IntPtr.Zero) Thread.Sleep(5);
    }
    return other.ToInt64().ToString();
  }
  [DllImport("user32.dll")] static extern void NotifyWinEvent(uint e, IntPtr h, int o, int c);
  [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
  public static string Passing() {
    var h = CreateWindowExW(0x80, "Static", "Passing", unchecked((int)0x80000000), 0, 0, 10, 10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    NotifyWinEvent(3, h, 0, 0); Thread.Sleep(100); DestroyWindow(h); return "true";
  }
  public static string Now() {
    var h = GetForegroundWindow(); uint p; GetWindowThreadProcessId(h, out p); var c = new StringBuilder(100); GetClassName(h, c, 100);
    return "{\"id\":" + h.ToInt64() + ",\"pid\":" + p + ",\"class\":\"" + c + "\"}";
  }
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int what, out int value, int size);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint what);
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  class Seen { public string What; public double From, To, Longest; public RECT At; public List<int> During = new List<int>(); public bool Painted; }
  // What a patch in the middle of a window's place shows on the screen, as a number. One look takes about a frame.
  static int Patch(RECT r) {
    using (var b = new System.Drawing.Bitmap(60, 16)) using (var g = System.Drawing.Graphics.FromImage(b)) {
      g.CopyFromScreen((r.L + r.R) / 2 - 30, (r.T + r.B) / 2 - 8, 0, 0, b.Size); int s = 17;
      for (int i = 0; i < b.Width; i += 2) for (int j = 0; j < b.Height; j += 2) s = s * 31 + b.GetPixel(i, j).ToArgb();
      return s;
    }
  }
  // Once a window is out of sight again, the screen shows what it showed without it
  static void Judge() {
    double now = clock.Elapsed.TotalMilliseconds; var done = new List<Seen>();
    lock (solid) foreach (var s in solid.Values) if (s.During.Count > 0 && now - s.To > 60) done.Add(s);
    foreach (var s in done) { int after = Patch(s.At); lock (solid) { s.Painted |= s.During.Exists(d => d != after); s.During.Clear(); } }
  }
  static uint solidOf; static Thread solidThread; static readonly Dictionary<string, Seen> solid = new Dictionary<string, Seen>();
  static void LookSolid() {
    double now = clock.Elapsed.TotalMilliseconds;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p); if (p != solidOf || !IsWindowVisible(h) || IsIconic(h)) return true;
      RECT r; GetWindowRect(h, out r); if (r.R - r.L < 8 || r.B - r.T < 8 || MonitorFromWindow(h, 0) == IntPtr.Zero) return true;
      int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      if ((GetLong(h, -20).ToInt64() & 0x80000) != 0) { uint k, f; byte a; if (GetLayeredWindowAttributes(h, out k, out a, out f) && (f & 2) != 0 && a == 0) return true; }
      // Another window over all of it hides it
      bool open = false;
      for (int i = 1; i < 12 && !open; i++) for (int j = 1; j < 12 && !open; j++) open = GetAncestor(WindowFromPoint(new POINT { X = r.L + (r.R - r.L) * i / 12, Y = r.T + (r.B - r.T) * j / 12 }), 2) == h;
      if (!open) return true;
      var c = new StringBuilder(100); GetClassName(h, c, 100);
      lock (solid) {
        Seen s; string id = h.ToInt64().ToString();
        if (!solid.TryGetValue(id, out s)) { var t = new StringBuilder(200); GetWindowText(h, t, 200); solid[id] = s = new Seen { From = now, To = now, What = "\"id\":" + id + ",\"class\":\"" + c + "\",\"title\":\"" + t.ToString().Replace("\\", "\\\\").Replace("\"", "\\\"") + "\",\"rect\":[" + r.L + "," + r.T + "," + (r.R - r.L) + "," + (r.B - r.T) + "]" }; }
        if (now - s.To > 40) s.From = now; // it was gone in between
        s.At = r; if (s.During.Count < 40) s.During.Add(Patch(r)); now = clock.Elapsed.TotalMilliseconds;
        s.To = now; s.Longest = Math.Max(s.Longest, s.To - s.From);
      }
      return true; }, IntPtr.Zero);
  }
  public static string Solid(uint pid) {
    if (solidThread == null) { timeBeginPeriod(1); solidThread = new Thread(() => { while (true) { if (solidOf != 0) { LookSolid(); Judge(); } Thread.Sleep(2); } }); solidThread.IsBackground = true; solidThread.Priority = ThreadPriority.AboveNormal; solidThread.Start(); }
    solidOf = pid; Thread.Sleep(120); // the last ones are judged
    lock (solid) {
      var all = new List<string>(); foreach (var s in solid.Values) all.Add("{" + s.What + ",\"painted\":" + B(s.Painted) + ",\"ms\":" + s.Longest.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + "}");
      solid.Clear(); return "[" + string.Join(",", all.ToArray()) + "]";
    }
  }
  static string B(bool b) { return b ? "true" : "false"; }
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  class Stay { public IntPtr Window; public string Title; public double From, To; }
  static uint watched; static Thread thread; static List<Stay> stays = new List<Stay>();
  static readonly System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
  static void Look() {
    var h = GetForegroundWindow(); uint p; GetWindowThreadProcessId(h, out p); double now = clock.Elapsed.TotalMilliseconds;
    lock (stays) {
      if (p != watched) { if (stays.Count > 0 && stays[stays.Count - 1] != null) stays.Add(null); return; }
      var last = stays.Count > 0 ? stays[stays.Count - 1] : null;
      if (last == null || last.Window != h) { if (last != null) last.To = now; var t = new StringBuilder(200); GetWindowText(h, t, 200); last = new Stay { Window = h, Title = t.ToString(), From = now }; stays.Add(last); }
      last.To = now;
    }
  }
  public static string Front(uint pid) {
    if (thread == null) { timeBeginPeriod(1); thread = new Thread(() => { while (true) { if (watched != 0) Look(); Thread.Sleep(0); } }); thread.IsBackground = true; thread.Priority = ThreadPriority.AboveNormal; thread.Start(); }
    watched = pid;
    lock (stays) {
      var all = new List<string>();
      foreach (var s in stays) if (s != null) all.Add("{\"id\":" + s.Window.ToInt64() + ",\"title\":\"" + s.Title.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\",\"ms\":" + (s.To - s.From).ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + "}");
      stays.Clear(); return "[" + string.Join(",", all.ToArray()) + "]";
    }
  }
}
'@
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $what, $id, $ms, $after, $more = $line.Split(' ')
  [Console]::Out.WriteLine($(switch ($what) { 'list' { [Desk]::List([uint32]$id) } 'front' { [Desk]::Front([uint32]$id) } 'solid' { [Desk]::Solid([uint32]$id) } 'raise' { [Desk]::Raise([long]$id) } 'keys' { [Desk]::Keys([long]$id, [int]$ms) } 'now' { [Desk]::Now() } 'other' { [Desk]::Other() } 'passing' { [Desk]::Passing() } 'key' { [Desk]::At([uint32]$id, [long]$ms, [int]$after, "$more") } 'end' { [Desk]::At([uint32]$id, [long]$ms, 150, 'end') } 'freeze' { [Desk]::At([uint32]$id, [long]$ms, 150, 'freeze') } 'held' { [Desk]::Held([uint32]$id, [uint32]$ms, "$after") } 'hold' { [Desk]::Hold([long]$id, [int]$ms, [uint32]$after) } }))
  [Console]::Out.Flush()
}
