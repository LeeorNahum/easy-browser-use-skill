using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace EasyBrowserUse.Helper
{
    // Finds the browser window a request names: by its id from "windows", by its title or the title
    // of its visible tab, or by the bounds the extension reports for it.
    static class Target
    {
        static readonly double[] Scales = { 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 3 };

        public static IntPtr Browser(Dictionary<string, object> req, bool required)
        {
            var browsers = Windows.Browsers();
            // The window may be named by the id "windows" gave, or by what the extension knows of it:
            // { left, top, width, height, activeTabTitle }
            object w; req.TryGetValue("window", out w);
            var wd = w as Dictionary<string, object>;
            if (wd != null)
            {
                req = new Dictionary<string, object>(req);
                req.Remove("window");
                if (wd.ContainsKey("activeTabTitle") && !req.ContainsKey("windowTitle")) req["windowTitle"] = wd["activeTabTitle"];
                if (wd.ContainsKey("left") && wd.ContainsKey("width") && !req.ContainsKey("bounds"))
                    req["bounds"] = new object[] { wd["left"], wd["top"], wd["width"], wd["height"] };
            }
            long chromePid = Program.Long(req, "chromePid", 0);
            if (chromePid != 0) browsers = browsers.Where(h => Native.Pid(h) == (uint)chromePid).ToList();
            long id = Program.Long(req, "window", 0);
            if (id != 0)
            {
                var h = new IntPtr(id);
                if (browsers.Contains(h)) return h;
                throw new HelperError("NO_WINDOW", "No Chrome window has id " + id + ". It may have closed.");
            }
            string title = Program.Str(req, "windowTitle", null);
            if (!string.IsNullOrEmpty(title))
            {
                var hits = browsers.Where(h => TitleMatches(Native.Text(h), title)).ToList();
                if (hits.Count == 1) return hits[0];
                if (hits.Count > 1)
                {
                    var narrowed = ByBounds(req, hits);
                    if (narrowed != IntPtr.Zero) return narrowed;
                    throw new HelperError("AMBIGUOUS", hits.Count + " Chrome windows are titled '" + title + "'")
                        .With("windows", hits.Select(h => (object)Windows.Describe(h)).ToList());
                }
            }
            var byBounds = ByBounds(req, browsers);
            if (byBounds != IntPtr.Zero) return byBounds;
            if (!string.IsNullOrEmpty(title))
                throw new HelperError("NO_WINDOW", "No Chrome window is titled '" + title + "'")
                    .With("windows", browsers.Select(h => (object)Windows.Describe(h)).ToList());
            if (!required) return IntPtr.Zero;
            if (browsers.Count == 1) return browsers[0];
            if (browsers.Count == 0) throw new HelperError("NO_WINDOW", "No Chrome window is open");
            throw new HelperError("AMBIGUOUS", browsers.Count + " Chrome windows are open and the request names none")
                .With("windows", browsers.Select(h => (object)Windows.Describe(h)).ToList());
        }

        // A window title is the visible tab's title followed by " - Google Chrome" and sometimes a
        // profile name, so a tab title matches the start of it.
        static bool TitleMatches(string windowTitle, string wanted)
        {
            if (string.Equals(windowTitle, wanted, StringComparison.Ordinal)) return true;
            return windowTitle.StartsWith(wanted + " - ", StringComparison.Ordinal);
        }

        // The extension reports bounds in CSS pixels, and Windows in device pixels, so try each
        // common display scale and take the single window within a few pixels.
        static IntPtr ByBounds(Dictionary<string, object> req, List<IntPtr> among)
        {
            object v;
            if (!req.TryGetValue("bounds", out v) || v == null) return IntPtr.Zero;
            var arr = ((System.Collections.IEnumerable)v).Cast<object>().Select(x => Convert.ToDouble(x)).ToArray();
            if (arr.Length != 4) throw new HelperError("INVALID_ARGUMENT", "bounds takes [left, top, width, height]");
            var hits = new List<IntPtr>();
            foreach (var h in among)
            {
                var r = Native.Rect(h);
                foreach (var s in Scales)
                {
                    if (Math.Abs(r[0] - arr[0] * s) <= 12 && Math.Abs(r[1] - arr[1] * s) <= 12 &&
                        Math.Abs(r[2] - arr[2] * s) <= 12 && Math.Abs(r[3] - arr[3] * s) <= 12) { hits.Add(h); break; }
                }
            }
            return hits.Count == 1 ? hits[0] : IntPtr.Zero;
        }
    }

    static class Focus
    {
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        public static void DpiAware() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } }

        public static object Bring(Dictionary<string, object> req)
        {
            IntPtr h;
            long id = Program.Long(req, "window", 0);
            // Any visible top-level window may be named by id, so focus can go back where it was
            if (id != 0 && !Windows.IsBrowser(new IntPtr(id)))
            {
                h = new IntPtr(id);
                if (!Native.IsWindow(h) || !Native.IsWindowVisible(h)) throw new HelperError("NO_WINDOW", "No visible window has id " + id);
            }
            else h = Target.Browser(req, true);
            var prev = Native.GetForegroundWindow();
            bool moved = Forward(h);
            var r = new Dictionary<string, object>();
            r["window"] = Windows.IsBrowser(h) ? Windows.Describe(h) : Describe(h);
            r["broughtForward"] = moved;
            if (moved) r["previous"] = Describe(prev);
            return r;
        }

        public static Dictionary<string, object> Describe(IntPtr h)
        {
            var d = new Dictionary<string, object>();
            d["id"] = h.ToInt64(); d["title"] = Native.Text(h);
            return d;
        }

        // Brings a window to the front and confirms it. Returns false when it already was.
        public static bool Forward(IntPtr h)
        {
            if (Native.GetForegroundWindow() == h && !Native.IsIconic(h)) return false;
            if (Native.IsIconic(h)) Native.ShowWindow(h, Native.SW_RESTORE);
            var fg = Native.GetForegroundWindow();
            uint me = Native.GetCurrentThreadId();
            uint fgThread = fg == IntPtr.Zero ? 0 : Native.Thread(fg);
            bool attached = fgThread != 0 && fgThread != me && Native.AttachThreadInput(me, fgThread, true);
            try
            {
                Native.BringWindowToTop(h);
                Native.SetForegroundWindow(h);
            }
            finally { if (attached) Native.AttachThreadInput(me, fgThread, false); }
            if (WaitForeground(h, 600)) return true;
            Native.SwitchToThisWindow(h, true);
            if (WaitForeground(h, 1000)) return true;
            throw new HelperError("NO_FOCUS", "Windows would not bring '" + Native.Text(h) + "' to the front")
                .With("foreground", Describe(Native.GetForegroundWindow()));
        }

        public static bool WaitForeground(IntPtr h, int ms)
        {
            var until = Environment.TickCount + ms;
            while (Environment.TickCount < until)
            {
                if (Native.GetForegroundWindow() == h) return true;
                Thread.Sleep(50);
            }
            return Native.GetForegroundWindow() == h;
        }

        public static void Restore(IntPtr prev, Dictionary<string, object> result)
        {
            if (prev == IntPtr.Zero || !Native.IsWindow(prev)) return;
            try { Forward(prev); result["restoredFocus"] = Describe(prev); }
            catch (HelperError e) { result["restoredFocus"] = false; result["restoreProblem"] = e.Message; }
        }
    }

    static class FileDialogs
    {
        public static object Answer(Dictionary<string, object> req, Watcher watcher)
        {
            var paths = Program.Strings(req, "paths");
            var single = Program.Str(req, "path", null);
            if (single != null) paths.Insert(0, single);
            // A Save As given only a folder keeps the name Chrome suggests
            string folderOnly = Program.Str(req, "folder", null);
            if (folderOnly != null && paths.Count == 0) paths.Add(folderOnly.TrimEnd('\\') + "\\");
            bool cancel = Program.Bool(req, "cancel", false);
            bool existing = Program.Bool(req, "existing", false);
            string kind = Program.Str(req, "kind", "any");
            long since = Program.Long(req, "since", 0);
            int timeout = (int)Program.Long(req, "timeoutMs", 15000);
            int confirmMs = (int)Program.Long(req, "confirmMs", 3000);
            if (kind != "any" && kind != "save" && kind != "open")
                throw new HelperError("INVALID_ARGUMENT", "kind is save, open or any");
            if (!cancel && paths.Count == 0) throw new HelperError("BAD_PATH", "Give path, paths, or cancel. Nothing was touched.");
            foreach (var p in paths)
            {
                if (string.IsNullOrWhiteSpace(p)) throw new HelperError("BAD_PATH", "A path is empty. Nothing was touched.");
                if (!System.Text.RegularExpressions.Regex.IsMatch(p, @"^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+)"))
                    throw new HelperError("BAD_PATH", "'" + p + "' is not a full path. Nothing was touched.");
                // No Windows file name holds these, and the .NET file calls throw on them
                if (p.Substring(2).IndexOfAny(new[] { '<', '>', ':', '"', '|', '?', '*' }) >= 0 || p.Any(ch => ch < 32))
                    throw new HelperError("BAD_PATH", "'" + p + "' holds a character Windows does not allow in a path. Nothing was touched.");
            }
            if (kind == "save" && paths.Count > 1) throw new HelperError("BAD_PATH", "A Save As dialog takes one path. Nothing was touched.");
            if (kind != "save" && folderOnly != null) throw new HelperError("INVALID_ARGUMENT", "folder is for a Save As only");
            if (kind == "open")
                foreach (var p in paths) if (!File.Exists(p) && !Directory.Exists(p))
                        throw new HelperError("BAD_PATH", "'" + p + "' does not exist. Nothing was touched.");
            IntPtr browser = Target.Browser(req, false);
            if (!existing && since == 0) since = Program.NowMs();

            // Wait for the dialog
            Seen dialog = null;
            var until = Environment.TickCount + timeout;
            while (true)
            {
                var hits = watcher.Snapshot().Where(s =>
                    (s.Kind == "save" || s.Kind == "open" || s.Kind == "folder") &&
                    (kind == "any" || s.Kind == kind || (kind == "open" && s.Kind == "folder")) &&
                    (existing || s.FirstSeen >= since) &&
                    (browser == IntPtr.Zero || s.Browser == browser)).ToList();
                if (hits.Count > 1)
                    throw new HelperError("AMBIGUOUS", hits.Count + " file dialogs match, and each is left open. Name the window.")
                        .With("dialogs", hits.Select(s => (object)s.ToJson()).ToList());
                if (hits.Count == 1) { dialog = hits[0]; break; }
                if (Environment.TickCount >= until)
                {
                    var open = watcher.Snapshot().Where(s => s.Kind == "save" || s.Kind == "open" || s.Kind == "folder").ToList();
                    var err = new HelperError("NO_DIALOG", (existing ? "No" : "No new") + " " + (kind == "any" ? "file" : kind) +
                        " dialog appeared within " + timeout + " ms");
                    if (open.Count > 0) err.With("otherDialogs", open.Select(s => (object)s.ToJson()).ToList());
                    throw err;
                }
                Thread.Sleep(100);
            }

            var h = dialog.Hwnd;
            var result = new Dictionary<string, object>();
            result["dialog"] = dialog.ToJson();
            var over = OwnedBoxes(h);
            if (over.Count > 0)
                throw new HelperError("BLOCKED", "A box titled '" + Native.Text(over[0]) + "' is over the dialog. Both are left open.")
                    .With("box", BoxInfo(over[0])).With("dialog", dialog.ToJson());

            if (cancel)
            {
                Post(h, Native.IDCANCEL);
                if (WaitGone(h, 5000)) { result["cancelled"] = true; return result; }
                throw new HelperError("OPEN", "The dialog did not close after Cancel").With("dialog", dialog.ToJson());
            }

            bool isOpen = dialog.Kind != "save";
            if (!isOpen && paths.Count > 1) throw new HelperError("NOT_SET", "A Save As dialog takes one path. It is left open.").With("dialog", dialog.ToJson());

            IntPtr edit = FindNameBox(h, isOpen);
            if (edit == IntPtr.Zero) throw new HelperError("NO_BOX", "The dialog has no file name box this helper knows. It is left open.").With("dialog", dialog.ToJson());
            if (!isOpen && paths[0].EndsWith("\\"))
            {
                // Only a folder was given: take the name Chrome put in the box
                var suggested = (ReadBox(edit) ?? "").Trim();
                if (suggested.Length == 0 || suggested.IndexOfAny(new[] { '\\', '/', ':', '*', '?', '"', '<', '>', '|' }) >= 0)
                    throw new HelperError("NOT_SET", "Chrome suggested no usable file name ('" + suggested + "'), so give a path. The dialog is left open.").With("dialog", dialog.ToJson());
                paths[0] = Path.Combine(paths[0], suggested);
                result["suggestedName"] = suggested;
            }
            if (!isOpen)
            {
                if (File.Exists(paths[0]))
                    throw new HelperError("TAKEN", "'" + paths[0] + "' already exists. The dialog is left open.").With("dialog", dialog.ToJson());
                var folder = Path.GetDirectoryName(paths[0]);
                if (!Directory.Exists(folder)) { Directory.CreateDirectory(folder); result["createdFolder"] = folder; }
            }
            else
            {
                foreach (var p in paths) if (!File.Exists(p) && !Directory.Exists(p))
                        throw new HelperError("NOT_SET", "'" + p + "' does not exist. The dialog is left open.").With("dialog", dialog.ToJson());
            }
            string text = paths.Count > 1 ? string.Join(" ", paths.Select(p => "\"" + p + "\"")) : paths[0];
            IntPtr r;
            if (Native.SendText(edit, Native.WM_SETTEXT, IntPtr.Zero, text, Native.SMTO_ABORTIFHUNG, 2000, out r) == IntPtr.Zero)
                throw new HelperError("NOT_SET", "The dialog did not take the path in time. It is left open.");
            if (ReadBox(edit) != text) throw new HelperError("NOT_SET", "The file name box does not hold the path. The dialog is left open.");

            // Posted, not sent: a rejected name raises a modal box, and a sent message would wait on it
            Post(h, Native.IDOK);
            var deadline = Environment.TickCount + 5000;
            while (Environment.TickCount < deadline)
            {
                Thread.Sleep(150);
                if (!Native.IsWindow(h) || !Native.IsWindowVisible(h))
                {
                    if (!WaitGone(h, 1500)) continue;
                    if (isOpen) result["opened"] = paths.Count;
                    else { result["saved"] = paths[0]; Confirm(paths[0], confirmMs, result); }
                    result["paths"] = paths;
                    return result;
                }
                var boxes = OwnedBoxes(h);
                if (boxes.Count == 0) continue;
                var box = boxes[0];
                var info = BoxInfo(box);
                // The dialog's own error for a name it cannot use: its title and a single button
                if (boxes.Count == 1 && Native.Text(box) == Native.Text(h) && ButtonCount(box) == 1)
                {
                    Post(box, Native.IDOK);
                    if (!WaitGone(box, 3000)) throw new HelperError("BLOCKED", "The dialog's error box did not close. Both are left open.").With("box", info);
                    Post(h, Native.IDCANCEL);
                    if (WaitGone(h, 5000)) throw new HelperError("REJECTED", "The dialog could not use the path, so it was cancelled").With("box", info);
                    throw new HelperError("OPEN", "The dialog refused the path and did not close after Cancel").With("box", info);
                }
                throw new HelperError("BLOCKED", "A box titled '" + Native.Text(box) + "' is over the dialog. Both are left open.").With("box", info);
            }
            throw new HelperError("OPEN", "The dialog did not close. It is left open.").With("dialog", dialog.ToJson());
        }

        // A Save As closing means Chrome took the name. The file itself can take longer, so wait a
        // little for it and say what is there.
        static void Confirm(string path, int ms, Dictionary<string, object> result)
        {
            var until = Environment.TickCount + ms;
            while (true)
            {
                if (File.Exists(path))
                {
                    result["fileExists"] = true;
                    result["bytes"] = new FileInfo(path).Length;
                    return;
                }
                if (Environment.TickCount >= until) break;
                Thread.Sleep(150);
            }
            result["fileExists"] = false;
        }

        static void Post(IntPtr h, int id)
        {
            if (!Native.PostMessage(h, Native.WM_COMMAND, new IntPtr(id), IntPtr.Zero))
                throw new HelperError("ERROR", "PostMessage failed with Win32 error " + Marshal.GetLastWin32Error());
        }

        public static bool WaitGone(IntPtr h, int ms)
        {
            var until = Environment.TickCount + ms;
            while (Native.IsWindow(h) && Environment.TickCount < until) Thread.Sleep(100);
            return !Native.IsWindow(h);
        }

        public static List<IntPtr> OwnedBoxes(IntPtr owner)
        {
            return Native.TopWindows().Where(w => Native.IsWindowVisible(w) && Native.GetWindow(w, Native.GW_OWNER) == owner).ToList();
        }

        static int ButtonCount(IntPtr box) { return Native.Children(box).Count(c => Native.Class(c) == "Button"); }

        // A box's title, its message lines and its buttons, read with window messages only
        public static Dictionary<string, object> BoxInfo(IntPtr box)
        {
            var d = new Dictionary<string, object>();
            d["id"] = box.ToInt64();
            d["title"] = Native.Text(box);
            var lines = new List<string>(); var buttons = new List<string>();
            foreach (var c in Native.Children(box))
            {
                if (!Native.IsWindowVisible(c)) continue;
                var cls = Native.Class(c); var t = Native.Text(c).Replace("&", "");
                if (t.Length == 0) continue;
                if (cls == "Button") buttons.Add(t);
                else if (cls == "Static" || cls == "DirectUIHWND") lines.Add(t);
            }
            d["text"] = lines; d["buttons"] = buttons;
            return d;
        }

        // In an Open dialog the file name box is the Edit inside the combo box numbered 1148.
        // In a Save As dialog it is the Edit numbered 1001.
        static IntPtr FindNameBox(IntPtr dialog, bool isOpen)
        {
            if (isOpen)
            {
                var combo = Native.GetDlgItem(dialog, 1148);
                if (combo == IntPtr.Zero) return IntPtr.Zero;
                return Native.Children(combo).FirstOrDefault(c => Native.Class(c) == "Edit");
            }
            return Native.Children(dialog).FirstOrDefault(c => Native.Class(c) == "Edit" && Native.GetDlgCtrlID(c) == 1001);
        }

        static string ReadBox(IntPtr edit)
        {
            IntPtr r;
            if (Native.ReadText(edit, Native.WM_GETTEXTLENGTH, IntPtr.Zero, null, Native.SMTO_ABORTIFHUNG, 2000, out r) == IntPtr.Zero) return null;
            var sb = new StringBuilder(r.ToInt32() + 1);
            if (Native.ReadText(edit, Native.WM_GETTEXT, new IntPtr(sb.Capacity), sb, Native.SMTO_ABORTIFHUNG, 2000, out r) == IntPtr.Zero) return null;
            return sb.ToString();
        }
    }

    // Chrome's own prompts and bubbles: permission requests, the several-downloads request, the
    // restore-pages prompt, the save-password offer, and boxes over file dialogs.
    static class Prompts
    {
        public static object List(Dictionary<string, object> req, Watcher watcher)
        {
            IntPtr browser = Target.Browser(req, false);
            int timeout = (int)Program.Long(req, "timeoutMs", 4000);
            var list = new List<object>();
            foreach (var s in watcher.Snapshot())
            {
                if (browser != IntPtr.Zero && s.Browser != browser) continue;
                list.Add(Read(s, timeout));
            }
            var r = new Dictionary<string, object>();
            r["prompts"] = list;
            return r;
        }

        public static Dictionary<string, object> Read(Seen s, int timeout)
        {
            var d = s.ToJson();
            if (s.Kind == "box") { var info = FileDialogs.BoxInfo(s.Hwnd); d["text"] = info["text"]; d["buttons"] = info["buttons"]; return d; }
            if (s.Kind == "save" || s.Kind == "open" || s.Kind == "folder") { d["buttons"] = new[] { "answer with file_dialog" }; return d; }
            try
            {
                var read = Bounded.Run("Reading a Chrome prompt", timeout, () =>
                {
                    var texts = new List<string>(); var buttons = new List<object>(); var items = new List<object>();
                    foreach (var e in Roots(s).SelectMany(r => Uia.Walk(r, 300)))
                    {
                        var c = e.Current;
                        if (c.IsOffscreen) continue;
                        var type = c.ControlType;
                        var name = c.Name ?? "";
                        if (type == ControlType.Button || type == ControlType.CheckBox || type == ControlType.RadioButton)
                        { if (name.Length > 0) buttons.Add(name); }
                        else if (type == ControlType.ListItem || type == ControlType.MenuItem || type == ControlType.DataItem)
                        { if (name.Length > 0) items.Add(name); }
                        else if (name.Length > 0 && (type == ControlType.Text || type == ControlType.Pane || type == ControlType.Window ||
                                 type == ControlType.Group || type == ControlType.Document))
                        { if (!texts.Contains(name)) texts.Add(name); }
                    }
                    var o = new Dictionary<string, object>();
                    o["text"] = texts; o["buttons"] = buttons; if (items.Count > 0) o["items"] = items;
                    return o;
                });
                foreach (var kv in read) d[kv.Key] = kv.Value;
            }
            catch (HelperError e) { d["readProblem"] = e.Message; }
            return d;
        }

        public static object Press(Dictionary<string, object> req, Watcher watcher)
        {
            long id = Program.Long(req, "id", 0);
            string title = Program.Str(req, "title", null), kind = Program.Str(req, "kind", null);
            string button = Program.Str(req, "button", null);
            int timeout = (int)Program.Long(req, "timeoutMs", 4000);
            if (string.IsNullOrEmpty(button)) throw new HelperError("INVALID_ARGUMENT", "prompts.press takes button, the name of the button to press");
            var open = watcher.Snapshot();
            var hits = open.Where(x => (id == 0 || x.Hwnd.ToInt64() == id) &&
                (title == null || string.Equals(x.Title, title, StringComparison.OrdinalIgnoreCase)) &&
                (kind == null || x.Kind == kind)).ToList();
            if (id == 0 && title == null && kind == null)
            {
                // No prompt named: take the one prompt that has a button of that name
                hits = hits.Where(x => x.Kind == "box" || x.Kind == "bubble" || x.Kind == "system").ToList();
                if (hits.Count > 1) hits = hits.Where(x => HasButton(x, button, timeout)).ToList();
            }
            if (hits.Count == 0) throw new HelperError("NO_PROMPT", "No open Chrome prompt matches. It may have closed.");
            if (hits.Count > 1) throw new HelperError("AMBIGUOUS", hits.Count + " Chrome prompts match. Name one by id.")
                .With("prompts", hits.Select(x => (object)Read(x, timeout)).ToList());
            var s = hits[0];
            var h = s.Hwnd;
            var result = new Dictionary<string, object>();
            result["prompt"] = s.ToJson();
            if (s.Kind == "box")
            {
                var target = Native.Children(h).FirstOrDefault(c => Native.Class(c) == "Button" &&
                    string.Equals(Native.Text(c).Replace("&", ""), button, StringComparison.OrdinalIgnoreCase));
                if (target == IntPtr.Zero)
                    throw new HelperError("NO_BUTTON", "The box has no button named '" + button + "'").With("box", FileDialogs.BoxInfo(h));
                Native.PostMessage(h, Native.WM_COMMAND, new IntPtr(Native.GetDlgCtrlID(target)), target);
            }
            else
            {
                var names = Bounded.Run("Pressing a button in a Chrome prompt", timeout, () =>
                {
                    var all = Roots(s).SelectMany(r => Uia.Walk(r, 300)).Where(e =>
                    {
                        var t = e.Current.ControlType;
                        return t == ControlType.Button || t == ControlType.CheckBox || t == ControlType.RadioButton ||
                               t == ControlType.MenuItem || t == ControlType.ListItem;
                    }).ToList();
                    var hit = all.FirstOrDefault(e => string.Equals(e.Current.Name, button, StringComparison.OrdinalIgnoreCase));
                    if (hit == null) return all.Select(e => e.Current.Name).Where(n => !string.IsNullOrEmpty(n)).ToList();
                    Act(hit);
                    return null;
                });
                if (names != null)
                    throw new HelperError("NO_BUTTON", "The prompt has no button named '" + button + "'").With("buttons", names);
            }
            result["pressed"] = button;
            result["closed"] = FileDialogs.WaitGone(h, 2000) || !Native.IsWindowVisible(h);
            return result;
        }

        // A Windows prompt draws its buttons in a separate full-screen window of the same process
        static List<AutomationElement> Roots(Seen s)
        {
            var hs = new List<IntPtr> { s.Hwnd };
            if (s.Kind == "system")
            {
                var pid = Native.Pid(s.Hwnd);
                hs.AddRange(Native.TopWindows().Where(w => w != s.Hwnd && Native.IsWindowVisible(w) && Native.Pid(w) == pid));
            }
            return hs.Select(w => AutomationElement.FromHandle(w)).ToList();
        }

        static bool HasButton(Seen s, string button, int timeout)
        {
            var d = Read(s, timeout);
            object b; if (!d.TryGetValue("buttons", out b) || b == null) return false;
            foreach (var x in (System.Collections.IEnumerable)b)
                if (string.Equals(Convert.ToString(x), button, StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        // Presses an element through UI Automation, which moves neither the mouse nor focus
        public static string Act(AutomationElement e)
        {
            object p;
            if (e.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); return "invoke"; }
            if (e.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { ((TogglePattern)p).Toggle(); return "toggle"; }
            if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); return "select"; }
            throw new HelperError("NO_BUTTON", "'" + e.Current.Name + "' cannot be pressed through UI Automation");
        }
    }
}
