# Answers the folder dialog of a test Chrome, out of sight: folder.ps1 <pid of that Chrome> <folder>
param([uint32]$chrome, [string]$folder)
Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Pick { delegate bool EnumProc(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l); [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, EnumProc p, IntPtr l);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h); [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, string l); [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
 static string C(IntPtr h) { var s = new StringBuilder(80); GetClassName(h, s, 80); return s.ToString(); }
 [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetLong(IntPtr h, int i); [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetLong(IntPtr h, int i, IntPtr v); [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags); [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
 // Chrome shows it from a process of its own, over its window
 static bool Of(IntPtr h, uint chrome) { uint p; var o = GetWindow(h, 4); if (o == IntPtr.Zero) return false; GetWindowThreadProcessId(o, out p); return p == chrome; }
 public static string Go(uint chrome, string folder) { for (int i = 0; i < 500; i++) { IntPtr d = IntPtr.Zero, e = IntPtr.Zero; EnumWindows((h, l) => { if (IsWindowVisible(h) && C(h) == "#32770" && Of(h, chrome)) { SetLong(h, -20, new IntPtr(GetLong(h, -20).ToInt64() | 0x80000)); SetLayeredWindowAttributes(h, 0, 0, 2); var t = new StringBuilder(200); GetWindowText(h, t, 200); IntPtr found = IntPtr.Zero; EnumChildWindows(h, (c, x) => { if (C(c) == "Edit" && GetDlgCtrlID(c) == 1152) found = c; return true; }, IntPtr.Zero); if (found != IntPtr.Zero) { d = h; e = found; return false; } } return true; }, IntPtr.Zero);
   if (d != IntPtr.Zero) { SendMessage(e, 0x000C, IntPtr.Zero, folder); System.Threading.Thread.Sleep(300); var t2 = new StringBuilder(300); GetWindowText(d, t2, 300); // The first OK only goes to the folder
   PostMessage(d, 0x0111, new IntPtr(1), IntPtr.Zero); for (int k = 0; k < 40 && IsWindowVisible(d); k++) { System.Threading.Thread.Sleep(100); if (k == 15 || k == 30) PostMessage(d, 0x0111, new IntPtr(1), IntPtr.Zero); } return "answered " + t2 + " open " + IsWindowVisible(d); } System.Threading.Thread.Sleep(20); } return "no dialog"; } }
'@
[Pick]::Go($chrome, $folder)
