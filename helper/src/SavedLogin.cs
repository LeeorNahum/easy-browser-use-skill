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
        const int RecentMs = 5000;

        static bool AccountMatches(string row, string account)
        {
            var c = StringComparison.OrdinalIgnoreCase;
            var first = FirstLine(row);
            if (string.Equals(row.Trim(), account, c) || string.Equals(first, account, c)) return true;
            // Chrome's own label around the account, compared whole: "Password for <account>"
            const string label = "Password for ";
            return first.StartsWith(label, c) && string.Equals(first.Substring(label.Length).Trim(), account, c);
        }
        sealed class Row
        {
            public AutomationElement Element;
            public string Name;
            public bool Selected;
            public string Place;   // where the row sits, so two rows with one name stay two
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
            bool wasMinimized = Native.IsIconic(browser);
            bool movedIt = false;
            var started = Program.NowMs();
            if (!(req.ContainsKey("field") && req["field"] is Dictionary<string, object>))
                throw new HelperError("INVALID_ARGUMENT", "saved_login.pick needs field, the field's rect from page.rect");
            // A minimized window has no page on screen and no list open, so it is placed after it comes forward
            int[] point = Native.IsIconic(browser) ? null : FieldPoint(req, browser);

            try
            {
                // A list already open is taken only when it opened in the last few seconds, which is
                // the extension having just focused the field. Otherwise the helper clicks the field
                // itself and takes only a list that opens after that click.
                var popup = point == null ? null : FindList(watcher, browser, timeout, 300, started - RecentMs, point);
                if (popup == null)
                {
                    previous = Native.GetForegroundWindow();
                    bool moved = Focus.Forward(browser);
                    result["broughtForward"] = moved;
                    movedIt = movedIt || moved;
                    if (!moved) previous = IntPtr.Zero;
                    // A window that was minimized has moved, so place the field again
                    point = FieldPoint(req, browser);
                    var clickedAt = Program.NowMs();
                    Input.ClickAt(browser, point[0], point[1]);
                    result["clickedField"] = true;
                    popup = FindList(watcher, browser, timeout, openWait, clickedAt, point);
                    if (popup == null && Native.GetForegroundWindow() == browser && Input.PageAt(browser, point[0], point[1]))
                    {
                        // Chrome also opens the list on the down arrow in the field just clicked
                        Keys(browser, Input.VK_DOWN);
                        result["pressedDown"] = true;
                        popup = FindList(watcher, browser, timeout, openWait, clickedAt, point);
                    }
                    if (popup == null)
                    {
                        // Say where Chrome's lists were, if any, so a list in the wrong place shows up
                        var near = watcher.Snapshot().Where(x => x.Kind == "bubble" && x.Browser == browser).Select(x => (object)Native.Rect(x.Hwnd)).ToList();
                        if (near.Count > 0) result["listsSeenAt"] = near;
                    }
                    if (popup == null)
                        throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome showed no saved-login list for the field. Chrome may have no saved login for this site, the field may not be a sign-in field, or another window took the front.")
                            .With("foreground", Focus.Describe(Native.GetForegroundWindow())).With("clickedAt", new[] { point[0], point[1] })
                            .With("field", new[] { point[2], point[3], point[5] - point[2], point[4] - point[3] }).With("listsSeenAt", result.ContainsKey("listsSeenAt") ? result["listsSeenAt"] : null);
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
                    // The account must match exactly: the whole row, its first line, or its last word
                    // (Chrome names a row "Password for <account>" in English)
                    hits = DistinctByName(choices.Where(r => AccountMatches(r.Name, account)).ToList());
                    if (hits.Count == 0)
                        throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome's list has no saved login for '" + account + "'").With("shown", names);
                    if (hits.Count > 1)
                        throw new HelperError("SAVED_LOGIN_AMBIGUOUS", "More than one saved login matches '" + account + "'").With("shown", names);
                }
                var target = hits[0];
                result["picked"] = string.IsNullOrEmpty(account) ? FirstLine(target.Name) : account;
                result["row"] = target.Name;

                // Chrome ignores a choice made in the first moments after its list opens, a guard
                // against clicks meant for the page, so let the list settle first
                var age = Program.NowMs() - popup.FirstSeen;
                if (age < SettleMs) Thread.Sleep((int)(SettleMs - age));

                // First try UI Automation, which needs neither focus nor input
                string how = TryInvoke(target, timeout);
                if (how == null) result["invokeProblem"] = "Chrome's row could not be chosen through UI Automation";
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
                    movedIt = movedIt || moved;
                    if (moved) previous = prev;
                }
                for (int step = 0; step < 30; step++)
                {
                    if (!Native.IsWindowVisible(popup.Hwnd))
                        throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome closed its list before a login was chosen, so no key was sent. Try again.");
                    var now = Rows(popup.Hwnd, timeout);
                    var sel = now.FirstOrDefault(r => r.Selected);
                    // Reading the rows takes a moment, so check again that the list is still there
                    if (!Native.IsWindowVisible(popup.Hwnd))
                        throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome closed its list before a login was chosen, so no key was sent. Try again.");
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
                if (restore) Focus.PutBack(browser, wasMinimized, previous, movedIt, result);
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
            // The same row can appear twice in Chrome's tree, at one place. Rows at different places
            // are different rows, even with one name.
            var seen = new HashSet<string>(); var list = new List<Row>();
            foreach (var r in rows) if (seen.Add(r.Name + "|" + r.Place)) list.Add(r);
            return list;
        }

        // Chrome's list is a popup owned by the browser window that holds a List with rows, first
        // seen no earlier than notBefore
        static Seen FindList(Watcher watcher, IntPtr browser, int timeout, int waitMs, long notBefore, int[] field)
        {
            var until = Environment.TickCount + waitMs;
            while (true)
            {
                foreach (var s in watcher.Snapshot().Where(x => x.Kind == "bubble" && x.Browser == browser && x.FirstSeen >= notBefore && AtField(x.Hwnd, field)))
                {
                    try { if (Rows(s.Hwnd, timeout).Count > 0) return s; } catch (HelperError) { }
                }
                if (Environment.TickCount >= until) return null;
                Thread.Sleep(100);
            }
        }

        // Chrome opens its list right under the field, or above it near the bottom of the screen,
        // starting near the field's left edge
        static bool AtField(IntPtr popup, int[] field)
        {
            // field holds the click point, then the field's left, top, bottom and right on screen.
            // Chrome starts its list somewhere along the field, not always at its left edge.
            var r = Native.Rect(popup);
            bool across = r[0] >= field[2] - 40 && r[0] <= field[5];
            bool below = r[1] >= field[4] - 12 && r[1] <= field[4] + 40;
            bool above = r[1] + r[3] <= field[3] + 12 && r[1] + r[3] >= field[3] - 40;
            return across && (below || above);
        }

        static List<Row> Rows(IntPtr popup, int timeout)
        {
            return Bounded.Run("Reading Chrome's saved-login list", timeout, () =>
            {
                var list = new List<Row>();
                if (Windows.IsBrowser(popup)) return list;
                var root = AutomationElement.FromHandle(popup);
                var box = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.List));
                if (box == null) return list;
                foreach (var e in Uia.Walk(box, 200))
                {
                    var c = e.Current;
                    if (c.ControlType != ControlType.ListItem) continue;
                    if (string.IsNullOrEmpty(c.Name)) continue;
                    object p; bool selected = false;
                    if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) selected = ((SelectionItemPattern)p).Current.IsSelected;
                    var b = c.BoundingRectangle;
                    list.Add(new Row { Element = e, Name = c.Name, Selected = selected, Place = b.IsEmpty ? "" : ((int)b.X) + "," + ((int)b.Y) });
                }
                return list;
            });
        }

        static string TryInvoke(Row row, int timeout)
        {
            try
            {
                return Bounded.Act("Choosing in Chrome's saved-login list", timeout, () =>
                {
                    object p;
                    if (row.Element.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); return "invoke"; }
                    return (string)null;
                });
            }
            catch (HelperError e) { if (e.Code == "TIMEOUT") throw; return null; }
            catch (ElementNotAvailableException) { return null; }
        }

        // The field's centre on screen, from the page.rect the extension gives: field {x, y, width,
        // height, devicePixelRatio} in CSS pixels of the viewport. The viewport's place on screen is
        // the page area Chrome draws into, read from the window itself.
        static int[] FieldPoint(Dictionary<string, object> req, IntPtr browser) { return PagePoint(req, "field", browser, true); }

        // A point on screen inside an element whose rect in CSS pixels of the viewport the extension
        // gave: its centre, or near its left edge for a text field
        public static int[] PagePoint(Dictionary<string, object> req, string key, IntPtr browser, bool nearLeft)
        {
            object f;
            if (!req.TryGetValue(key, out f) || !(f is Dictionary<string, object>)) return null;
            var field = (Dictionary<string, object>)f;
            if (!field.ContainsKey("x") || !field.ContainsKey("y"))
                throw new HelperError("INVALID_ARGUMENT", key + " needs x and y, from page.rect");
            double x = Convert.ToDouble(field["x"]), y = Convert.ToDouble(field["y"]);
            double w = field.ContainsKey("width") ? Convert.ToDouble(field["width"]) : 0;
            double h = field.ContainsKey("height") ? Convert.ToDouble(field["height"]) : 0;
            double dpr = field.ContainsKey("devicePixelRatio") ? Convert.ToDouble(field["devicePixelRatio"]) : 1;
            var page = Input.PageArea(browser, field.ContainsKey("viewport") ? field["viewport"] as Dictionary<string, object> : null, dpr);
            if (page == null) throw new HelperError("NO_WINDOW", "Chrome's page area was not found in its window");
            // A little in from the left edge, where a field's own buttons never sit
            int sx = page[0] + (int)Math.Round((x + (nearLeft ? Math.Min(w / 2, 24) : w / 2)) * dpr);
            int sy = page[1] + (int)Math.Round((y + h / 2) * dpr);
            if (sx < page[0] || sy < page[1] || sx >= page[0] + page[2] || sy >= page[1] + page[3])
                throw new HelperError("NOT_INTERACTABLE", "The element is outside the visible page. Scroll it into view first.");
            return new[] { sx, sy, page[0] + (int)Math.Round(x * dpr), page[1] + (int)Math.Round(y * dpr), page[1] + (int)Math.Round((y + h) * dpr), page[0] + (int)Math.Round((x + w) * dpr) };
        }

        // For diagnosis: every element of a Chrome popup with its role, name and patterns
        public static object Inspect(Dictionary<string, object> req, Watcher watcher)
        {
            long id = Program.Long(req, "id", 0);
            int timeout = (int)Program.Long(req, "timeoutMs", 4000);
            var h = new IntPtr(id);
            // Only a prompt's own window, never a browser window or anything the watcher does not know
            if (id == 0 || !watcher.Snapshot().Any(x => x.Hwnd == h) || Windows.IsBrowser(h))
                throw new HelperError("NO_PROMPT", "No open Chrome prompt has id " + id);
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

    // A real click on the page, for the rare element that ignores the extension's own click: the
    // window comes forward, the pointer clicks once at the element and goes back, focus goes back.
    static class RealClick
    {
        public static object Click(Dictionary<string, object> req)
        {
            if (!req.ContainsKey("window")) throw new HelperError("INVALID_ARGUMENT", "input.click needs window, the Chrome window the tab is in");
            IntPtr browser = Target.Browser(req, true);
            int count = (int)Program.Long(req, "clickCount", 1);
            if (count < 1 || count > 2) throw new HelperError("INVALID_ARGUMENT", "clickCount is 1 or 2");
            bool restore = Program.Bool(req, "restoreFocus", true);
            if (!(req.ContainsKey("target") && req["target"] is Dictionary<string, object>))
                throw new HelperError("INVALID_ARGUMENT", "input.click needs target, the element's rect from page.rect");
            int[] point = null;
            var result = new Dictionary<string, object>();
            IntPtr previous = Native.GetForegroundWindow();
            bool wasMinimized = Native.IsIconic(browser);
            bool moved = false;
            try
            {
                moved = Focus.Forward(browser);
                result["broughtForward"] = moved;
                // Placed after the window is in front, since a minimized window moves when restored
                point = SavedLogin.PagePoint(req, "target", browser, false);
                // A window that just came forward or was restored is not ready for input at once: Chrome shows its
                // page area a moment later and only then paints it. Wait until Chrome is in front with its page at the
                // point on two checks in a row, then give it time to paint, before the mouse goes down.
                result["settledMs"] = Input.WaitReady(browser, point[0], point[1], moved || wasMinimized, 1500);
                int done = Input.ClickAt(browser, point[0], point[1], count);
                result["clicked"] = true;
                result["clicks"] = done;
                result["point"] = new[] { point[0], point[1] };
                result["at"] = result["point"];
                result["window"] = Windows.Describe(browser);
                return result;
            }
            finally
            {
                // restoredFocus is true when focus went back to the window that was in front
                if (restore) Focus.PutBack(browser, wasMinimized, previous, moved, result);
            }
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

        // True when the window at that point is the page area of that browser window
        public static bool PageAt(IntPtr browser, int x, int y)
        {
            var under = WindowFromPoint(new POINT { X = x, Y = y });
            // Chrome may answer for its page area with the browser window itself or with a child.
            // Its own popups, such as the address bar's list, are separate windows and fail this.
            return under == browser || (Windows.Root(under) == browser &&
                (Native.Class(under) == "Chrome_RenderWidgetHostHWND" || Native.Class(under) == "Intermediate D3D Window"));
        }

        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Native.RECT r);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);

        // Chrome hides its page window while the browser window is covered, and shows it again a
        // moment after it comes forward. Wait up to a second for it. Failing that, the page sits at
        // the bottom of the window's client area, viewport wide and high, which the extension knows.
        public static int[] PageArea(IntPtr browser, Dictionary<string, object> viewport, double dpr)
        {
            var until = Environment.TickCount + 1000;
            while (true)
            {
                var r = PageArea(browser);
                if (r != null) return r;
                if (Environment.TickCount >= until) break;
                Thread.Sleep(50);
            }
            if (viewport == null || !viewport.ContainsKey("width") || !viewport.ContainsKey("height")) return null;
            Native.RECT c; if (!GetClientRect(browser, out c)) return null;
            var o = new POINT { X = 0, Y = 0 }; ClientToScreen(browser, ref o);
            int w = (int)Math.Round(Convert.ToDouble(viewport["width"]) * dpr), hgt = (int)Math.Round(Convert.ToDouble(viewport["height"]) * dpr);
            int left = o.X + Math.Max(0, (c.Right - w) / 2), top = o.Y + c.Bottom - hgt;
            if (w <= 0 || hgt <= 0 || top < o.Y) return null;
            return new[] { left, top, w, hgt };
        }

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
        public static void ClickAt(IntPtr browser, int x, int y) { ClickAt(browser, x, y, 1); }


        // Returns how many clicks went out. Before each one the window in front, the pointer and
        // what is under it are checked again, and a second click that fails the check is not sent.
        // Waits up to limitMs for the browser window to be in front with its page area at (x, y), seen twice 50 ms
        // apart, then 200 ms more when the window has just come forward, so the page has painted and takes input.
        // Returns the milliseconds waited. ClickAt checks again and refuses if the window still is not ready.
        public static int WaitReady(IntPtr browser, int x, int y, bool justMoved, int limitMs)
        {
            var started = Environment.TickCount;
            int seen = 0;
            while (Environment.TickCount - started < limitMs)
            {
                if (Native.GetForegroundWindow() == browser && PageAt(browser, x, y)) { if (++seen >= 2) break; }
                else seen = 0;
                Thread.Sleep(50);
            }
            if (justMoved) Thread.Sleep(200);
            return Environment.TickCount - started;
        }

        public static int ClickAt(IntPtr browser, int x, int y, int count)
        {
            if (!PageAt(browser, x, y))
                throw new HelperError("NOT_INTERACTABLE", "Something other than the page covers the field at that point, so no click was sent")
                    .With("covering", Focus.Describe(Windows.Root(WindowFromPoint(new POINT { X = x, Y = y }))));
            if (Native.GetForegroundWindow() != browser)
                throw new HelperError("NO_FOCUS", "The Chrome window is not in front, so no click was sent");
            POINT was; GetCursorPos(out was);
            POINT at;
            if (!SetCursorPos(x, y) || !GetCursorPos(out at) || at.X != x || at.Y != y || Native.GetForegroundWindow() != browser || !PageAt(browser, x, y))
            {
                SetCursorPos(was.X, was.Y);
                throw new HelperError("NO_FOCUS", "The pointer or the front window changed before the click, so no click was sent");
            }
            // The pointer rests on the point a moment first, so the page sees it arrive (hover, pointer events)
            // before the button goes down, as with a person's click
            Thread.Sleep(60);
            if (!GetCursorPos(out at) || at.X != x || at.Y != y || Native.GetForegroundWindow() != browser || !PageAt(browser, x, y))
            {
                SetCursorPos(was.X, was.Y);
                throw new HelperError("NO_FOCUS", "The pointer or the front window changed before the click, so no click was sent");
            }
            int sent = 0;
            for (int i = 0; i < count; i++)
            {
                if (i > 0 && (!GetCursorPos(out at) || at.X != x || at.Y != y || Native.GetForegroundWindow() != browser || !PageAt(browser, x, y)))
                {
                    SetCursorPos(was.X, was.Y);
                    throw new HelperError("NO_FOCUS", "The front window or the pointer changed after the first click, so the second was not sent").With("clicksSent", sent);
                }
                mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
                mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
                sent++;
            }
            Thread.Sleep(30);
            SetCursorPos(was.X, was.Y);
            return sent;
        }
    }
}
