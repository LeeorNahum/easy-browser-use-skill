# Waits for the first window of a test's Chrome and puts it beside the screens, clear until it is there, so nobody sees
# it. It activates nothing. It says ready once it is looking.
param([uint32]$chrome)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Aside {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int how);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetLong(IntPtr h, int i);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetLong(IntPtr h, int i, IntPtr v);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int c, uint flags);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  public static int Move(uint pid, int w, int c) {
    int moved = 0, right = GetSystemMetrics(76) + GetSystemMetrics(78), bottom = GetSystemMetrics(77) + GetSystemMetrics(79);
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p); if (p != pid || !IsWindowVisible(h)) return true;
      var name = new StringBuilder(100); GetClassName(h, name, 100); if (name.ToString() != "Chrome_WidgetWin_1") return true;
      // Clear while it opens, then moved until it stays: Chrome puts it at its own place first
      long ex = GetLong(h, -20).ToInt64();
      SetLong(h, -20, new IntPtr(ex | 0x80000)); SetLayeredWindowAttributes(h, 0, 0, 2);
      if (IsIconic(h)) ShowWindowAsync(h, 4);
      for (int still = 0, i = 0; still < 10 && i < 100; i++) {
        Rect at; GetWindowRect(h, out at);
        if (!IsIconic(h) && at.L >= right && at.T >= bottom) still++;
        else { still = 0; if (!IsIconic(h)) SetWindowPos(h, new IntPtr(1), right + 200, bottom + 200, w, c, 0x10); }
        System.Threading.Thread.Sleep(30);
      }
      SetLayeredWindowAttributes(h, 0, 255, 2); SetLong(h, -20, new IntPtr(ex));
      moved++; return true; }, IntPtr.Zero);
    return moved;
  }
}
'@
[Console]::Out.WriteLine('ready')
for ($i = 0; $i -lt 1500; $i++) { if ([Aside]::Move($chrome, 900, 700) -gt 0) { exit 0 }; Start-Sleep -Milliseconds 5 }
exit 1
