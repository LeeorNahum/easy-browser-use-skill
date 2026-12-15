using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Windows.Automation;

namespace EasyBrowserUse.Helper
{
    // Picks a saved login from Chrome's own suggestion list under a sign-in field, so no agent reads
    // or types a password. The list is a popup window Chrome owns, outside the page.
    static class SavedLogin
    {
        const int SettleMs = 900;
        sealed class Row
        {
            public AutomationElement Element;
            public string Name;
            public bool Selected;
        }

        public static object Pick(Dictionary<string, object> req, Watcher watcher)
        {
            IntPtr browser = Target.Browser(req, true);
            string account = Program.Str(req, "account", null);
            int openWait = (int)Program.Long(req, "openWaitMs", 2500);
            int timeout = (int)Program.Long(req, "timeoutMs", 4000);
            bool restore = Program.Bool(req, "restoreFocus", true);
            var result = new Dictionary<string, object>();
            result["window"] = Windows.Describe(browser);
            IntPtr previous = IntPtr.Zero;

            try
            {
                // The list opens when the field is clicked. The extension focuses the field. When the
                // list is not open yet, click the field here, which needs the window in front.
                var popup = FindList(watcher, browser, timeout, 300);
                if (popup == null)
                {
                    var point = FieldPoint(req, browser);
                    if (point == null)
                        throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome's saved-login list is not open, and no field position was given to open it. Click the field first, or pass field.");
                    previous = Native.GetForegroundWindow();
                    bool moved = Focus.Forward(browser);
                    result["broughtForward"] = moved;
                    if (!moved) previous = IntPtr.Zero;
                    Input.ClickAt(browser, point[0], point[1]);
                    result["clickedField"] = true;
                    popup = FindList(watcher, browser, timeout, openWait);
                    if (popup == null)
                        throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome showed no saved-login list for the field. Chrome may have no saved login for this site, or the field is not a sign-in field.");
                }
                result["listId"] = popup.Hwnd.ToInt64();

                var rows = Rows(popup.Hwnd, timeout);
                var names = rows.Select(r => r.Name).Distinct().ToList();
                result["shown"] = names;
                var choices = rows.Where(r => !IsManageRow(r.Name)).ToList();
                List<Row> hits;
                if (string.IsNullOrEmpty(account))
                {
                    hits = DistinctByName(choices);
                    if (hits.Count != 1)
                        throw new HelperError(hits.Count == 0 ? "SAVED_LOGIN_NOT_FOUND" : "SAVED_LOGIN_AMBIGUOUS",
                            hits.Count == 0 ? "Chrome's list offers no saved login" : "Chrome's list offers " + hits.Count + " saved logins. Name the account.")
                            .With("shown", names);
                }
                else
                {
                    hits = DistinctByName(choices.Where(r => string.Equals(FirstLine(r.Name), account, StringComparison.OrdinalIgnoreCase)).ToList());
                    if (hits.Count == 0)
                        hits = DistinctByName(choices.Where(r => r.Name.IndexOf(account, StringComparison.OrdinalIgnoreCase) >= 0).ToList());
                    if (hits.Count == 0)
                        throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome's list has no saved login for '" + account + "'").With("shown", names);
                    if (hits.Count > 1)
                        throw new HelperError("SAVED_LOGIN_AMBIGUOUS", "More than one saved login matches '" + account + "'").With("shown", names);
                }
                var target = hits[0];
                result["picked"] = FirstLine(target.Name);

                // Chrome ignores a choice made in the first moments after its list opens, a guard
                // against clicks meant for the page, so let the list settle first
                var age = Program.NowMs() - popup.FirstSeen;
                if (age < SettleMs) Thread.Sleep((int)(SettleMs - age));

                // First try UI Automation, which needs neither focus nor input
                string how = TryInvoke(target, timeout);
                if (how != null && FileDialogs.WaitGone(popup.Hwnd, 1200))
                {
                    result["method"] = how;
                    return result;
                }

                // Otherwise walk the list with the arrow keys, which Chrome takes only in front
                if (previous == IntPtr.Zero)
                {
                    var prev = Native.GetForegroundWindow();
                    bool moved = Focus.Forward(browser);
                    result["broughtForward"] = moved;
                    if (moved) previous = prev;
                }
                if (!Native.IsWindowVisible(popup.Hwnd))
                    throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome closed its list when its window came forward. Click the field again.");
                for (int step = 0; step < 30; step++)
                {
                    var now = Rows(popup.Hwnd, timeout);
                    var sel = now.FirstOrDefault(r => r.Selected);
                    if (sel != null && sel.Name == target.Name)
                    {
                        Keys(browser, Input.VK_RETURN);
                        if (!FileDialogs.WaitGone(popup.Hwnd, 1500))
                            throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome's list stayed open after choosing '" + result["picked"] + "'");
                        result["method"] = "keys";
                        return result;
                    }
                    Keys(browser, Input.VK_DOWN);
                    Thread.Sleep(60);
                }
                throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Walking Chrome's list never reached '" + result["picked"] + "'").With("shown", names);
            }
            finally
            {
                if (restore && previous != IntPtr.Zero) Focus.Restore(previous, result);
            }
        }

        // A key goes only to the window in front, so check that first, every time
        static void Keys(IntPtr browser, ushort vk)
        {
            if (Native.GetForegroundWindow() != browser)
                throw new HelperError("NO_FOCUS", "Another window came to the front, so no key was sent").With("foreground", Focus.Describe(Native.GetForegroundWindow()));
            Native.Key(vk);
        }

        static bool IsManageRow(string name)
        {
            var n = name.ToLowerInvariant();
            return n.StartsWith("manage ") || n.StartsWith("use a passkey") || n.StartsWith("show all saved") ||
                n.StartsWith("suggest strong password") || n.StartsWith("use password for") || n.StartsWith("generate");
        }

        static string FirstLine(string s)
        {
            var i = s.IndexOfAny(new[] { '\n', '\r' });
            return (i < 0 ? s : s.Substring(0, i)).Trim();
        }

        static List<Row> DistinctByName(List<Row> rows)
        {
            var seen = new HashSet<string>(); var list = new List<Row>();
            foreach (var r in rows) if (seen.Add(r.Name)) list.Add(r);
            return list;
        }

        // Chrome's list is a popup owned by the browser window, holding list items
        static Seen FindList(Watcher watcher, IntPtr browser, int timeout, int waitMs)
        {
            var until = Environment.TickCount + waitMs;
            while (true)
            {
                foreach (var s in watcher.Snapshot().Where(x => x.Kind == "bubble" && x.Browser == browser))
                {
                    try { if (Rows(s.Hwnd, timeout).Count > 0) return s; } catch (HelperError) { }
                }
                if (Environment.TickCount >= until) return null;
                Thread.Sleep(100);
            }
        }

        static List<Row> Rows(IntPtr popup, int timeout)
        {
            return Bounded.Run("Reading Chrome's saved-login list", timeout, () =>
            {
                var list = new List<Row>();
                foreach (var e in Uia.Walk(AutomationElement.FromHandle(popup), 200))
                {
                    var c = e.Current;
                    if (c.ControlType != ControlType.ListItem && c.ControlType != ControlType.MenuItem && c.ControlType != ControlType.DataItem) continue;
                    if (string.IsNullOrEmpty(c.Name)) continue;
                    object p; bool selected = false;
                    if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) selected = ((SelectionItemPattern)p).Current.IsSelected;
                    list.Add(new Row { Element = e, Name = c.Name, Selected = selected });
                }
                return list;
            });
        }

        static string TryInvoke(Row row, int timeout)
        {
            try
            {
                return Bounded.Run("Choosing in Chrome's saved-login list", timeout, () =>
                {
                    object p;
                    if (row.Element.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); return "invoke"; }
                    return (string)null;
                });
            }
            catch (HelperError) { return null; }
            catch (ElementNotAvailableException) { return null; }
        }

        // The field's centre on screen, from the page.rect the extension gives: field {x, y, width,
        // height, devicePixelRatio} in CSS pixels of the viewport. The viewport's place on screen is
        // the page area Chrome draws into, read from the window itself.
        static int[] FieldPoint(Dictionary<string, object> req, IntPtr browser)
        {
            object f;
            if (!req.TryGetValue("field", out f) || !(f is Dictionary<string, object>)) return null;
            var field = (Dictionary<string, object>)f;
            double x = Convert.ToDouble(field["x"]), y = Convert.ToDouble(field["y"]);
            double w = field.ContainsKey("width") ? Convert.ToDouble(field["width"]) : 0;
            double h = field.ContainsKey("height") ? Convert.ToDouble(field["height"]) : 0;
            double dpr = field.ContainsKey("devicePixelRatio") ? Convert.ToDouble(field["devicePixelRatio"]) : 1;
            var page = Input.PageArea(browser);
            if (page == null) throw new HelperError("NO_WINDOW", "Chrome's page area was not found in its window");
            // A little in from the left edge, where a field's own buttons never sit
            int sx = page[0] + (int)Math.Round((x + Math.Min(w / 2, 24)) * dpr);
            int sy = page[1] + (int)Math.Round((y + h / 2) * dpr);
            if (sx < page[0] || sy < page[1] || sx >= page[0] + page[2] || sy >= page[1] + page[3])
                throw new HelperError("NOT_INTERACTABLE", "The field is outside the visible page. Scroll it into view first.");
            return new[] { sx, sy };
        }

        // For diagnosis: every element of a Chrome popup with its role, name and patterns
        public static object Inspect(Dictionary<string, object> req, Watcher watcher)
        {
            long id = Program.Long(req, "id", 0);
            int timeout = (int)Program.Long(req, "timeoutMs", 4000);
            var h = new IntPtr(id);
            if (id == 0 || !Native.IsWindow(h)) throw new HelperError("NO_PROMPT", "No window has id " + id);
            return Bounded.Run("Inspecting a Chrome window", timeout, () =>
            {
                var list = new List<object>();
                foreach (var e in Uia.Walk(AutomationElement.FromHandle(h), 300))
                {
                    var d = Uia.Describe(e);
                    d["patterns"] = e.GetSupportedPatterns().Select(pat => pat.ProgrammaticName.Replace("PatternIdentifiers.Pattern", "")).ToList();
                    var r = e.Current.BoundingRectangle;
                    if (!r.IsEmpty) d["rect"] = new[] { (int)r.X, (int)r.Y, (int)r.Width, (int)r.Height };
                    object p;
                    if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) d["selected"] = ((SelectionItemPattern)p).Current.IsSelected;
                    list.Add(d);
                }
                var o = new Dictionary<string, object>(); o["elements"] = list;
                return (object)o;
            });
        }
    }

    static class Input
    {
        public const ushort VK_DOWN = 0x28, VK_RETURN = 0x0D;

        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
        public struct POINT { public int X, Y; }

        // The page area is the largest visible Chrome_RenderWidgetHostHWND inside the window
        public static int[] PageArea(IntPtr browser)
        {
            int[] best = null;
            foreach (var c in Native.Children(browser))
            {
                if (Native.Class(c) != "Chrome_RenderWidgetHostHWND" || !Native.IsWindowVisible(c)) continue;
                var r = Native.Rect(c);
                if (best == null || r[2] * r[3] > best[2] * best[3]) best = r;
            }
            return best;
        }

        // One left click at a screen point, which must land inside the given window. The pointer
        // goes back where it was.
        public static void ClickAt(IntPtr browser, int x, int y)
        {
            var pt = new POINT { X = x, Y = y };
            var under = Windows.Root(WindowFromPoint(pt));
            if (under != browser)
                throw new HelperError("NOT_INTERACTABLE", "Another window covers the field at that point").With("covering", Focus.Describe(under));
            if (Native.GetForegroundWindow() != browser)
                throw new HelperError("NO_FOCUS", "The Chrome window is not in front, so no click was sent");
            POINT was; GetCursorPos(out was);
            SetCursorPos(x, y);
            mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
            mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
            Thread.Sleep(30);
            SetCursorPos(was.X, was.Y);
        }
    }
}
