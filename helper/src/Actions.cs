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

        // Every selector the request gives must agree: the id, the title, the bounds and the Chrome
        // process. A selector that matches nothing is an error, never a reason to look wider.
        // Returns Zero only when the request names no window at all and none is required.
        public static IntPtr Browser(Dictionary<string, object> req, bool required)
        {
            var candidates = Windows.Browsers();
            bool named = false;
            object w; req.TryGetValue("window", out w);
            var wd = w as Dictionary<string, object>;
            long id = 0; string title = Program.Str(req, "windowTitle", null); double[] bounds = null;
            if (wd != null)
            {
                if (wd.ContainsKey("id")) { id = StrictId(wd["id"]); }
                if (title == null) title = Program.Str(wd, "activeTabTitle", null);
                if (wd.ContainsKey("left") || wd.ContainsKey("top") || wd.ContainsKey("width") || wd.ContainsKey("height"))
                {
                    if (!(wd.ContainsKey("left") && wd.ContainsKey("top") && wd.ContainsKey("width") && wd.ContainsKey("height")))
                        throw new HelperError("INVALID_ARGUMENT", "window bounds need left, top, width and height");
                    bounds = new[] { Convert.ToDouble(wd["left"]), Convert.ToDouble(wd["top"]), Convert.ToDouble(wd["width"]), Convert.ToDouble(wd["height"]) };
                }
            }
            else if (w != null)
            {
                id = StrictId(w);
                if (id == 0) throw new HelperError("INVALID_ARGUMENT", "window is an id from windows, or { left, top, width, height, activeTabTitle, tabs }");
            }
            object bv;
            if (bounds == null && req.TryGetValue("bounds", out bv) && bv != null)
            {
                var arr = ((System.Collections.IEnumerable)bv).Cast<object>().Select(x => Convert.ToDouble(x)).ToArray();
                if (arr.Length != 4) throw new HelperError("INVALID_ARGUMENT", "bounds takes [left, top, width, height]");
                bounds = arr;
            }
            long chromePid = Program.Long(req, "chromePid", 0);
            List<string> tabs = wd != null ? Program.Strings(wd, "tabs") : new List<string>();

            if (chromePid != 0) { named = true; candidates = candidates.Where(h => Native.Pid(h) == (uint)chromePid).ToList(); }
            if (id != 0) { named = true; candidates = candidates.Where(h => h.ToInt64() == id).ToList(); }
            if (!string.IsNullOrEmpty(title)) { named = true; candidates = candidates.Where(h => TitleMatches(Native.Text(h), title)).ToList(); }
            if (bounds != null) { named = true; candidates = candidates.Where(h => BoundsMatch(h, bounds)).ToList(); }
            // Windows alike in title and size are told apart by their tab strips, read only when the
            // other details leave more than one
            if (tabs.Count > 0 && candidates.Count > 1) { named = true; candidates = candidates.Where(h => TabsMatch(h, tabs)).ToList(); }

            if (!named)
            {
                if (!required) return IntPtr.Zero;
                if (candidates.Count == 1) return candidates[0];
            }
            if (candidates.Count == 1) return candidates[0];
            var all = Windows.Browsers().Select(h => (object)Windows.Describe(h)).ToList();
            if (candidates.Count == 0)
                throw new HelperError("NO_WINDOW", named ? "No Chrome window matches every detail given. It may have closed or changed tabs." : "No Chrome window is open")
                    .With("windows", all);
            throw new HelperError("AMBIGUOUS", candidates.Count + " Chrome windows match. Name one by id.")
                .With("windows", candidates.Select(h => (object)Windows.Describe(h)).ToList());
        }

        // A window title is the visible tab's title followed by " - Google Chrome" and sometimes a
        // profile name, so a tab title matches the start of it.
        static bool TitleMatches(string windowTitle, string wanted)
        {
            if (string.Equals(windowTitle, wanted, StringComparison.Ordinal)) return true;
            return windowTitle.StartsWith(wanted + " - ", StringComparison.Ordinal);
        }

        // Chrome's tab strip sits inside its frame's containers. Only those are opened on the way to
        // it, so toolbars, buttons, the side panel and the page are never walked.
        static readonly ControlType[] FrameContainers = { ControlType.Pane, ControlType.Group, ControlType.Custom, ControlType.Window };

        // The window's tab titles in tab-bar order, read from its tab strip only
        public static List<string> TabTitles(IntPtr h)
        {
            return Bounded.Run("Reading a window's tab strip", Due.Ms(3000, "The window was not told apart by its tabs."), () =>
            {
                var root = AutomationElement.FromHandle(h);
                var walker = TreeWalker.ControlViewWalker;
                AutomationElement strip = null;
                var level = new List<AutomationElement> { root };
                for (int depth = 0; depth < 8 && strip == null && level.Count > 0; depth++)
                {
                    var next = new List<AutomationElement>();
                    foreach (var e in level)
                    {
                        for (var c = walker.GetFirstChild(e); c != null && next.Count < 40; c = walker.GetNextSibling(c))
                        {
                            var t = c.Current.ControlType;
                            if (t == ControlType.Tab) { strip = c; break; }
                            if (FrameContainers.Contains(t)) next.Add(c);
                        }
                        if (strip != null) break;
                    }
                    level = next;
                }
                if (strip == null) return new List<string>();
                return strip.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem))
                    .Cast<AutomationElement>().Select(e => e.Current.Name).ToList();
            });
        }

        static bool TabsMatch(IntPtr h, List<string> wanted)
        {
            List<string> have;
            try { have = TabTitles(h); } catch (HelperError e) { if (e.Code == "EXPIRED") throw; return false; }
            if (have.Count != wanted.Count) return false;
            // A tab strip names a tab by its title, sometimes with more after it, such as a state
            for (int i = 0; i < have.Count; i++) if (!have[i].StartsWith(wanted[i], StringComparison.Ordinal)) return false;
            return true;
        }

        // A window id is a whole number. Anything else is refused, never rounded or dropped.
        static long StrictId(object v)
        {
            long id;
            if (v is int || v is long) return Convert.ToInt64(v);
            if (v is decimal && decimal.Truncate((decimal)v) == (decimal)v) return Convert.ToInt64(v);
            if (v is string && long.TryParse((string)v, out id)) return id;
            throw new HelperError("INVALID_ARGUMENT", "A window id is a whole number from the windows op");
        }

        // The extension reports bounds in CSS pixels, and Windows in device pixels, so try each
        // common display scale and accept a window within a few pixels
        [StructLayout(LayoutKind.Sequential)]
        struct PLACEMENT { public int length, flags, showCmd; public Native.RECT minPos, maxPos; public Native.RECT normal; }
        [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref PLACEMENT p);

        static bool BoundsMatch(IntPtr h, double[] arr)
        {
            var r = Native.Rect(h);
            if (Native.IsIconic(h))
            {
                // A minimized window sits off screen, so compare the bounds it will have when restored,
                // which is what the extension reports
                var p = new PLACEMENT(); p.length = Marshal.SizeOf(typeof(PLACEMENT));
                if (!GetWindowPlacement(h, ref p)) return true;
                r = new[] { p.normal.Left, p.normal.Top, p.normal.Right - p.normal.Left, p.normal.Bottom - p.normal.Top };
                // Its title and the tab it is in already tell it apart, so bounds that differ do not rule it out
                if (!Matches(r, arr)) return true;
            }
            return Matches(r, arr);
        }

        static bool Matches(int[] r, double[] arr)
        {
            foreach (var s in Scales)
                if (Math.Abs(r[0] - arr[0] * s) <= 12 && Math.Abs(r[1] - arr[1] * s) <= 12 &&
                    Math.Abs(r[2] - arr[2] * s) <= 12 && Math.Abs(r[3] - arr[3] * s) <= 12) return true;
            return false;
        }
    }

    static class Focus
    {
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        public static void DpiAware() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } }

        public static object Bring(Dictionary<string, object> req)
        {
            IntPtr h;
            long id = req.ContainsKey("window") && !(req["window"] is Dictionary<string, object>) ? Program.Long(req, "window", 0) : 0;
            bool back;
            lock (Program.Previous) back = id != 0 && Program.Previous.Contains(new IntPtr(id));
            // A window other than Chrome's may be named only to give focus back to one this helper
            // moved away from
            if (back && !Windows.IsBrowser(new IntPtr(id)))
            {
                h = new IntPtr(id);
                if (!Native.IsWindow(h) || !Native.IsWindowVisible(h)) throw new HelperError("NO_WINDOW", "That window has closed");
            }
            else h = Target.Browser(req, true);
            Due.Before("No window was brought forward.");
            var prev = Native.GetForegroundWindow();
            bool moved = Forward(h);
            var r = new Dictionary<string, object>();
            r["window"] = Windows.IsBrowser(h) ? Windows.Describe(h) : Describe(h);
            r["broughtForward"] = moved;
            if (moved) { r["previous"] = Describe(prev); Program.RememberPrevious(prev); }
            return r;
        }

        public static Dictionary<string, object> Describe(IntPtr h)
        {
            var d = new Dictionary<string, object>();
            d["id"] = h.ToInt64(); d["title"] = Native.Text(h);
            return d;
        }

        // Brings a window to the front and confirms it. Returns false when it already was.
        [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);

        public static bool Forward(IntPtr h)
        {
            if (IsHungAppWindow(h)) throw new HelperError("NOT_RESPONDING", "'" + Native.Text(h) + "' is not responding, so it was not brought forward");
            return Bounded.Act("Bringing a window forward", 3000, () => ForwardNow(h));
        }

        static bool ForwardNow(IntPtr h)
        {
            if (Native.GetForegroundWindow() == h && !Native.IsIconic(h)) return false;
            if (Native.IsIconic(h)) Native.ShowWindow(h, Native.SW_RESTORE);
            var fg = Native.GetForegroundWindow();
            uint me = Native.GetCurrentThreadId();
            // Joining the input of a window that stopped responding can stall, so skip it then
            uint fgThread = fg == IntPtr.Zero || IsHungAppWindow(fg) ? 0 : Native.Thread(fg);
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

    }

    // The foreground around a desktop step that brings a Chrome window forward. Bringing it forward
    // and giving focus back both go through here, so focus is given back only from a window this
    // helper put in front, never from one the user chose since, and restoredFocus is reported only
    // once the window that was in front is seen in front again.
    sealed class FocusLease
    {
        readonly IntPtr browser;
        public readonly bool WasMinimized;
        IntPtr previous;
        bool tried;

        public FocusLease(IntPtr browser) { this.browser = browser; WasMinimized = Native.IsIconic(browser); }

        // Brings the browser window forward. False when it already was in front. The window in front
        // before the first try is the one focus goes back to, even when a try fails or times out after
        // Windows has already acted on it.
        public bool Bring(string notDone)
        {
            Due.Before(notDone);
            if (!tried) { previous = Native.GetForegroundWindow(); tried = true; }
            return Focus.Forward(browser);
        }

        // In front now because of this step: the browser window or a window it owns, such as its
        // saved-login list or a prompt the step raised
        bool Ours(IntPtr fg) { return fg == browser || (fg != IntPtr.Zero && Windows.Root(fg) == browser); }

        // Runs whether the step worked or not. Says nothing when this step never moved focus.
        public void Release(Dictionary<string, object> result)
        {
            if (!tried) return;
            bool movedAway = previous != IntPtr.Zero && previous != browser;
            // A Windows sign-in prompt waits for the user, so it keeps the front and Chrome stays as it is
            var prompt = Program.OpenUserOnlyPrompt();
            if (prompt != null)
            {
                if (movedAway) result["restoredFocus"] = false;
                result["restored"] = false;
                result["userOnlyPrompt"] = prompt.Title;
                result["restoreProblem"] = "A Windows sign-in prompt titled '" + prompt.Title + "' is open for the user, so it was left in front.";
                return;
            }
            string problem = null;
            if (movedAway)
            {
                var fg = Native.GetForegroundWindow();
                if (fg == previous) { }
                else if (!Ours(fg)) problem = "'" + Native.Text(fg) + "' came to the front meanwhile, so it was left there.";
                else if (!Native.IsWindow(previous) || !Native.IsWindowVisible(previous)) problem = "The window that was in front has closed.";
                else
                {
                    Thread.Sleep(150);
                    fg = Native.GetForegroundWindow();
                    if (!Ours(fg)) { if (fg != previous) problem = "'" + Native.Text(fg) + "' came to the front meanwhile, so it was left there."; }
                    else
                    {
                        try { Focus.Forward(previous); } catch (HelperError e) { problem = e.Message; }
                    }
                }
            }
            // Minimized again only once Chrome is no longer in front, so minimizing never hands the
            // front to some other window
            if (WasMinimized && Native.IsWindow(browser) && !Native.IsIconic(browser) && !Ours(Native.GetForegroundWindow()))
                Native.ShowWindow(browser, 7); // minimized, without taking focus
            bool focusBack = !movedAway || Native.GetForegroundWindow() == previous;
            if (movedAway) result["restoredFocus"] = focusBack;
            if (movedAway && !focusBack && problem == null) problem = "'" + Native.Text(Native.GetForegroundWindow()) + "' is in front instead.";
            if (problem != null) result["restoreProblem"] = problem;
            result["restored"] = focusBack && (!WasMinimized || !Native.IsWindow(browser) || Native.IsIconic(browser));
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
            long since = Program.Long(req, "since", 0);
            // Without since, a dialog already open counts too, as INTERFACES says. With since, only
            // one first seen after it.
            bool existing = Program.Bool(req, "existing", since == 0);
            string kind = Program.Str(req, "kind", "any");
            long dialogId = Program.Long(req, "dialog", 0);
            // The request's one deadline: the wait for the dialog leaves time to fill it, see it close
            // and look for the file
            int timeout = Due.Left;
            var opDeadline = Environment.TickCount + timeout;
            var waitStarted = Environment.TickCount;
            int afterMs = Math.Min(6500, Math.Max(timeout / 2, 1000));
            int confirmMs = (int)Math.Min(Program.Long(req, "confirmMs", 1500), afterMs / 3);
            if (kind != "any" && kind != "save" && kind != "open")
                throw new HelperError("INVALID_ARGUMENT", "kind is save, open or any");
            if (!cancel && paths.Count == 0) throw new HelperError("BAD_PATH", "Give path, paths, or cancel. Nothing was touched.");
            var started = DateTime.Now;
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
                foreach (var p in paths) if (!Exists(p))
                        throw new HelperError("BAD_PATH", "'" + p + "' does not exist. Nothing was touched.");
            if (kind == "save") CheckSavePath(paths[0]);
            // The Chrome process filters dialogs directly. The window, when named, must match too.
            long chromePid = Program.Long(req, "chromePid", 0);
            var forWindow = new Dictionary<string, object>(req); forWindow.Remove("chromePid");
            IntPtr browser = Target.Browser(forWindow, false);
            if (!existing && since == 0) since = Program.NowMs();
            Func<Seen, bool> mine = s =>
                (s.Kind == "save" || s.Kind == "open" || s.Kind == "folder") &&
                (kind == "any" || s.Kind == kind || (kind == "open" && s.Kind == "folder")) &&
                (existing || s.FirstSeen >= since) &&
                // Chrome draws file dialogs from a child process, so the browser process is the one
                // that owns the window the dialog sits on
                (chromePid == 0 || (s.Browser != IntPtr.Zero && Native.Pid(s.Browser) == (uint)chromePid)) &&
                (dialogId == 0 || s.Hwnd.ToInt64() == dialogId) &&
                (browser == IntPtr.Zero || s.Browser == browser);

            // Wait for the dialog. While waiting, a dialog this request will take is reported as
            // being answered, so the server does not answer it too.
            Seen dialog = null;
            var until = cancel ? opDeadline : opDeadline - afterMs;
            Program.AnsweringFilter = cancel ? null : mine;
            try
            {
            while (true)
            {
                var hits = watcher.Snapshot().Where(mine).ToList();
                if (hits.Count > 1)
                    throw new HelperError("AMBIGUOUS", hits.Count + " file dialogs match, and each is left open. Name one by its id as dialog.")
                        .With("dialogs", hits.Select(s => (object)s.ToJson()).ToList());
                if (hits.Count == 1) { dialog = hits[0]; break; }
                if (Environment.TickCount >= until)
                {
                    var open = watcher.Snapshot().Where(s => s.Kind == "save" || s.Kind == "open" || s.Kind == "folder").ToList();
                    var err = new HelperError("NO_DIALOG", (existing ? "No" : "No new") + " " + (kind == "any" ? "file" : kind) +
                        " dialog appeared in the " + (Environment.TickCount - waitStarted) + " ms this request had left");
                    if (open.Count > 0) err.With("otherDialogs", open.Select(s => (object)s.ToJson()).ToList());
                    throw err;
                }
                Thread.Sleep(100);
            }
            }
            finally { Program.AnsweringFilter = null; }

            var h = dialog.Hwnd;
            var result = new Dictionary<string, object>();
            result["dialog"] = dialog.ToJson();
            var over = OwnedBoxes(h);
            if (over.Count > 0)
                throw new HelperError("BLOCKED", "A box titled '" + Native.Text(over[0]) + "' is over the dialog. Both are left open. Read what it says, then answer it with prompts.press and its id.")
                    .With("box", BoxInfo(over[0])).With("dialog", dialog.ToJson());

            if (cancel)
            {
                Due.Before("Cancel was not pressed. The dialog is left open.");
                Post(h, Native.IDCANCEL);
                if (WaitGone(h, Math.Max(0, opDeadline - Environment.TickCount))) { result["cancelled"] = true; return result; }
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
                CheckSavePath(paths[0]);
            }
            if (!isOpen)
            {
                if (Exists(paths[0]))
                    throw new HelperError("TAKEN", "'" + paths[0] + "' already exists. The dialog is left open.").With("dialog", dialog.ToJson());
                var folder = Path.GetDirectoryName(paths[0]);
                if (!Exists(folder))
                {
                    // Making a folder changes the disk, so a call that overruns is one whose outcome is unknown
                    Due.Before("The folder '" + folder + "' was not made. The dialog is left open.");
                    try { Bounded.Act("Making the folder '" + folder + "'", Due.Ms(3000, "The folder was not made. The dialog is left open."), () => Directory.CreateDirectory(folder)); result["createdFolder"] = folder; }
                    catch (HelperError e) { if (e.Code == "TIMEOUT" || e.Code == "EXPIRED") throw; throw new HelperError("BAD_PATH", "The folder '" + folder + "' could not be made (" + e.Message + "). The dialog is left open.").With("dialog", dialog.ToJson()); }
                }
            }
            else
            {
                foreach (var p in paths) if (!Exists(p))
                        throw new HelperError("NOT_SET", "'" + p + "' does not exist. The dialog is left open.").With("dialog", dialog.ToJson());
            }
            string text = paths.Count > 1 ? string.Join(" ", paths.Select(p => "\"" + p + "\"")) : paths[0];
            IntPtr r;
            Due.Before("The path was not typed in. The dialog is left open.");
            if (Native.SendText(edit, Native.WM_SETTEXT, IntPtr.Zero, text, Native.SMTO_ABORTIFHUNG, MsgLimit, out r) == IntPtr.Zero)
                throw new HelperError("NOT_SET", "The dialog did not take the path in time. It is left open.");
            if (ReadBox(edit) != text) throw new HelperError("NOT_SET", "The file name box does not hold the path. The dialog is left open.");

            // Posted, not sent: a rejected name raises a modal box, and a sent message would wait on it
            var before = isOpen ? new HashSet<string>() : Siblings(paths[0]);
            var downloadsBefore = isOpen ? null : Downloads(paths[0]);
            // OK goes out only with time left to see the dialog close, so a reply never says the
            // dialog stayed open while Chrome is still taking the path
            const string okNotDone = "OK was not pressed. The dialog is left open with the path in its name box.";
            Due.Before(okNotDone);
            if (Due.Left < confirmMs + 1500) throw Due.Expired(okNotDone);
            Post(h, Native.IDOK);
            var deadline = opDeadline - confirmMs;
            while (Environment.TickCount < deadline)
            {
                Thread.Sleep(150);
                if (!Native.IsWindow(h) || !Native.IsWindowVisible(h))
                {
                    if (!WaitGone(h, Math.Min(1500, Math.Max(0, deadline - Environment.TickCount)))) continue;
                    // The dialog closing means Chrome took the paths. Whether the file landed, or
                    // the page got the files, is for the caller to confirm: "confirmed" says only
                    // what the helper itself saw on disk.
                    if (isOpen) { result["opened"] = paths.Count; result["confirmed"] = false; }
                    else
                    {
                        result["saved"] = paths[0];
                        Confirm(paths[0], confirmMs, result, downloadsBefore);
                        if (Equals(result["fileExists"], false))
                        {
                            // Windows adds the dialog's file type to a name whose extension differs,
                            // so mission.ino can land as mission.ino.txt. Report where it went.
                            var renamed = Renamed(paths[0], before);
                            if (renamed != null)
                            {
                                result["requested"] = paths[0]; result["saved"] = renamed; result["renamed"] = true;
                                result["fileExists"] = true; result.Remove("bytes"); result.Remove("stillWriting");
                                var size = Size(renamed);
                                if (size >= 0) result["bytes"] = size; else result["sizeUnknown"] = true;
                            }
                        }
                        // Confirmed only when the file is there with a size read back
                        result["confirmed"] = Equals(result["fileExists"], true) && result.ContainsKey("bytes");
                    }
                    result["paths"] = paths;
                    return result;
                }
                var boxes = OwnedBoxes(h);
                if (boxes.Count == 0) continue;
                // A box over the dialog, such as an error for the name or a question about
                // replacing a file. It is never answered blindly: both stay open, with what it says.
                var box = boxes[0];
                var info = BoxInfo(box);
                throw new HelperError("BLOCKED", "A box titled '" + Native.Text(box) + "' came up over the dialog. Both are left open.")
                    .With("box", info).With("dialog", dialog.ToJson());
            }
            // OK went out, so Chrome may still take the path after this reply
            throw new HelperError("TIMEOUT", "OK was pressed, but the dialog had not closed when the request's time ran out, so whether Chrome takes the path is unknown. Check the destination and prompts.list.")
                .With("outcomeUnknown", true).With("dialog", dialog.ToJson());
        }

        // A file's size, or -1 when the disk does not answer in time
        static long Size(string path)
        {
            try { return Bounded.Run("Reading the file's size", Due.Ms(2000, ""), () => new FileInfo(path).Length); }
            catch (HelperError) { return -1; }
        }

        // A Save As closing means Chrome took the name. The file itself can take longer, so wait a
        // little for it and say what is there.
        static HashSet<string> Downloads(string path)
        {
            try { return Bounded.Run("Listing the folder", 2000, () => new HashSet<string>(Directory.GetFiles(Path.GetDirectoryName(path), "*.crdownload"), StringComparer.OrdinalIgnoreCase)); }
            catch { return null; }
        }

        static void Confirm(string path, int ms, Dictionary<string, object> result, HashSet<string> downloadsBefore)
        {
            var until = Environment.TickCount + ms;
            while (true)
            {
                bool there;
                try { there = Exists(path); }
                catch (HelperError) { result["fileExists"] = "unknown"; result["checkProblem"] = "The folder did not answer in time after the save"; return; }
                if (there)
                {
                    // Chrome can create the file empty and write it after, so wait for its size to
                    // hold still before reporting it
                    long size = -1;
                    while (true)
                    {
                        long now = Size(path);
                        if (now < 0 || (now == size && now > 0)) break;
                        size = now;
                        if (Environment.TickCount >= until) break;
                        Thread.Sleep(250);
                    }
                    result["fileExists"] = true;
                    // A size that could not be read is said to be unknown, never given as a number
                    if (size >= 0) result["bytes"] = size; else result["sizeUnknown"] = true;
                    if (size == 0) result["stillWriting"] = true;
                    return;
                }
                if (Environment.TickCount >= until) break;
                Thread.Sleep(150);
            }
            result["fileExists"] = false;
            // Chrome writes a download to "Unconfirmed <n>.crdownload" or "<name>.crdownload" in the
            // folder first, so a file still arriving is said to be downloading
            // Only a download file that appeared after OK counts, so another download is not mistaken for this one
            var nowDl = Downloads(path);
            if (downloadsBefore != null && nowDl != null && nowDl.Any(f => !downloadsBefore.Contains(f))) result["downloading"] = true;
        }

        static void Post(IntPtr h, int id)
        {
            if (!Native.PostMessage(h, Native.WM_COMMAND, new IntPtr(id), IntPtr.Zero))
                throw new HelperError("INTERNAL", "PostMessage failed with Win32 error " + Marshal.GetLastWin32Error());
        }

        // A file saved after the request began, named the requested path plus one more extension
        static readonly string[] Unfinished = { ".crdownload", ".tmp", ".part", ".partial", ".download" };

        static HashSet<string> Siblings(string path)
        {
            try { return Bounded.Run("Listing the folder", 2000, () => new HashSet<string>(Directory.GetFiles(Path.GetDirectoryName(path), Path.GetFileName(path) + ".*"), StringComparer.OrdinalIgnoreCase)); }
            catch { return null; }
        }

        // A finished file that was not there before, named the path plus exactly one more extension
        static string Renamed(string path, HashSet<string> before)
        {
            var name = Path.GetFileName(path);
            // Without a listing from before OK, nothing can be told apart, so nothing is guessed
            var now = Siblings(path);
            if (before == null || now == null) return null;
            var hits = now.Where(f => !before.Contains(f) &&
                !Unfinished.Any(u => f.EndsWith(u, StringComparison.OrdinalIgnoreCase)) &&
                Path.GetFileName(f).Substring(name.Length).LastIndexOf('.') == 0).ToList();
            return hits.Count == 1 ? hits[0] : null;
        }

        // Before anything is watched: the drive or share must exist and the path must fit
        static void CheckSavePath(string p)
        {
            if (p.Length > 259) throw new HelperError("BAD_PATH", "'" + p + "' is longer than Windows allows (259 characters). Nothing was touched.");
            var root = Path.GetPathRoot(p);
            if (!Exists(root)) throw new HelperError("BAD_PATH", "'" + root + "' does not exist or did not answer. Nothing was touched.");
        }

        // A network path can take a long time to answer, so its checks run under a time limit
        static bool Exists(string p)
        {
            try { return Bounded.Run("Checking " + p, 3000, () => File.Exists(p) || Directory.Exists(p)); }
            catch (HelperError) { throw new HelperError("BAD_PATH", "'" + p + "' did not answer within 3 s. Nothing more was done."); }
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
            // A newer box draws its text where window messages cannot read it, and can take a
            // moment to show it, so read it through UI Automation, trying a few times
            for (int attempt = 0; lines.Count == 0 && attempt < 4; attempt++)
            {
                if (attempt > 0) Thread.Sleep(200);
                try
                {
                    var more = Bounded.Run("Reading a box", 1500, () =>
                        Uia.Walk(AutomationElement.FromHandle(box), 60).Where(e => e.Current.ControlType == ControlType.Text)
                            .Select(e => e.Current.Name).Where(n => !string.IsNullOrEmpty(n)).Distinct().ToList());
                    lines.AddRange(more);
                }
                catch (HelperError) { break; }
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

        // Each window message waits no longer than the request has left, and at most 2 s. Worked out
        // again before every message.
        static uint MsgLimit { get { return (uint)Due.Ms(2000, "The dialog is left open."); } }

        static string ReadBox(IntPtr edit)
        {
            IntPtr r;
            if (Native.ReadText(edit, Native.WM_GETTEXTLENGTH, IntPtr.Zero, null, Native.SMTO_ABORTIFHUNG, MsgLimit, out r) == IntPtr.Zero) return null;
            var sb = new StringBuilder(r.ToInt32() + 1);
            if (Native.ReadText(edit, Native.WM_GETTEXT, new IntPtr(sb.Capacity), sb, Native.SMTO_ABORTIFHUNG, MsgLimit, out r) == IntPtr.Zero) return null;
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
                if (browser != IntPtr.Zero && s.Browser != browser && s.Kind != "credential" && s.Kind != "system") continue;
                list.Add(Read(s, timeout));
            }
            var r = new Dictionary<string, object>();
            r["prompts"] = list;
            return r;
        }

        public static Dictionary<string, object> Read(Seen s, int timeout) { return Read(s, timeout, true); }

        // Reads one prompt's own window and nothing else. A browser window is never read this way,
        // since it holds the user's pages and lists.
        public static Dictionary<string, object> Read(Seen s, int timeout, bool counted)
        {
            var d = s.ToJson();
            if (s.Kind == "box") { var info = FileDialogs.BoxInfo(s.Hwnd); d["text"] = info["text"]; d["buttons"] = info["buttons"]; return d; }
            if (s.Kind == "save" || s.Kind == "open" || s.Kind == "folder") { d["buttons"] = new string[0]; d["answerWith"] = "file_dialog"; return d; }
            if (Windows.IsBrowser(s.Hwnd)) { d["readProblem"] = "a browser window is not read"; return d; }
            try
            {
                var read = Bounded.Run("Reading a Chrome prompt", timeout, counted, () =>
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
                (kind == null || x.Kind == (kind == "prompt" ? "bubble" : kind))).ToList();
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
            if (s.Kind == "credential")
                throw new HelperError("USER_ONLY_PROMPT", "'" + s.Title + "' is a Windows sign-in prompt. Only the user can answer it, so nothing was done.").With("prompt", s.ToJson());
            if (s.Kind == "system")
                throw new HelperError("NOT_CHROME", "'" + s.Title + "' is a Windows prompt. The helper reports it but does not answer it, since it cannot tell which program raised it.")
                    .With("prompt", s.ToJson());
            if (s.Kind == "save" || s.Kind == "open" || s.Kind == "folder")
                throw new HelperError("INVALID_ARGUMENT", "A file dialog is answered with file_dialog, not prompts.press").With("prompt", s.ToJson());
            if (Windows.IsBrowser(h)) throw new HelperError("NO_PROMPT", "That is a browser window, not a prompt");
            var result = new Dictionary<string, object>();
            result["prompt"] = s.ToJson();
            Due.Before("Nothing was pressed.");
            if (s.Kind == "box")
            {
                var target = Native.Children(h).FirstOrDefault(c => Native.Class(c) == "Button" &&
                    string.Equals(Native.Text(c).Replace("&", ""), button, StringComparison.OrdinalIgnoreCase));
                if (target == IntPtr.Zero)
                    throw new HelperError("NO_BUTTON", "The box has no button named '" + button + "'").With("box", FileDialogs.BoxInfo(h));
                if (!Native.PostMessage(h, Native.WM_COMMAND, new IntPtr(Native.GetDlgCtrlID(target)), target))
                    throw new HelperError("NO_BUTTON", "Windows refused the press (error " + Marshal.GetLastWin32Error() + ")").With("box", FileDialogs.BoxInfo(h));
            }
            else
            {
                var names = Bounded.Act("Pressing a button in a Chrome prompt", Due.Ms(timeout, "Nothing was pressed."), () =>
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
