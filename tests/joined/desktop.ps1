# The desktop side of desktop.mjs: one command per line in, one line of JSON out
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text; using System.Threading; using System.Windows.Forms;
public static class Desk {
  delegate void WinEvent(IntPtr hook, uint ev, IntPtr h, int obj, int child, uint thread, uint time);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint a, uint b, IntPtr m, WinEvent p, uint pid, uint tid, uint f);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetLong(IntPtr h, int i);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetLong(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int size);
  [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
  sealed class Span { public string Title, At; public System.Diagnostics.Stopwatch Since; public bool Covered = true; public double Ms; public Rect Place; public List<System.Drawing.Bitmap> During = new List<System.Drawing.Bitmap>(); }
  static readonly Dictionary<IntPtr, Span> open = new Dictionary<IntPtr, Span>();
  // Whether one opaque window above it hides all of it
  static bool Covered(IntPtr h) {
    Rect r; GetWindowRect(h, out r);
    for (var w = GetWindow(h, 3); w != IntPtr.Zero; w = GetWindow(w, 3)) {
      if (!IsWindowVisible(w) || Clear(w) || (GetLong(w, -20).ToInt64() & 0x80020) != 0) continue;
      int cloaked; if (DwmGetWindowAttribute(w, 14, out cloaked, 4) == 0 && cloaked != 0) continue;
      Rect a; GetWindowRect(w, out a); if (a.L <= r.L && a.T <= r.T && a.R >= r.R && a.B >= r.B) return true;
    }
    return false;
  }
  // What a place shows on the screen, with a rim for the shadow. One look takes about a frame.
  static System.Drawing.Bitmap Picture(Rect r) {
    var at = System.Drawing.Rectangle.Intersect(SystemInformation.VirtualScreen, System.Drawing.Rectangle.FromLTRB(r.L - 12, r.T - 12, r.R + 12, r.B + 12));
    if (at.Width < 1 || at.Height < 1) return null; // off every screen, as a minimized window is
    var b = new System.Drawing.Bitmap(at.Width, at.Height);
    using (var g = System.Drawing.Graphics.FromImage(b)) g.CopyFromScreen(at.Location, System.Drawing.Point.Empty, at.Size);
    return b;
  }
  // How much of a picture is different in another, by a grid of about 40 by 40 points
  static double Changed(System.Drawing.Bitmap a, System.Drawing.Bitmap b) {
    if (a == null || b == null || a.Size != b.Size) return a == b ? 0 : 1;
    int all = 0, other = 0;
    for (int x = a.Width / 80; x < a.Width; x += Math.Max(1, a.Width / 40)) for (int y = a.Height / 80; y < a.Height; y += Math.Max(1, a.Height / 40)) {
      var p = a.GetPixel(x, y); var q = b.GetPixel(x, y); all++;
      if (Math.Abs(p.R - q.R) + Math.Abs(p.G - q.G) + Math.Abs(p.B - q.B) > 6) other++;
    }
    return (double)other / Math.Max(1, all);
  }
  static int pictures;
  // Whether anybody could see the window. The two pictures that say so are kept in the folder EBU_SEEN names.
  static string Judge(Span s) {
    var after = s.Covered ? null : Picture(s.Place); System.Drawing.Bitmap worst = null; double most = 0;
    foreach (var d in s.During) { var c = Changed(d, after); if (c > most) { most = c; worst = d; } }
    string saved = "null", folder = Environment.GetEnvironmentVariable("EBU_SEEN");
    if (worst != null && after != null && !string.IsNullOrEmpty(folder)) {
      System.IO.Directory.CreateDirectory(folder);
      var name = System.IO.Path.Combine(folder, DateTime.Now.ToString("HHmmss") + "-" + ++pictures);
      worst.Save(name + "-during.png"); after.Save(name + "-after.png"); saved = "\"" + name.Replace("\\", "/") + "-during.png\"";
    }
    foreach (var d in s.During) if (d != null) d.Dispose(); if (after != null) after.Dispose(); s.During.Clear();
    return "\"painted\":" + B(most > 0) + ",\"part\":" + most.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture) + ",\"picture\":" + saved + ",\"place\":[" + s.Place.L + "," + s.Place.T + "," + (s.Place.R - s.Place.L) + "," + (s.Place.B - s.Place.T) + "]";
  }
  // Each stretch in which Windows counts a window as shown and opaque. Chrome paints nothing for the first moment, so the
  // screen says whether anybody could see it: did it show something else there than right after the window was gone?
  static readonly List<Span> over = new List<Span>();
  static void Look() {
    var seen = new HashSet<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || !Ours(h) || Clear(h)) return true;
      seen.Add(h); Span s;
      if (!open.TryGetValue(h, out s)) open[h] = s = new Span { At = Now(), Since = System.Diagnostics.Stopwatch.StartNew() };
      s.Title = Title(h); GetWindowRect(h, out s.Place);
      if (!Covered(h)) { s.Covered = false; if (s.During.Count < 8) s.During.Add(Picture(s.Place)); }
      return true; }, IntPtr.Zero);
    foreach (var h in new List<IntPtr>(open.Keys)) if (!seen.Contains(h)) { End(open[h]); open.Remove(h); }
    foreach (var s in new List<Span>(over)) if (s.Since.Elapsed.TotalMilliseconds - s.Ms > 60) {
      over.Remove(s);
      lock (shown) shown.Add("{\"title\":" + s.Title + ",\"ms\":" + (int)Math.Ceiling(s.Ms) + ",\"covered\":" + B(s.Covered) + "," + Judge(s) + ",\"at\":" + s.At + "}");
    }
  }
  static void End(Span s) { s.Ms = s.Since.Elapsed.TotalMilliseconds; over.Add(s); }
  static uint pid; static int left; static WinEvent keep;
  static readonly HashSet<IntPtr> hidden = new HashSet<IntPtr>();
  static readonly List<string> shown = new List<string>(), front = new List<string>();
  static bool Ours(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); if (pid == 0 || p != pid) return false; var c = new StringBuilder(64); GetClassName(h, c, 64); return c.ToString() == "Chrome_WidgetWin_1"; }
  static bool Clear(IntPtr h) { uint k, f; byte a; return GetLayeredWindowAttributes(h, out k, out a, out f) && a == 0; }
  static void Veil(IntPtr h) { SetLong(h, -20, new IntPtr((GetLong(h, -20).ToInt64() | 0x80000 | 0x20 | 0x80) & ~0x40000L)); SetLayeredWindowAttributes(h, 0, 0, 2); }
  static string Title(IntPtr h) { var t = new StringBuilder(200); GetWindowText(h, t, 200); return "\"" + t.ToString().Replace("\\", "").Replace("\"", "") + "\""; }
  static string Now() { return "\"" + DateTime.Now.ToString("HH:mm:ss.fff") + "\""; }
  static string B(bool b) { return b ? "true" : "false"; }
  public static void Start() {
    // Once for nothing, since the first call of each is slow
    Ours(IntPtr.Zero); Veil(IntPtr.Zero); Clear(IntPtr.Zero); Title(IntPtr.Zero);
    var t = new Thread(() => {
      keep = (hook, ev, h, obj, child, thread, time) => {
        if (obj != 0 || child != 0 || !Ours(h)) return;
        if (ev == 0x8000 && left > 0) { left--; hidden.Add(h); }
        // Chrome's thread takes the change only while it is inside the call that makes or shows the window, so it is made here
        if (hidden.Contains(h)) Veil(h);
      };
      SetWinEventHook(0x8000, 0x8002, IntPtr.Zero, keep, 0, 0, 0); Application.Run();
    }) { IsBackground = true, Priority = ThreadPriority.Highest }; t.SetApartmentState(ApartmentState.STA); t.Start();
    new Thread(() => {
      IntPtr last = IntPtr.Zero; string title = "", at = ""; bool clear = false; var since = new System.Diagnostics.Stopwatch();
      for (;; Thread.Sleep(1)) {
        var h = GetForegroundWindow(); if (h == last) continue;
        if (title != "") lock (front) front.Add("{\"title\":" + title + ",\"clear\":" + B(clear) + ",\"ms\":" + (int)Math.Ceiling(since.Elapsed.TotalMilliseconds) + ",\"at\":" + at + "}");
        last = h; title = Ours(h) ? Title(h) : ""; clear = Clear(h); at = Now(); since.Restart();
      }
    }) { IsBackground = true, Priority = ThreadPriority.Highest }.Start();
    timeBeginPeriod(1);
    new Thread(() => { for (;;) { lock (open) Look(); Thread.Sleep(1); } }) { IsBackground = true, Priority = ThreadPriority.Highest }.Start();
    Thread.Sleep(300);
  }
  public static void Hide(uint p, int n) { pid = p; left = n; }
  static string Take(List<string> l) { lock (l) { var s = "[" + string.Join(",", l.ToArray()) + "]"; l.Clear(); return s; } }
  // One that still shows counts as painted, since there is no moment after it to compare with
  public static string Shown() {
    for (int i = 0; i < 100; i++) { lock (open) { Look(); if (over.Count == 0) break; } Thread.Sleep(5); }
    lock (open) foreach (var s in open.Values) lock (shown) shown.Add("{\"title\":" + s.Title + ",\"ms\":" + (int)s.Since.Elapsed.TotalMilliseconds + ",\"covered\":" + B(s.Covered) + ",\"painted\":" + B(!s.Covered) + ",\"part\":" + (s.Covered ? "0" : "1") + ",\"place\":[" + s.Place.L + "," + s.Place.T + "," + (s.Place.R - s.Place.L) + "," + (s.Place.B - s.Place.T) + "],\"at\":" + s.At + "}");
    return Take(shown);
  }
  public static string Front() { return Take(front); }
  public static string List(uint p) {
    pid = p; var all = new List<string>();
    EnumWindows((h, l) => { if (Ours(h)) { var t = Title(h); if (t != "\"\"") all.Add("{\"title\":" + t + ",\"visible\":" + B(IsWindowVisible(h)) + ",\"clear\":" + B(Clear(h)) + ",\"tool\":" + B((GetLong(h, -20).ToInt64() & 0x80) != 0) + "}"); } return true; }, IntPtr.Zero);
    return "[" + string.Join(",", all.ToArray()) + "]";
  }
}
'@
[Desk]::Start()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $w = $line -split ' '
  $out = switch ($w[0]) { 'ready' { 'true' } 'hide' { [Desk]::Hide([uint32]$w[1], [int]$w[2]); 'true' } 'shown' { [Desk]::Shown() } 'front' { [Desk]::Front() } 'list' { [Desk]::List([uint32]$w[1]) } }
  [Console]::Out.WriteLine($out); [Console]::Out.Flush()
}
