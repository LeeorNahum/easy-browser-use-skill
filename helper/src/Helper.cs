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

        public const uint WM_SETTEXT = 0x000C, WM_GETTEXT = 0x000D, WM_GETTEXTLENGTH = 0x000E, WM_COMMAND = 0x0111;
        public const int IDOK = 1, IDCANCEL = 2;
        public const uint GW_OWNER = 4, GA_ROOT = 2, GA_ROOTOWNER = 3, SMTO_ABORTIFHUNG = 2;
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
    }

    // A process's image name by its id, cached for a few seconds per id, since the watcher asks
    // four times a second and listing every process costs far more
    static class Procs
    {
        [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder name, ref int size);
        static readonly Dictionary<uint, KeyValuePair<string, int>> cache = new Dictionary<uint, KeyValuePair<string, int>>();
        public static string ChromeName = "chrome";

        public static string Name(uint pid)
        {
            lock (cache)
            {
                KeyValuePair<string, int> hit;
                if (cache.TryGetValue(pid, out hit) && Environment.TickCount - hit.Value < 5000) return hit.Key;
                string name = "";
                var h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
                if (h != IntPtr.Zero)
                {
                    var sb = new StringBuilder(1024); int size = sb.Capacity;
                    if (QueryFullProcessImageName(h, 0, sb, ref size)) name = Path.GetFileNameWithoutExtension(sb.ToString());
                    CloseHandle(h);
                }
                if (cache.Count > 4096) cache.Clear();
                cache[pid] = new KeyValuePair<string, int>(name, Environment.TickCount);
                return name;
            }
        }
        public static bool IsChrome(uint pid) { return string.Equals(Name(pid), ChromeName, StringComparison.OrdinalIgnoreCase); }
    }

    // A native window Chrome owns that is not a browser window: a file dialog, a box over one,
    // or one of Chrome's own popups and bubbles.
    sealed class Seen
    {
        public IntPtr Hwnd;
        public string Kind;      // save, open, folder, box, bubble, system, credential
        public string Process;   // set for system and credential prompts
        public string Title;
        public IntPtr Browser;   // the browser window it belongs to, or for a credential prompt the one owning it, when known
        public long FirstSeen;   // Unix ms
        public Dictionary<string, object> ToJson()
        {
            var d = new Dictionary<string, object>();
            d["id"] = Hwnd.ToInt64();
            d["kind"] = Kind == "bubble" ? "prompt" : Kind;
            if (Process != null) d["process"] = Process;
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

        public static bool IsChrome(IntPtr h) { return Procs.IsChrome(Native.Pid(h)); }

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
            d["chromePid"] = (long)Native.Pid(h);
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
            // The class first, since it costs nothing, then the process for the few that qualify
            string cls = Native.Class(h);
            bool chromeClass = cls == "#32770" || cls.StartsWith("Chrome_WidgetWin_");
            var proc = Procs.Name(Native.Pid(h));
            if (!chromeClass && !string.Equals(proc, "CredentialUIBroker", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(proc, "consent", StringComparison.OrdinalIgnoreCase) && !string.Equals(proc, "PickerHost", StringComparison.OrdinalIgnoreCase)) return null;
            if (!string.Equals(proc, Procs.ChromeName, StringComparison.OrdinalIgnoreCase))
            {
                // Windows' own prompts. A sign-in prompt only the user can answer, such as Windows
                // Security, and the location consent prompt. Windows does not say which program
                // raised either. A sign-in prompt owned by a Chrome window is tied to it.
                if (Native.Text(h).Length == 0) return null;
                if (string.Equals(proc, "CredentialUIBroker", StringComparison.OrdinalIgnoreCase) || string.Equals(proc, "consent", StringComparison.OrdinalIgnoreCase))
                {
                    var root = Root(h);
                    return new Seen { Hwnd = h, Kind = "credential", Title = Native.Text(h), Process = proc, Browser = root != h && IsBrowser(root) ? root : IntPtr.Zero };
                }
                if (string.Equals(proc, "PickerHost", StringComparison.OrdinalIgnoreCase))
                    return new Seen { Hwnd = h, Kind = "system", Title = Native.Text(h), Process = proc };
                return null;
            }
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
    // first seen, and reports each one that appears or goes. One poll runs at a time.
    sealed class Watcher
    {
        readonly Dictionary<IntPtr, Seen> seen = new Dictionary<IntPtr, Seen>();
        readonly HashSet<IntPtr> reportedBubbles = new HashSet<IntPtr>();
        readonly object gate = new object();
        readonly Action<Dictionary<string, object>> emit;
        bool first = true;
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
            var appeared = new List<Seen>();
            var gone = new List<Seen>();
            var changed = new List<Seen>();
            lock (gate)
            {
                var now = Program.NowMs();
                var current = new Dictionary<IntPtr, Seen>();
                foreach (var h in Native.TopWindows())
                {
                    var s = Windows.Classify(h);
                    if (s != null) current[h] = s;
                }
                foreach (var kv in current)
                {
                    Seen old;
                    if (seen.TryGetValue(kv.Key, out old))
                    {
                        // A dialog's controls can arrive after its window, so its kind or owner can
                        // change. The entry is replaced, never changed in place, and a change is reported.
                        kv.Value.FirstSeen = old.FirstSeen;
                        seen[kv.Key] = kv.Value;
                        if (old.Kind != kv.Value.Kind || old.Browser != kv.Value.Browser) changed.Add(kv.Value);
                        continue;
                    }
                    // What was already open when the helper started has an unknown age, so it
                    // never counts as appearing after a click
                    kv.Value.FirstSeen = first ? 0 : now;
                    seen[kv.Key] = kv.Value;
                    appeared.Add(kv.Value);
                }
                foreach (var k in seen.Keys.ToList())
                    if (!current.ContainsKey(k)) { gone.Add(seen[k]); seen.Remove(k); }
                first = false;

                foreach (var s in appeared)
                {
                    if (s.Kind == "bubble") { if (Program.ReportBubbles) QueueBubble(s); continue; }
                    var data = s.ToJson();
                    var filter = Program.AnsweringFilter;
                    data["answering"] = filter != null && filter(s);
                    emit(Program.Event("dialog.appeared", data));
                }
                foreach (var s in changed)
                {
                    if (s.Kind == "bubble") continue;
                    var data = s.ToJson();
                    var filter = Program.AnsweringFilter;
                    data["answering"] = filter != null && filter(s);
                    emit(Program.Event("dialog.changed", data));
                }
                foreach (var s in gone)
                {
                    if (s.Kind == "bubble") { lock (reportedBubbles) if (!reportedBubbles.Remove(s.Hwnd)) continue; }
                    var data = new Dictionary<string, object>(); data["id"] = s.Hwnd.ToInt64(); data["kind"] = s.Kind == "bubble" ? "prompt" : s.Kind; data["title"] = s.Title;
                    emit(Program.Event("dialog.gone", data));
                }
            }
        }

        // A bubble is reported only once it has settled and shows buttons: a permission request,
        // a save-password offer, a restore-pages prompt. Tab previews and suggestion lists are not.
        void QueueBubble(Seen s)
        {
            ThreadPool.QueueUserWorkItem(_ =>
            {
                Thread.Sleep(300);
                if (!Native.IsWindow(s.Hwnd) || !Native.IsWindowVisible(s.Hwnd)) return;
                var d = Prompts.Read(s, 1500, false);
                object b; object items;
                if (!d.TryGetValue("buttons", out b) || ((System.Collections.ICollection)b).Count == 0) return;
                if (d.TryGetValue("items", out items)) return;
                d["kind"] = "prompt";
                d["answering"] = false;
                lock (gate)
                {
                    // Still there, still the same window owning it, and still visible
                    Seen now;
                    if (!seen.TryGetValue(s.Hwnd, out now) || now.Browser != s.Browser || !Native.IsWindowVisible(s.Hwnd)) return;
                    lock (reportedBubbles) reportedBubbles.Add(s.Hwnd);
                    emit(Program.Event("dialog.appeared", d));
                }
            });
        }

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

        // For a call that changes something, such as pressing a button: if it times out, it may still
        // act later, so the helper replies that the outcome is unknown and then exits, which ends it
        public static T Act<T>(string what, int ms, Func<T> work)
        {
            try { return Run(what, ms, work); }
            catch (HelperError e)
            {
                if (e.Code != "TIMEOUT") throw;
                Program.ExitAfterReply = true;
                throw new HelperError("TIMEOUT", what + " did not answer within " + ms + " ms, so whether it acted is unknown. The helper restarts. Check the page and prompts.list before trying again.")
                    .With("outcomeUnknown", true);
            }
        }

        public static T Run<T>(string what, int ms, Func<T> work) { return Run(what, ms, true, work); }

        // counted false is for the watcher's own reads, which must never end the helper
        public static T Run<T>(string what, int ms, bool counted, Func<T> work)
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
                if (!counted) throw new HelperError("TIMEOUT", what + " did not answer within " + ms + " ms");
                int n = Interlocked.Increment(ref abandoned);
                // The abandoned thread lowers the count again if it ever finishes
                new Thread(() => { t.Join(); Interlocked.Decrement(ref abandoned); }) { IsBackground = true }.Start();
                // Too many stuck calls: answer this request, then end, so the owner starts a fresh helper
                if (n >= MaxAbandoned) Program.ExitAfterReply = true;
                throw new HelperError("TIMEOUT", what + " did not answer within " + ms + " ms");
            }
            if (error != null)
            {
                if (error is HelperError) throw error;
                throw new HelperError("INTERNAL", what + " failed: " + error.Message);
            }
            return result;
        }
    }

    // The one deadline of the request being handled, from its timeoutMs, and the gate every step that
    // changes something on the desktop passes first. Requests are handled one at a time.
    static class Due
    {
        static int at = Environment.TickCount + 15000;
        // When this request chose a saved login, in Unix ms. A sign-in prompt first seen from then on
        // is Chrome asking Windows to verify the user, whichever program shows it. Before that, and in
        // every other request, only a prompt a Chrome window owns is Chrome's.
        public static long ChoseLoginAt = long.MaxValue;

        public static void Start(long ms) { at = Environment.TickCount + (int)Math.Max(0, Math.Min(ms, 600000)); ChoseLoginAt = long.MaxValue; }

        public static int Left { get { return Math.Max(0, unchecked(at - Environment.TickCount)); } }

        // A wait or a bounded call gets at most what the request has left. With nothing left it does
        // not start, and notDone says what that leaves undone.
        public static int Ms(int cap, string notDone)
        {
            int left = Left;
            if (left <= 0) throw Expired(notDone);
            return Math.Min(cap, left);
        }

        // Before each step that changes something: time left, and no Windows sign-in prompt for Chrome
        // waiting for the user, which a desktop action could bury or answer
        public static void Before(string notDone)
        {
            if (Left <= 0) throw Expired(notDone);
            Program.NoUserOnlyPrompt(notDone);
        }

        public static HelperError Expired(string notDone)
        {
            return new HelperError("EXPIRED", notDone);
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
        public static bool ReportBubbles = true;
        // Matches the dialog a running file_dialog request will answer, so only that one is reported
        // as being answered
        public static volatile Func<Seen, bool> AnsweringFilter;
        public static volatile bool ExitAfterReply;
        // Windows that window.front may bring back: those it moved away from
        public static readonly HashSet<IntPtr> Previous = new HashSet<IntPtr>();
        static readonly Queue<IntPtr> previousOrder = new Queue<IntPtr>();
        public static void RememberPrevious(IntPtr h)
        {
            lock (Previous)
            {
                if (!Previous.Add(h)) return;
                previousOrder.Enqueue(h);
                while (previousOrder.Count > 16) Previous.Remove(previousOrder.Dequeue());
            }
        }
        static bool diagnostics;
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
            var parents = new List<int>();
            for (int i = 0; i < args.Length; i++)
            {
                int parent;
                if (args[i] == "--parent" && i + 1 < args.Length) { if (int.TryParse(args[++i], out parent)) parents.Add(parent); }
                else if (args[i] == "--diagnostics") diagnostics = true;
                else if (args[i] == "--process-name" && i + 1 < args.Length) Procs.ChromeName = args[++i];
                else if (args[i] == "--no-prompt-events") ReportBubbles = false;
                else if (args[i] == "--version") { Console.Out.Write(Version + "\n"); Console.Out.Flush(); return 0; }
            }
            foreach (var p in parents) WatchParent(p);
            Focus.DpiAware();

            // One desktop action at a time across every helper this Windows user runs
            bool created;
            desktop = new Mutex(false, "Local\\easy-browser-use-helper-desktop", out created);

            watcher = new Watcher(Emit);


            var ready = new Dictionary<string, object>();
            ready["type"] = "ready"; ready["version"] = Version; ready["pid"] = Process.GetCurrentProcess().Id;
            Emit(ready);
            // What is open now is announced first, with firstSeen 0, so a dialog that opened while no
            // helper ran is not missed, and is never taken as appearing after a click
            watcher.Poll();
            watcher.Start();

            // Requests are read on their own thread, so a closed stdin ends the helper at once, even
            // in the middle of a request: its owner is gone and a new one will start a new helper
            // A confirmation for the request being handled goes to that request, not into the queue
            var queue = new System.Collections.Concurrent.BlockingCollection<string>();
            new Thread(() =>
            {
                var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
                var reader = new JavaScriptSerializer();
                string l;
                try
                {
                    while ((l = stdin.ReadLine()) != null)
                    {
                        l = l.Trim();
                        if (l.Length == 0) continue;
                        Dictionary<string, object> m = null;
                        try { m = reader.Deserialize<Dictionary<string, object>>(l); } catch { }
                        if (m != null && Str(m, "type", null) == "confirm") confirmations.Add(m);
                        else queue.Add(l);
                    }
                }
                catch { }
                Environment.Exit(0);
            }) { IsBackground = true, Name = "stdin" }.Start();
            foreach (var line in queue.GetConsumingEnumerable())
            {
                Handle(line);
                if (ExitAfterReply)
                {
                    var why = new Dictionary<string, object>(); why["reason"] = "a Windows call did not return in time, so the helper restarts";
                    Emit(Event("restarting", why));
                    Environment.Exit(75);
                }
            }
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
                currentId = id;
                string op = Str(req, "op", null);
                if (op == null) throw new HelperError("INVALID_ARGUMENT", "The request has no op");
                object p;
                var prm = req.TryGetValue("params", out p) && p is Dictionary<string, object> ? (Dictionary<string, object>)p : new Dictionary<string, object>();
                // One deadline for the whole request, counted from when it arrived
                Due.Start(Long(prm, "timeoutMs", op == "file_dialog.cancel" ? 2000 : 15000));
                reply["result"] = Dispatch(op, prm);
                reply["ok"] = true;
            }
            catch (HelperError e)
            {
                reply["ok"] = false;
                var err = new Dictionary<string, object>();
                err["code"] = e.Code; err["message"] = e.Message;
                if (e.Extra.Count > 0) err["data"] = e.Extra;
                reply["error"] = err;
            }
            catch (Exception e)
            {
                reply["ok"] = false;
                var err = new Dictionary<string, object>();
                err["code"] = "INTERNAL";
                err["message"] = e.GetType().Name + ": " + e.Message + ". Check prompts.list for anything this request may have left open.";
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
                case "file_dialog.save": req["kind"] = "save"; return Desktop(req, () => FileDialogs.Answer(req, watcher));
                case "file_dialog.open": req["kind"] = "open"; return Desktop(req, () => FileDialogs.Answer(req, watcher));
                case "file_dialog.cancel":
                    req["cancel"] = true; req["existing"] = true;
                    return Desktop(req, () => FileDialogs.Answer(req, watcher));
                case "prompts.list": return Prompts.List(req, watcher);
                case "prompts.press": return Desktop(req, () => Prompts.Press(req, watcher));
                case "window.front": return Desktop(req, () => Focus.Bring(req));
                case "saved_login.pick": return Desktop(req, () => SavedLogin.Pick(req, watcher));
                case "input.click": return Desktop(req, () => RealClick.Click(req));
                case "prompts.inspect":
                    if (!diagnostics) throw new HelperError("INVALID_ARGUMENT", "prompts.inspect runs only when the helper is started with --diagnostics");
                    return SavedLogin.Inspect(req, watcher);
                default: throw new HelperError("INVALID_ARGUMENT", "Unknown op '" + op + "'");
            }
        }

        // A Windows sign-in prompt for Chrome is answered only by the user, and while it is open Chrome
        // may not respond, so a desktop step stops at once and names it instead of acting behind it.
        // notDone says what that leaves undone.
        public static void NoUserOnlyPrompt(string notDone)
        {
            var c = OpenUserOnlyPrompt();
            if (c != null) throw UserOnly(c, notDone);
        }

        // Sign-in prompts that appeared after a saved login was chosen: Chrome's own check of the user,
        // which no Chrome window owns. Each one counts until it closes.
        static readonly HashSet<IntPtr> raisedMeanwhile = new HashSet<IntPtr>();

        public static Seen OpenUserOnlyPrompt()
        {
            var open = watcher.Snapshot().Where(x => x.Kind == "credential").ToList();
            lock (raisedMeanwhile) return ForChrome(open, Due.ChoseLoginAt, raisedMeanwhile);
        }

        // A sign-in prompt for Chrome among those open: one a Chrome window owns, or one first seen
        // since a saved login was chosen, at since. raised keeps the latter until they close. Any other
        // program's prompt is left out, since it is no reason to stop.
        internal static Seen ForChrome(List<Seen> open, long since, HashSet<IntPtr> raised)
        {
            raised.RemoveWhere(h => !open.Any(x => x.Hwnd == h));
            foreach (var x in open) if (x.FirstSeen >= since) raised.Add(x.Hwnd);
            return open.FirstOrDefault(x => x.Browser != IntPtr.Zero || raised.Contains(x.Hwnd));
        }

        public static HelperError UserOnly(Seen c, string message)
        {
            var prompt = new Dictionary<string, object>();
            prompt["kind"] = "windows_security"; prompt["title"] = c.Title; prompt["process"] = c.Process; prompt["id"] = c.Hwnd.ToInt64();
            return new HelperError("USER_ONLY_PROMPT", message).With("prompt", prompt);
        }

        static object Desktop(Dictionary<string, object> req, Func<object> work)
        {
            NoUserOnlyPrompt("Nothing was done.");
            bool held = false;
            try
            {
                try { held = desktop.WaitOne(Due.Ms(30000, "Nothing was done.")); } catch (AbandonedMutexException) { held = true; }
                if (!held) throw Due.Expired("Another desktop action held the desktop the whole time, so nothing was done.");
                Due.Before("Nothing was done.");
                return work();
            }
            finally { if (held) desktop.ReleaseMutex(); }
        }

        // Asks the server, through the request's own id, whether the page still has the element
        // at this point (in CSS pixels of the viewport) in its tab showing in front. Returns only
        // on a yes. A no, or no answer while the request has time, stops the step.
        static readonly System.Collections.Concurrent.BlockingCollection<Dictionary<string, object>> confirmations =
            new System.Collections.Concurrent.BlockingCollection<Dictionary<string, object>>();
        static object currentId;

        public static void Confirm(double x, double y, string notDone)
        {
            Dictionary<string, object> stale;
            while (confirmations.TryTake(out stale)) { }
            var ask = new Dictionary<string, object>();
            var point = new Dictionary<string, object>(); point["x"] = x; point["y"] = y;
            ask["type"] = "confirm"; ask["id"] = currentId; ask["point"] = point;
            Emit(ask);
            while (true)
            {
                Dictionary<string, object> answer;
                if (!confirmations.TryTake(out answer, Due.Ms(30000, notDone)))
                    throw Due.Expired("The page was not checked in time. " + notDone);
                if (!Equals(Convert.ToString(answer.ContainsKey("id") ? answer["id"] : null), Convert.ToString(currentId))) continue;
                if (Bool(answer, "go", false)) return;
                throw new HelperError(Str(answer, "code", null) ?? "NOT_INTERACTABLE", (Str(answer, "message", null) ?? "The page did not confirm the element at that point.") + " " + notDone);
            }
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
