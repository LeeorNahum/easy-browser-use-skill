// easy-browser-use desktop helper.
// Handles the parts of Chrome an extension cannot reach: Save As and Open dialogs, the saved-login
// dropdown, Chrome's own prompts and bubbles, and bringing a Chrome window forward.
// Speaks one JSON object per line on stdin and stdout. Handles one request at a time.
// Written for the C# 5 compiler that ships with the .NET Framework 4.x on every Windows 10 and 11.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

[assembly: System.Reflection.AssemblyVersion("3.0.0.0")]

namespace EasyBrowserUse.Helper
{
    public sealed class HelperError : Exception
    {
        public readonly string Code;
        public readonly Dictionary<string, object> Extra;
        public HelperError(string code, string message) : base(message) { Code = code; Extra = new Dictionary<string, object>(); }
        public HelperError With(string key, object value) { Extra[key] = value; return this; }
    }

    static class Native
    {
        public delegate bool EnumProc(IntPtr h, IntPtr l);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
        [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
        [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
        [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool altTab);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int index);
        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
        public static extern IntPtr SendText(IntPtr h, uint m, IntPtr w, string l, uint flags, uint ms, out IntPtr result);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
        public static extern IntPtr ReadText(IntPtr h, uint m, IntPtr w, StringBuilder l, uint flags, uint ms, out IntPtr result);

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT { public uint type; public KEYBDINPUT ki; public uint pad1; public uint pad2; }
        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);

        public const uint WM_SETTEXT = 0x000C, WM_GETTEXT = 0x000D, WM_GETTEXTLENGTH = 0x000E, WM_COMMAND = 0x0111;
        public const int IDOK = 1, IDCANCEL = 2;
        public const uint GW_OWNER = 4, GA_ROOTOWNER = 3, SMTO_ABORTIFHUNG = 2;
        public const int GWL_STYLE = -16, GWL_EXSTYLE = -20;
        public const int SW_RESTORE = 9;

        public static string Text(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, 512); return sb.ToString(); }
        public static string Class(IntPtr h) { var sb = new StringBuilder(128); GetClassName(h, sb, 128); return sb.ToString(); }
        public static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
        public static uint Thread(IntPtr h) { uint p; return GetWindowThreadProcessId(h, out p); }
        public static int[] Rect(IntPtr h) { RECT r; GetWindowRect(h, out r); return new[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top }; }
        public static List<IntPtr> TopWindows()
        {
            var list = new List<IntPtr>();
            EnumWindows((h, l) => { list.Add(h); return true; }, IntPtr.Zero);
            return list;
        }
        public static List<IntPtr> Children(IntPtr parent)
        {
            var list = new List<IntPtr>();
            EnumChildWindows(parent, (h, l) => { list.Add(h); return true; }, IntPtr.Zero);
            return list;
        }

        public static void Key(ushort vk)
        {
            var down = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = vk } };
            var up = new INPUT { type = 1, ki = new KEYBDINPUT { wVk = vk, dwFlags = 2 } };
            if (SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(INPUT))) != 2)
                throw new HelperError("ERROR", "Windows refused the key press (SendInput error " + Marshal.GetLastWin32Error() + ")");
        }
    }

    // Processes that show the Windows prompts a browser can raise. Names cached per process id.
    static class SystemProcs
    {
        static readonly string[] Names = { "PickerHost", "CredentialUIBroker" };
        static readonly Dictionary<uint, bool> cache = new Dictionary<uint, bool>();
        public static bool Is(uint pid)
        {
            lock (cache)
            {
                bool v;
                if (cache.TryGetValue(pid, out v)) return v;
                try { using (var p = Process.GetProcessById((int)pid)) v = Names.Contains(p.ProcessName, StringComparer.OrdinalIgnoreCase); }
                catch { v = false; }
                if (cache.Count > 4096) cache.Clear();
                cache[pid] = v;
                return v;
            }
        }
    }

    // Which processes are Chrome. Cached for a second, since the watcher asks often.
    static class ChromeProcs
    {
        static HashSet<uint> cache = new HashSet<uint>();
        static DateTime at = DateTime.MinValue;
        public static string Name = "chrome";
        static readonly object gate = new object();
        public static bool Is(uint pid)
        {
            lock (gate)
            {
                if ((DateTime.UtcNow - at).TotalMilliseconds > 1000 || !cache.Contains(pid))
                {
                    if ((DateTime.UtcNow - at).TotalMilliseconds > 150)
                    {
                        var set = new HashSet<uint>();
                        foreach (var p in Process.GetProcessesByName(Name)) { set.Add((uint)p.Id); p.Dispose(); }
                        cache = set; at = DateTime.UtcNow;
                    }
                }
                return cache.Contains(pid);
            }
        }
    }

    // A native window Chrome owns that is not a browser window: a file dialog, a box over one,
    // or one of Chrome's own popups and bubbles.
    sealed class Seen
    {
        public IntPtr Hwnd;
        public string Kind;      // save, open, folder, box, bubble
        public string Title;
        public IntPtr Browser;   // the browser window it belongs to, when known
        public long FirstSeen;   // Unix ms
        public Dictionary<string, object> ToJson()
        {
            var d = new Dictionary<string, object>();
            d["id"] = Hwnd.ToInt64();
            d["kind"] = Kind;
            d["title"] = Title;
            d["firstSeen"] = FirstSeen;
            if (Browser != IntPtr.Zero) { d["window"] = Windows.Describe(Browser); }
            d["rect"] = Native.Rect(Hwnd);
            return d;
        }
    }

    static class Windows
    {
        public const string BrowserClass = "Chrome_WidgetWin_1";

        public static bool IsChrome(IntPtr h) { return ChromeProcs.Is(Native.Pid(h)); }

        // A browser window: a visible, unowned Chrome_WidgetWin_1 window of Chrome with a title.
        public static bool IsBrowser(IntPtr h)
        {
            return Native.IsWindowVisible(h) && Native.Class(h) == BrowserClass &&
                Native.GetWindow(h, Native.GW_OWNER) == IntPtr.Zero && Native.Text(h).Length > 0 && IsChrome(h);
        }

        public static List<IntPtr> Browsers()
        {
            return Native.TopWindows().Where(IsBrowser).ToList();
        }

        public static Dictionary<string, object> Describe(IntPtr h)
        {
            var d = new Dictionary<string, object>();
            d["id"] = h.ToInt64();
            d["title"] = Native.Text(h);
            d["rect"] = Native.Rect(h);
            d["minimized"] = Native.IsIconic(h);
            d["foreground"] = Native.GetForegroundWindow() == h;
            return d;
        }

        public static IntPtr Root(IntPtr h)
        {
            var r = Native.GetAncestor(h, Native.GA_ROOTOWNER);
            return r == IntPtr.Zero ? h : r;
        }

        // Classify one top-level window. Null when it is not a native Chrome window we care about.
        public static Seen Classify(IntPtr h)
        {
            if (!Native.IsWindowVisible(h)) return null;
            if (!IsChrome(h))
            {
                // Windows' own prompts that Chrome raises: location consent, and the Windows
                // Security dialog for passkeys and security keys
                if (SystemProcs.Is(Native.Pid(h)) && Native.Text(h).Length > 0)
                    return new Seen { Hwnd = h, Kind = "system", Title = Native.Text(h) };
                return null;
            }
            string cls = Native.Class(h);
            IntPtr owner = Native.GetWindow(h, Native.GW_OWNER);
            if (cls == "#32770")
            {
                var s = new Seen { Hwnd = h, Title = Native.Text(h), Browser = Root(h) };
                if (owner != IntPtr.Zero && Native.Class(owner) == "#32770") s.Kind = "box";
                else s.Kind = FileDialogKind(h);
                if (!IsBrowser(s.Browser)) s.Browser = IntPtr.Zero;
                return s;
            }
            if (cls.StartsWith("Chrome_WidgetWin_") && owner != IntPtr.Zero)
            {
                var r = Native.Rect(h);
                if (r[2] < 8 || r[3] < 8) return null;
                var s = new Seen { Hwnd = h, Kind = "bubble", Title = Native.Text(h), Browser = Root(h) };
                if (!IsBrowser(s.Browser)) s.Browser = IntPtr.Zero;
                return s;
            }
            return null;
        }

        // An Open dialog has the file name combo box numbered 1148. A Save As dialog has a file name
        // edit numbered 1001. Anything else of class #32770 is some other box.
        public static string FileDialogKind(IntPtr h)
        {
            if (Native.GetDlgItem(h, 1148) != IntPtr.Zero) return "open";
            foreach (var c in Native.Children(h))
                if (Native.Class(c) == "Edit" && Native.GetDlgCtrlID(c) == 1001) return "save";
            // The folder picker shows a folder box but no file name box
            if (Native.GetDlgItem(h, 1152) != IntPtr.Zero) return "folder";
            return "box";
        }
    }

    // Polls the desktop four times a second for native Chrome windows, remembers when each was
    // first seen, and reports each one that appears or goes.
    sealed class Watcher
    {
        readonly Dictionary<IntPtr, Seen> seen = new Dictionary<IntPtr, Seen>();
        readonly object gate = new object();
        readonly Action<Dictionary<string, object>> emit;
        public Watcher(Action<Dictionary<string, object>> emit) { this.emit = emit; }

        public void Start()
        {
            var t = new Thread(Loop) { IsBackground = true, Name = "watcher" };
            t.Start();
        }

        void Loop()
        {
            while (true)
            {
                try { Poll(); } catch { }
                Thread.Sleep(250);
            }
        }

        public void Poll()
        {
            var now = Program.NowMs();
            var current = new Dictionary<IntPtr, Seen>();
            foreach (var h in Native.TopWindows())
            {
                var s = Classify(h);
                if (s != null) current[h] = s;
            }
            var appeared = new List<Seen>();
            var gone = new List<Seen>();
            lock (gate)
            {
                foreach (var kv in current)
                {
                    Seen old;
                    if (seen.TryGetValue(kv.Key, out old)) { old.Title = kv.Value.Title; continue; }
                    kv.Value.FirstSeen = now;
                    seen[kv.Key] = kv.Value;
                    appeared.Add(kv.Value);
                }
                foreach (var k in seen.Keys.ToList())
                    if (!current.ContainsKey(k)) { gone.Add(seen[k]); seen.Remove(k); }
            }
            foreach (var s in appeared)
            {
                if (s.Kind == "bubble" && !Program.ReportBubbles) continue;
                var data = s.ToJson();
                var answering = Program.Answering;
                data["answering"] = answering != null && (answering == s.Kind || (answering == "open" && s.Kind == "folder"));
                emit(Program.Event("dialog.appeared", data));
            }
            foreach (var s in gone)
            {
                if (s.Kind == "bubble" && !Program.ReportBubbles) continue;
                var data = new Dictionary<string, object>(); data["id"] = s.Hwnd.ToInt64(); data["kind"] = s.Kind; data["title"] = s.Title;
                emit(Program.Event("dialog.gone", data));
            }
        }

        static Seen Classify(IntPtr h) { return Windows.Classify(h); }

        public List<Seen> Snapshot()
        {
            Poll();
            lock (gate) return seen.Values.ToList();
        }
    }

    // Runs work with a time limit, so a UI Automation call on a hung window can never hold the helper.
    // A call that overruns is abandoned on its own background thread. Too many abandoned calls at once
    // and the helper exits, so its owner starts a fresh one.
    static class Bounded
    {
        static int abandoned;
        public const int MaxAbandoned = 4;

        public static T Run<T>(string what, int ms, Func<T> work)
        {
            T result = default(T);
            Exception error = null;
            var done = new ManualResetEvent(false);
            var t = new Thread(() =>
            {
                try { result = work(); } catch (Exception e) { error = e; }
                finally { try { done.Set(); } catch { } }
            });
            t.IsBackground = true;
            t.SetApartmentState(ApartmentState.MTA);
            t.Start();
            if (!done.WaitOne(ms))
            {
                int n = Interlocked.Increment(ref abandoned);
                // The abandoned thread lowers the count again if it ever finishes
                new Thread(() => { t.Join(); Interlocked.Decrement(ref abandoned); }) { IsBackground = true }.Start();
                if (n >= MaxAbandoned)
                {
                    var why = new Dictionary<string, object>(); why["reason"] = "too many Windows calls did not return in time";
                    Program.Emit(Program.Event("restarting", why));
                    Environment.Exit(75);
                }
                throw new HelperError("TIMEOUT", what + " did not answer within " + ms + " ms");
            }
            if (error != null)
            {
                if (error is HelperError) throw error;
                throw new HelperError("ERROR", what + " failed: " + error.Message);
            }
            return result;
        }
    }

    static class Uia
    {
        public static Dictionary<string, object> Describe(AutomationElement e)
        {
            var d = new Dictionary<string, object>();
            var c = e.Current;
            d["name"] = c.Name;
            d["role"] = c.ControlType.ProgrammaticName.Replace("ControlType.", "");
            if (!string.IsNullOrEmpty(c.AutomationId)) d["automationId"] = c.AutomationId;
            return d;
        }

        // Every element under root, breadth first, stopping at a count. Bounded by the caller.
        public static List<AutomationElement> Walk(AutomationElement root, int limit)
        {
            var list = new List<AutomationElement>();
            var queue = new Queue<AutomationElement>();
            queue.Enqueue(root);
            var walker = TreeWalker.ControlViewWalker;
            while (queue.Count > 0 && list.Count < limit)
            {
                var e = queue.Dequeue();
                list.Add(e);
                var child = walker.GetFirstChild(e);
                while (child != null && list.Count + queue.Count < limit)
                {
                    queue.Enqueue(child);
                    child = walker.GetNextSibling(child);
                }
            }
            return list;
        }
    }

    sealed class Program
    {
        public static bool ReportBubbles = false;
        // The kind of file dialog a running request is waiting for, so its dialog is not also reported as unasked
        public static volatile string Answering;
        static readonly object outGate = new object();
        static JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
        static Watcher watcher;
        static Mutex desktop;

        public static long NowMs() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

        public static void Emit(Dictionary<string, object> obj)
        {
            string line = json.Serialize(obj);
            lock (outGate) { Console.Out.Write(line + "\n"); Console.Out.Flush(); }
        }

        public static Dictionary<string, object> Event(string name, Dictionary<string, object> data)
        {
            var d = new Dictionary<string, object>();
            d["type"] = "event"; d["event"] = name; d["data"] = data;
            return d;
        }

        static int Main(string[] args)
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = false });
            int parent = 0;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--parent" && i + 1 < args.Length) int.TryParse(args[++i], out parent);
                else if (args[i] == "--process-name" && i + 1 < args.Length) ChromeProcs.Name = args[++i];
                else if (args[i] == "--bubble-events") ReportBubbles = true;
                else if (args[i] == "--version") { Console.Out.Write(Version + "\n"); Console.Out.Flush(); return 0; }
            }
            if (parent > 0) WatchParent(parent);
            Focus.DpiAware();

            // One desktop action at a time across every helper this Windows user runs
            bool created;
            desktop = new Mutex(false, "Local\\easy-browser-use-helper-desktop", out created);

            watcher = new Watcher(Emit);
            watcher.Start();

            var ready = new Dictionary<string, object>();
            ready["type"] = "ready"; ready["version"] = Version; ready["pid"] = Process.GetCurrentProcess().Id;
            Emit(ready);

            var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            string line;
            while ((line = stdin.ReadLine()) != null)
            {
                line = line.Trim();
                if (line.Length == 0) continue;
                Handle(line);
            }
            // Stdin closed: the owner is gone, so the helper ends with it
            return 0;
        }

        public const string Version = "3.0.0";

        static void WatchParent(int pid)
        {
            Process p;
            try { p = Process.GetProcessById(pid); } catch { Environment.Exit(0); return; }
            var t = new Thread(() => { try { p.WaitForExit(); } catch { } Environment.Exit(0); }) { IsBackground = true };
            t.Start();
        }

        static void Handle(string line)
        {
            object id = null;
            var reply = new Dictionary<string, object>();
            reply["type"] = "response";
            var started = Environment.TickCount;
            try
            {
                Dictionary<string, object> req;
                try { req = json.Deserialize<Dictionary<string, object>>(line); }
                catch (Exception e) { throw new HelperError("INVALID_ARGUMENT", "The request is not JSON: " + e.Message); }
                if (req == null) throw new HelperError("INVALID_ARGUMENT", "The request is empty");
                req.TryGetValue("id", out id);
                string op = Str(req, "op", null);
                if (op == null) throw new HelperError("INVALID_ARGUMENT", "The request has no op");
                object p;
                var prm = req.TryGetValue("params", out p) && p is Dictionary<string, object> ? (Dictionary<string, object>)p : new Dictionary<string, object>();
                reply["result"] = Dispatch(op, prm);
                reply["ok"] = true;
            }
            catch (HelperError e)
            {
                reply["ok"] = false;
                var err = new Dictionary<string, object>();
                err["code"] = e.Code; err["message"] = e.Message;
                foreach (var kv in e.Extra) err[kv.Key] = kv.Value;
                reply["error"] = err;
            }
            catch (Exception e)
            {
                reply["ok"] = false;
                var err = new Dictionary<string, object>();
                err["code"] = "INTERNAL";
                err["message"] = e.GetType().Name + ": " + e.Message + ". Any dialog it was answering is left open, so check with prompts.list.";
                reply["error"] = err;
            }
            reply["id"] = id;
            reply["ms"] = Environment.TickCount - started;
            Emit(reply);
        }

        static object Dispatch(string op, Dictionary<string, object> req)
        {
            switch (op)
            {
                case "ping":
                    var d = new Dictionary<string, object>();
                    d["version"] = Version; d["pid"] = Process.GetCurrentProcess().Id; d["now"] = NowMs();
                    return d;
                case "windows": return ListWindows();
                case "file_dialog.save": req["kind"] = "save"; return Desktop(req, () => Answering_(req, "save"));
                case "file_dialog.open": req["kind"] = "open"; return Desktop(req, () => Answering_(req, "open"));
                case "file_dialog.cancel":
                    req["cancel"] = true; req["existing"] = true;
                    if (!req.ContainsKey("timeoutMs")) req["timeoutMs"] = 2000;
                    return Desktop(req, () => FileDialogs.Answer(req, watcher));
                case "prompts.list": return Prompts.List(req, watcher);
                case "prompts.press": return Desktop(req, () => Prompts.Press(req, watcher));
                case "window.front": return Desktop(req, () => Focus.Bring(req));
                case "saved_login.pick": return Desktop(req, () => SavedLogin.Pick(req, watcher));
                case "prompts.inspect": return SavedLogin.Inspect(req, watcher);
                default: throw new HelperError("INVALID_ARGUMENT", "Unknown op '" + op + "'");
            }
        }

        static object Answering_(Dictionary<string, object> req, string kind)
        {
            Answering = kind;
            try { return FileDialogs.Answer(req, watcher); }
            finally { Answering = null; }
        }

        static object Desktop(Dictionary<string, object> req, Func<object> work)
        {
            bool held = false;
            try
            {
                try { held = desktop.WaitOne(30000); } catch (AbandonedMutexException) { held = true; }
                if (!held) throw new HelperError("DESKTOP_BUSY", "Another helper has held the desktop for 30 seconds");
                return work();
            }
            finally { if (held) desktop.ReleaseMutex(); }
        }

        static object ListWindows()
        {
            var result = new Dictionary<string, object>();
            result["windows"] = Windows.Browsers().Select(h => (object)Windows.Describe(h)).ToList();
            result["native"] = watcher.Snapshot().Select(s => (object)s.ToJson()).ToList();
            var fg = Native.GetForegroundWindow();
            result["foreground"] = Windows.IsBrowser(fg) ? (object)fg.ToInt64() : null;
            return result;
        }

        // Request helpers
        public static string Str(Dictionary<string, object> req, string key, string fallback)
        {
            object v; if (req.TryGetValue(key, out v) && v != null) return Convert.ToString(v); return fallback;
        }
        public static bool Bool(Dictionary<string, object> req, string key, bool fallback)
        {
            object v; if (req.TryGetValue(key, out v) && v is bool) return (bool)v; return fallback;
        }
        public static long Long(Dictionary<string, object> req, string key, long fallback)
        {
            object v; if (req.TryGetValue(key, out v) && v != null) { try { return Convert.ToInt64(v); } catch { } } return fallback;
        }
        public static List<string> Strings(Dictionary<string, object> req, string key)
        {
            object v; var list = new List<string>();
            if (!req.TryGetValue(key, out v) || v == null) return list;
            if (v is string) { list.Add((string)v); return list; }
            var arr = v as IEnumerable;
            if (arr != null) foreach (var x in arr) list.Add(Convert.ToString(x));
            return list;
        }
    }
}
