using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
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
        const int ReadMs = 4000;
        // Chrome can ask Windows to verify the user (Windows Hello) after a login is chosen. Its
        // prompt is waited for this long before the choice is reported as made.
        const int VerifyWaitMs = 1500;
        const string NotChosen = "No saved login was chosen.";

        // A row of Chrome's list. Chrome exposes a row and the content inside it as two list items,
        // so the inner one is part of the row: its name is another name for it.
        internal sealed class Row
        {
            public AutomationElement Element;
            public readonly List<AutomationElement> Parts = new List<AutomationElement>();
            public string Name = "";
            public readonly List<string> Names = new List<string>();
            public readonly List<string> Texts = new List<string>();  // the lines of text the row shows
            public string Place = "";  // where the row sits, so two rows with one name stay two
            public bool Login;         // above the list's first separator, where Chrome puts saved logins
        }

        // Chrome builds a saved password's row from its username, a line of password dots, and the
        // name "Password for <username>", followed by ", " and the host the password was saved for
        // when that is another host of the page's site. Its other rows, such as the offer to suggest
        // a strong password, have neither the dots nor that name. The dots mark the row in any
        // language. The name is read only in English.
        const char Dot = '\u2022';
        const string PasswordFor = "Password for ";
        // A username may itself end in ", " and something shaped like a host, so a name's ending is
        // taken for the site only when it is a parent domain of the page's host. Otherwise the whole
        // rest of the name is the username.
        static readonly Regex SiteAfter = new Regex(@", ([a-z0-9-]+(\.[a-z0-9-]+)+)$", RegexOptions.IgnoreCase);

        static bool IsDots(string s) { var t = s.Trim(); return t.Length > 0 && t.All(ch => ch == Dot); }

        // Whether site is a parent domain of host, such as example.com of login.example.com
        internal static bool ParentDomain(string site, string host)
        {
            return !string.IsNullOrEmpty(host) && host.Length > site.Length + 1 && host.EndsWith("." + site, StringComparison.OrdinalIgnoreCase);
        }

        // The username a saved password's row fills, as its own line shows it, or as its name gives it
        // without the site, on a page whose host is host. Null for any other row.
        internal static string Username(Row row, string host)
        {
            if (row.Texts.Any(IsDots)) return row.Texts.Where(t => !IsDots(t)).Select(t => t.Trim()).FirstOrDefault();
            foreach (var name in row.Names)
                if (name.StartsWith(PasswordFor, StringComparison.OrdinalIgnoreCase) && name.Trim().Length > PasswordFor.Length)
                {
                    var rest = name.Substring(PasswordFor.Length).Trim();
                    var site = SiteAfter.Match(rest);
                    return site.Success && ParentDomain(site.Groups[1].Value, host) ? rest.Substring(0, site.Index).Trim() : rest;
                }
            return null;
        }

        // The account is the row's whole username, never a part of it, without regard to case
        internal static bool Offers(Row row, string account, string host)
        {
            var user = Username(row, host);
            return user != null && string.Equals(user, account.Trim(), StringComparison.OrdinalIgnoreCase);
        }

        // The saved passwords' rows that fill this account, and the usernames of every saved password
        // the list offers. Only a saved password's row above the list's first separator is a login.
        // Chrome's commands, such as managing passwords, sit below it, or alone in a list with no
        // separator at all, and its offer to make up a new password is no saved password.
        internal static List<Row> Matching(List<Row> rows, string account, string host, out List<string> offered)
        {
            var logins = rows.Where(r => r.Login && Username(r, host) != null).ToList();
            offered = logins.Select(r => Username(r, host)).Distinct().ToList();
            return logins.Where(r => Offers(r, account, host)).ToList();
        }

        public static object Pick(Dictionary<string, object> req, Watcher watcher)
        {
            IntPtr browser = Target.Browser(req, true);
            // Always named: a row picked without an account could be Chrome's offer to make up a new
            // password, which would then be saved to the user's synced account
            string account = Program.Str(req, "account", null);
            if (string.IsNullOrWhiteSpace(account)) throw new HelperError("INVALID_ARGUMENT", "saved_login.pick needs the account to pick");
            // The host of the page whose field the list belongs to
            string host = Program.Str(req, "host", "");
            int openWait = (int)Program.Long(req, "openWaitMs", 2500);
            bool restore = Program.Bool(req, "restoreFocus", true);
            var result = new Dictionary<string, object>();
            result["window"] = Windows.Describe(browser);
            var lease = new FocusLease(browser);
            var started = Program.NowMs();
            if (!(req.ContainsKey("field") && req["field"] is Dictionary<string, object>))
                throw new HelperError("INVALID_ARGUMENT", "saved_login.pick needs field, the field's rect from page.rect");
            // A minimized window has no page on screen and no list open, so it is placed after it
            // comes forward. A list already open is only looked for here, never clicked, so a place
            // estimated while the page window is hidden is good enough to find it.
            PagePoint point = lease.WasMinimized ? null : PagePoint.Of(req, "field", browser, true, true);

            try
            {
                // A list already open is taken only when it opened in the last few seconds, which is
                // the extension having just focused the field. Otherwise the helper clicks the field
                // itself and takes only a list that opens after that click.
                var popup = point == null ? null : FindList(watcher, browser, 300, started - RecentMs, point);
                if (popup == null)
                {
                    bool moved = lease.Bring(NotChosen);
                    result["broughtForward"] = moved;
                    // A window that was minimized has moved, so place the field again, in the page as measured
                    point = PagePoint.Of(req, "field", browser, true, false);
                    Input.WaitReady(browser, point, moved || lease.WasMinimized, 1500, NotChosen);
                    var clickedAt = Program.NowMs();
                    Input.ClickAt(browser, point, 1, NotChosen);
                    result["clickedField"] = true;
                    popup = FindList(watcher, browser, openWait, clickedAt, point);
                    if (popup == null)
                    {
                        // Say where Chrome's lists were, if any, so a list in the wrong place shows up
                        var near = watcher.Snapshot().Where(x => x.Kind == "bubble" && x.Browser == browser).Select(x => (object)Native.Rect(x.Hwnd)).ToList();
                        throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome showed no saved-login list for the field. Chrome may have no saved login for this site, the field may not be a sign-in field, or another window took the front.")
                            .With("foreground", Focus.Describe(Native.GetForegroundWindow())).With("clickedAt", new[] { point.X, point.Y })
                            .With("field", new[] { point.Left, point.Top, point.Right - point.Left, point.Bottom - point.Top }).With("listsSeenAt", near.Count > 0 ? near : null);
                    }
                }
                result["listId"] = popup.Hwnd.ToInt64();

                var rows = Rows(popup.Hwnd);
                var names = rows.Select(r => r.Name).Distinct().ToList();
                result["shown"] = names;
                List<string> offered;
                var hits = Matching(rows, account, host, out offered);
                if (hits.Count == 0)
                    throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome's list has no saved login for '" + account + "'").With("shown", offered).With("rows", names);
                if (hits.Count > 1)
                    throw new HelperError("SAVED_LOGIN_AMBIGUOUS", "More than one saved login matches '" + account + "'").With("shown", offered).With("rows", names);
                var target = hits[0];
                result["picked"] = Username(target, host);
                result["row"] = target.Name;

                // Chrome ignores a choice made in the first moments after its list opens, a guard
                // against clicks meant for the page, so let the list settle first
                var age = Program.NowMs() - popup.FirstSeen;
                if (age < SettleMs) Thread.Sleep((int)Math.Min(SettleMs - age, Due.Ms(SettleMs, NotChosen)));

                // The page confirms that the tab still shows in its window with the field at the point.
                // Chrome closes the list when its tab is hidden, so a list still open after that
                // belongs to this field.
                Program.Confirm(point.CssX, point.CssY, NotChosen);
                if (!Native.IsWindowVisible(popup.Hwnd) || !AtField(popup.Hwnd, point))
                    throw new HelperError("SAVED_LOGIN_NOT_FOUND", "Chrome closed or moved its list before a login was chosen. " + NotChosen);

                // Chosen through UI Automation, which needs neither focus nor a key press
                Due.ChoseLoginAt = Program.NowMs();
                string how = TryInvoke(target);
                if (how == null)
                    throw new HelperError("INTERNAL", "Chrome's row for '" + result["picked"] + "' could not be chosen through UI Automation. " + NotChosen);
                if (!FileDialogs.WaitGone(popup.Hwnd, Math.Min(1500, Due.Left)))
                    throw new HelperError("TIMEOUT", "Chrome was asked to choose '" + result["picked"] + "', but its list stayed open, so whether Chrome took the login is unknown.").With("outcomeUnknown", true);
                result["method"] = how;
                Verified(result);
                return result;
            }
            finally
            {
                if (restore) lease.Release(result);
            }
        }

        // Chrome took the login. When it now asks Windows to verify the user, the login is not filled
        // until the user answers, so that is reported instead of a choice made.
        static void Verified(Dictionary<string, object> result)
        {
            var until = Environment.TickCount + Math.Min(VerifyWaitMs, Due.Left);
            while (true)
            {
                var prompt = Program.OpenUserOnlyPrompt();
                if (prompt != null)
                    throw Program.UserOnly(prompt, "Chrome took the saved login '" + result["picked"] + "' from its list, and Windows now asks the user to confirm before Chrome fills it. The prompt was left in front.")
                        .With("picked", result["picked"]);
                if (Environment.TickCount >= until) return;
                Thread.Sleep(150);
            }
        }

        // Chrome's list is a popup owned by the browser window that holds a List with rows, first
        // seen no earlier than notBefore
        static Seen FindList(Watcher watcher, IntPtr browser, int waitMs, long notBefore, PagePoint field)
        {
            var until = Environment.TickCount + Math.Min(waitMs, Due.Left);
            while (true)
            {
                foreach (var s in watcher.Snapshot().Where(x => x.Kind == "bubble" && x.Browser == browser && x.FirstSeen >= notBefore && AtField(x.Hwnd, field)))
                {
                    try { if (Rows(s.Hwnd).Count > 0) return s; } catch (HelperError e) { if (e.Code == "EXPIRED") throw; }
                }
                if (Environment.TickCount >= until) return null;
                Thread.Sleep(100);
            }
        }

        // Chrome opens its list right under the field, or above it near the bottom of the screen,
        // starting somewhere along the field, not always at its left edge
        static bool AtField(IntPtr popup, PagePoint field)
        {
            var r = Native.Rect(popup);
            bool across = r[0] >= field.Left - 40 && r[0] <= field.Right;
            bool below = r[1] >= field.Bottom - 12 && r[1] <= field.Bottom + 40;
            bool above = r[1] + r[3] <= field.Top + 12 && r[1] + r[3] >= field.Top - 40;
            return across && (below || above);
        }

        // The rows of Chrome's list, in the order Chrome shows them, with the lines of text each shows,
        // read from the list in its own popup window only. Chrome lists the logins it offers first, and
        // its commands after a separator, so a row can be a login only when a separator follows it.
        // With no separator there is no login.
        static List<Row> Rows(IntPtr popup)
        {
            return Bounded.Run("Reading Chrome's saved-login list", Due.Ms(ReadMs, NotChosen), () =>
            {
                var rows = new List<Row>();
                if (Windows.IsBrowser(popup)) return rows;
                var root = AutomationElement.FromHandle(popup);
                var box = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.List));
                if (box == null) return rows;
                var walker = TreeWalker.ControlViewWalker;
                int seen = 0;
                bool separated = false;
                Action<AutomationElement, Row> visit = null;
                visit = (parent, owner) =>
                {
                    for (var e = walker.GetFirstChild(parent); e != null && seen < 200; e = walker.GetNextSibling(e))
                    {
                        seen++;
                        var c = e.Current;
                        var row = owner;
                        if (c.ControlType == ControlType.Separator && owner == null) { separated = true; continue; }
                        if (c.ControlType == ControlType.ListItem)
                        {
                            if (row == null)
                            {
                                var b = c.BoundingRectangle;
                                row = new Row { Element = e, Login = !separated, Place = b.IsEmpty ? "" : ((int)b.X) + "," + ((int)b.Y) };
                                rows.Add(row);
                            }
                            else row.Parts.Add(e);
                            if (!string.IsNullOrEmpty(c.Name)) { row.Names.Add(c.Name); if (row.Name.Length == 0) row.Name = c.Name; }
                        }
                        else if (c.ControlType == ControlType.Text && row != null && !string.IsNullOrEmpty(c.Name)) row.Texts.Add(c.Name);
                        visit(e, row);
                    }
                };
                visit(box, null);
                if (!separated) foreach (var r in rows) r.Login = false;
                // The same row can show up twice in Chrome's tree, at one place
                var list = new List<Row>();
                foreach (var r in rows.Where(r => r.Name.Length > 0))
                {
                    var twin = list.FirstOrDefault(x => x.Place.Length > 0 && x.Place == r.Place);
                    if (twin == null) { list.Add(r); continue; }
                    twin.Names.AddRange(r.Names); twin.Texts.AddRange(r.Texts); twin.Parts.Add(r.Element); twin.Parts.AddRange(r.Parts);
                    twin.Login = twin.Login && r.Login;
                }
                return list;
            });
        }

        // Chooses the row itself, or the content inside it, through UI Automation
        static string TryInvoke(Row row)
        {
            Due.Before(NotChosen);
            try
            {
                return Bounded.Act("Choosing in Chrome's saved-login list", Due.Ms(ReadMs, NotChosen), () =>
                {
                    foreach (var e in new[] { row.Element }.Concat(row.Parts))
                    {
                        object p;
                        if (e.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { ((InvokePattern)p).Invoke(); return "invoke"; }
                    }
                    return (string)null;
                });
            }
            catch (HelperError e) { if (e.Code == "TIMEOUT" || e.Code == "EXPIRED") throw; return null; }
            catch (ElementNotAvailableException) { return null; }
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
                    var parent = TreeWalker.ControlViewWalker.GetParent(e);
                    if (parent != null) d["parent"] = parent.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
                    list.Add(d);
                }
                var o = new Dictionary<string, object>(); o["elements"] = list;
                return (object)o;
            });
        }
    }

    // A point inside an element on the page, on screen and in CSS pixels of the viewport, placed
    // from the rect the extension gave: { x, y, width, height, devicePixelRatio, viewport }
    sealed class PagePoint
    {
        public int X, Y;                       // the point on screen
        public double CssX, CssY;              // the same point in CSS pixels of the viewport
        public int Left, Top, Right, Bottom;   // the element's edges on screen
        public int[] Area;                     // the page area on screen the point was placed in
        public bool Measured;                  // placed in Chrome's own page window, not estimated
        public IntPtr Page;                    // that page window. Each tab's page has its own.

        // The element's centre, or near its left edge for a text field, where a field's own buttons
        // never sit. A point to click needs a measured page area. allowEstimate is for finding
        // something near the element only.
        public static PagePoint Of(Dictionary<string, object> req, string key, IntPtr browser, bool nearLeft, bool allowEstimate)
        {
            object f;
            if (!req.TryGetValue(key, out f) || !(f is Dictionary<string, object>))
                throw new HelperError("INVALID_ARGUMENT", key + " is the element's rect from page.rect");
            var field = (Dictionary<string, object>)f;
            if (!field.ContainsKey("x") || !field.ContainsKey("y") || !(field.ContainsKey("viewport") && field["viewport"] is Dictionary<string, object>))
                throw new HelperError("INVALID_ARGUMENT", key + " needs x, y and viewport, from page.rect");
            double x = Convert.ToDouble(field["x"]), y = Convert.ToDouble(field["y"]);
            double w = field.ContainsKey("width") ? Convert.ToDouble(field["width"]) : 0;
            double h = field.ContainsKey("height") ? Convert.ToDouble(field["height"]) : 0;
            double dpr = field.ContainsKey("devicePixelRatio") ? Convert.ToDouble(field["devicePixelRatio"]) : 1;
            bool measured; IntPtr pageWindow;
            var page = Input.PageArea(browser, (Dictionary<string, object>)field["viewport"], dpr, allowEstimate, out measured, out pageWindow);
            var p = new PagePoint { Area = page, Measured = measured, Page = pageWindow };
            p.CssX = x + (nearLeft ? Math.Min(w / 2, 24) : w / 2);
            p.CssY = y + h / 2;
            p.X = page[0] + (int)Math.Round(p.CssX * dpr);
            p.Y = page[1] + (int)Math.Round(p.CssY * dpr);
            p.Left = page[0] + (int)Math.Round(x * dpr); p.Right = page[0] + (int)Math.Round((x + w) * dpr);
            p.Top = page[1] + (int)Math.Round(y * dpr); p.Bottom = page[1] + (int)Math.Round((y + h) * dpr);
            if (!p.Inside(page))
                throw new HelperError("NOT_INTERACTABLE", "The element is outside the visible page. Scroll it into view first.");
            return p;
        }

        public bool Inside(int[] area) { return X >= area[0] && Y >= area[1] && X < area[0] + area[2] && Y < area[1] + area[3]; }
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
            const string notDone = "No click was sent.";
            var result = new Dictionary<string, object>();
            var lease = new FocusLease(browser);
            try
            {
                bool moved = lease.Bring(notDone);
                result["broughtForward"] = moved;
                // Placed after the window is in front, since a minimized window moves when restored
                var point = PagePoint.Of(req, "target", browser, false, false);
                result["settledMs"] = Input.WaitReady(browser, point, moved || lease.WasMinimized, 1500, notDone);
                int done = Input.ClickAt(browser, point, count, notDone);
                result["clicked"] = true;
                result["clicks"] = done;
                result["point"] = new[] { point.X, point.Y };
                result["at"] = result["point"];
                result["window"] = Windows.Describe(browser);
                return result;
            }
            finally
            {
                if (restore) lease.Release(result);
            }
        }
    }

    static class Input
    {
        const string PageClass = "Chrome_RenderWidgetHostHWND";

        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern void mouse_event(uint flags, int dx, int dy, uint data, IntPtr extra);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Native.RECT r);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
        public struct POINT { public int X, Y; }

        // True when the window at the point is Chrome's page in that browser window, inside the page
        // area the point was placed in. Chrome may answer for its page with the browser window itself
        // or with a child of it. Its toolbars lie outside the page area, and its own popups, such as
        // the address bar's list, are separate windows, so both fail this.
        public static bool PageAt(IntPtr browser, PagePoint p)
        {
            if (!p.Inside(p.Area)) return false;
            var under = WindowFromPoint(new POINT { X = p.X, Y = p.Y });
            if (under == IntPtr.Zero || Native.GetAncestor(under, Native.GA_ROOT) != browser) return false;
            var cls = Native.Class(under);
            return under == browser || cls == PageClass || cls == "Intermediate D3D Window";
        }

        // Chrome's page window for this tab: the visible page window whose size is the viewport's.
        // Chrome hides it while the browser window is covered and shows it again a moment after the
        // window comes forward, so it is waited for. With allowEstimate, a page window that stays
        // hidden is estimated at the bottom of the client area instead, viewport wide and high.
        // Without, a page area that cannot be measured stops the step.
        public static int[] PageArea(IntPtr browser, Dictionary<string, object> viewport, double dpr, bool allowEstimate, out bool measured, out IntPtr pageWindow)
        {
            if (!viewport.ContainsKey("width") || !viewport.ContainsKey("height"))
                throw new HelperError("INVALID_ARGUMENT", "viewport needs width and height, from page.rect");
            int w = (int)Math.Round(Convert.ToDouble(viewport["width"]) * dpr), hgt = (int)Math.Round(Convert.ToDouble(viewport["height"]) * dpr);
            var until = Environment.TickCount + Math.Min(1000, Due.Left);
            while (true)
            {
                var r = MeasuredArea(browser, w, hgt, dpr, out pageWindow);
                if (r != null) { measured = true; return r; }
                if (Environment.TickCount >= until) break;
                Thread.Sleep(50);
            }
            measured = false;
            if (!allowEstimate)
                throw new HelperError("NOT_VISIBLE", "Chrome's page window for this tab was not found on screen at the tab's size, so where the element is on screen is uncertain.");
            Native.RECT c; if (!GetClientRect(browser, out c)) throw new HelperError("NO_WINDOW", "Chrome's page area was not found in its window");
            var o = new POINT { X = 0, Y = 0 }; ClientToScreen(browser, ref o);
            int left = o.X + Math.Max(0, (c.Right - w) / 2), top = o.Y + c.Bottom - hgt;
            if (w <= 0 || hgt <= 0 || top < o.Y) throw new HelperError("NO_WINDOW", "Chrome's page area was not found in its window");
            return new[] { left, top, w, hgt };
        }

        // The one visible page window of this size, and its place. Null when there is none. Two of that
        // size, as in a split view, leave which one shows the tab uncertain, which stops the step.
        static int[] MeasuredArea(IntPtr browser, int w, int h, double dpr, out IntPtr pageWindow)
        {
            int slack = (int)Math.Max(3, Math.Ceiling(2 * dpr));
            var hits = new List<IntPtr>();
            foreach (var c in Native.Children(browser))
            {
                if (Native.Class(c) != PageClass || !Native.IsWindowVisible(c)) continue;
                var r = Native.Rect(c);
                if (Math.Abs(r[2] - w) <= slack && Math.Abs(r[3] - h) <= slack) hits.Add(c);
            }
            if (hits.Count > 1)
                throw new HelperError("NOT_VISIBLE", "Chrome shows " + hits.Count + " pages of this tab's size in the window, so which one is the tab is uncertain.");
            pageWindow = hits.Count == 1 ? hits[0] : IntPtr.Zero;
            return hits.Count == 1 ? Native.Rect(hits[0]) : null;
        }

        // Waits up to limitMs for the browser window to be in front with its page at the point, seen
        // twice 50 ms apart, then 200 ms more when the window has just come forward, so the page has
        // painted and takes input. Returns the milliseconds waited. A window never seen ready stops
        // the step.
        public static int WaitReady(IntPtr browser, PagePoint p, bool justMoved, int limitMs, string notDone)
        {
            var started = Environment.TickCount;
            var limit = Due.Ms(limitMs, notDone);
            int seen = 0;
            while (seen < 2 && Environment.TickCount - started < limit)
            {
                if (Native.GetForegroundWindow() == browser && PageAt(browser, p)) seen++;
                else seen = 0;
                if (seen < 2) Thread.Sleep(50);
            }
            if (seen < 2)
                throw new HelperError("NO_FOCUS", "Chrome did not show its page in front at the element within " + limit + " ms. " + notDone)
                    .With("foreground", Focus.Describe(Native.GetForegroundWindow()));
            if (justMoved) Thread.Sleep(Math.Min(200, Due.Left));
            return Environment.TickCount - started;
        }

        // Chrome in front, showing the same page window where it was measured, with that page at the
        // point. Another tab, even one with the same title, shows in a page window of its own.
        static void CheckNative(IntPtr browser, PagePoint p, string what, string notDone)
        {
            if (Native.GetForegroundWindow() != browser)
                throw new HelperError("NO_FOCUS", "The Chrome window was no longer in front " + what + ". " + notDone).With("foreground", Focus.Describe(Native.GetForegroundWindow()));
            IntPtr page;
            var now = MeasuredArea(browser, p.Area[2], p.Area[3], 1, out page);
            if (now == null || now[0] != p.Area[0] || now[1] != p.Area[1])
                throw new HelperError("NOT_VISIBLE", "Chrome's page moved or was hidden " + what + ". " + notDone);
            if (page != p.Page)
                throw new HelperError("NOT_VISIBLE", "Chrome showed another tab or a new page " + what + ". " + notDone);
            if (!PageAt(browser, p))
            {
                var over = Windows.Root(WindowFromPoint(new POINT { X = p.X, Y = p.Y }));
                throw new HelperError("COVERED", "'" + Native.Text(over) + "' was over the page " + what + ". " + notDone).With("covering", Focus.Describe(over));
            }
        }

        static bool PointerAt(PagePoint p) { POINT at; return GetCursorPos(out at) && at.X == p.X && at.Y == p.Y; }

        // Every real mouse click goes through here. The pointer rests on the point first, so the page
        // sees it arrive as with a person's hand. Then the page itself confirms that the tab still
        // shows in front and that the element is what is under the point, after any hover change.
        // Just before each button press the window in front, the pointer, the page window measured for
        // the tab and the window title are checked again. The pointer always goes back where it was.
        // Returns how many clicks went out.
        public static int ClickAt(IntPtr browser, PagePoint p, int count, string notDone)
        {
            if (!p.Measured) throw new HelperError("NOT_VISIBLE", "The element's place on screen was estimated, not measured. " + notDone);
            Due.Before(notDone);
            CheckNative(browser, p, "before the pointer moved", notDone);
            POINT was; GetCursorPos(out was);
            int sent = 0;
            try
            {
                if (!SetCursorPos(p.X, p.Y) || !PointerAt(p))
                    throw new HelperError("NO_FOCUS", "The pointer could not be placed on the element. " + notDone);
                Thread.Sleep(60);
                var title = Native.Text(browser);
                // Checked right before and right after the page's own check, so the page that agreed is
                // the page window that gets the press
                CheckNative(browser, p, "before the page was checked", notDone);
                Program.Confirm(p.CssX, p.CssY, notDone);
                for (int i = 0; i < count; i++)
                {
                    var stage = i == 0 ? "while the page was checked" : "after the first click";
                    var undone = i == 0 ? notDone : "The second click was not sent.";
                    Due.Before(undone);
                    if (!PointerAt(p)) throw new HelperError("NO_FOCUS", "The pointer moved " + stage + ". " + undone).With("clicksSent", sent);
                    if (Native.Text(browser) != title) throw new HelperError("NOT_VISIBLE", "Another tab came to the front " + stage + ". " + undone).With("clicksSent", sent);
                    CheckNative(browser, p, stage, undone);
                    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
                    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
                    sent++;
                }
                Thread.Sleep(30);
                return sent;
            }
            catch (HelperError e)
            {
                if (sent > 0 && !e.Extra.ContainsKey("clicksSent")) e.With("clicksSent", sent);
                throw;
            }
            finally { SetCursorPos(was.X, was.Y); }
        }
    }
}
