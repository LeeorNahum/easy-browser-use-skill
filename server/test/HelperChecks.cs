// Built with the helper's own sources by helper.test.mjs. Checks the helper's choices that need no
// desktop: which rows of Chrome's saved-login list count as a saved login for an account, with rows
// shaped as Chrome builds them, and which Windows sign-in prompts stop a desktop step. Prints each
// failure and exits 1 when any check fails.
using System;
using System.Collections.Generic;
using System.Linq;

namespace EasyBrowserUse.Helper
{
    static class HelperChecks
    {
        const string Dots = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";
        static int failed;

        static void Check(bool ok, string what)
        {
            if (ok) return;
            failed++;
            Console.WriteLine("FAIL " + what);
        }

        // A row as UI Automation shows it: the row and its content share one name, and the content
        // holds the row's lines of text
        static SavedLogin.Row Row(bool aboveSeparator, string name, params string[] texts)
        {
            var r = new SavedLogin.Row { Login = aboveSeparator, Name = name };
            r.Names.Add(name); r.Names.Add(name);
            foreach (var t in texts) r.Texts.Add(t);
            return r;
        }

        static SavedLogin.Row Saved(string user) { return Row(true, "Password for " + user, user, Dots); }
        static SavedLogin.Row Generate() { return Row(true, "Suggest strong password\u2026", "Suggest strong password\u2026"); }
        static SavedLogin.Row Manage() { return Row(false, "Manage passwords\u2026", "Manage passwords\u2026"); }

        // On a page whose host is login.example.com unless a check names another
        const string Host = "login.example.com";

        static void Expect(string what, List<SavedLogin.Row> rows, string account, int hits, params string[] offered)
        {
            ExpectOn(Host, what, rows, account, hits, offered);
        }

        static void ExpectOn(string host, string what, List<SavedLogin.Row> rows, string account, int hits, params string[] offered)
        {
            List<string> seen;
            var got = SavedLogin.Matching(rows, account, host, out seen);
            Check(got.Count == hits && seen.SequenceEqual(offered),
                what + ": '" + account + "' matched " + got.Count + " (expected " + hits + "), offered [" + string.Join(", ", seen) + "]");
        }

        static void SavedLogins()
        {
            // Chrome puts its offer to make up a new password above the separator, beside saved logins
            var both = new List<SavedLogin.Row> { Saved("ada@example.com"), Generate(), Manage() };
            Expect("a word of the generation row", both, "password", 0, "ada@example.com");
            Expect("another word of the generation row", both, "strong", 0, "ada@example.com");
            Expect("the generation row's whole label", both, "Suggest strong password\u2026", 0, "ada@example.com");
            Expect("a command below the separator", both, "Manage passwords\u2026", 0, "ada@example.com");
            Expect("the saved login, in another case", both, " ADA@example.com ", 1, "ada@example.com");
            Expect("part of a username", both, "ada", 0, "ada@example.com");

            // And sometimes as the only row above it
            var alone = new List<SavedLogin.Row> { Generate(), Manage() };
            Expect("the generation row alone", alone, "password", 0);
            Expect("the generation row alone, whole label", alone, "Suggest strong password\u2026", 0);

            // A row read by its name only, with the site after the username: a login saved for a parent
            // domain of the page's host
            var named = new List<SavedLogin.Row> { Row(true, "Password for ada@example.com, example.com"), Manage() };
            Expect("a username followed by its site", named, "ada@example.com", 1, "ada@example.com");
            Expect("the site alone", named, "example.com", 0, "ada@example.com");
            Expect("part of a named username", named, "ada", 0, "ada@example.com");
            ExpectOn("www.login.example.com", "a username followed by a site two levels up", named, "ada@example.com", 1, "ada@example.com");

            // A username that holds a comma, read by its name only, with and without a site after it
            var comma = new List<SavedLogin.Row> { Row(true, "Password for ada, jr"), Row(true, "Password for ada, jr, example.com"), Manage() };
            Expect("the start of a username with a comma", comma, "ada", 0, "ada, jr");
            Expect("a whole username with a comma", comma, "ada, jr", 2, "ada, jr");

            // A username whose own ending is shaped like a host. Chrome names a site only for another
            // host of the page's site, so an ending that is no parent domain of the page's host is part
            // of the username, and so is the page's own host.
            var hostLike = new List<SavedLogin.Row> { Row(true, "Password for case, other.org"), Manage() };
            Expect("the start of a username ending in an unrelated host", hostLike, "case", 0, "case, other.org");
            Expect("a whole username ending in an unrelated host", hostLike, "case, other.org", 1, "case, other.org");
            var ownHost = new List<SavedLogin.Row> { Row(true, "Password for case, login.example.com"), Manage() };
            Expect("the start of a username ending in the page's own host", ownHost, "case", 0, "case, login.example.com");
            var sibling = new List<SavedLogin.Row> { Row(true, "Password for case, accounts.example.com"), Manage() };
            Expect("the start of a username ending in a sibling host", sibling, "case", 0, "case, accounts.example.com");
            ExpectOn("", "the start of a username on a page with no host", named, "ada@example.com", 0, "ada@example.com, example.com");
            ExpectOn("myexample.com", "a site that only ends the host's name", named, "ada@example.com", 0, "ada@example.com, example.com");

            // In another language the dots still mark the row, and its own line gives the username
            var german = new List<SavedLogin.Row> { Row(true, "Passwort f\u00fcr ada@example.com", "ada@example.com", Dots), Row(true, "Starkes Passwort vorschlagen\u2026", "Starkes Passwort vorschlagen\u2026"), Manage() };
            Expect("a saved login in German", german, "ada@example.com", 1, "ada@example.com");
            Expect("a word of the German generation row", german, "Passwort", 0, "ada@example.com");

            // A plain entry the field remembers is no saved password, even when its text is the account
            var plain = new List<SavedLogin.Row> { Row(true, "ada@example.com", "ada@example.com"), Manage() };
            Expect("a remembered entry", plain, "ada@example.com", 0);

            // With no separator there are only commands
            var noSeparator = new List<SavedLogin.Row> { Row(false, "Password for ada@example.com", "ada@example.com", Dots) };
            Expect("a list with no separator", noSeparator, "ada@example.com", 0);
        }

        static Seen Prompt(long hwnd, long firstSeen, long ownedBy)
        {
            return new Seen { Hwnd = new IntPtr(hwnd), Kind = "credential", Title = "Windows Security", FirstSeen = firstSeen, Browser = new IntPtr(ownedBy) };
        }

        // since is when the request chose a saved login, or long.MaxValue for one that chose none
        static void SignInPrompts()
        {
            var raised = new HashSet<IntPtr>();
            // Another program's prompt, open before the request
            var other = Prompt(1, 1000, 0);
            Check(Program.ForChrome(new List<Seen> { other }, 2000, raised) == null, "another program's earlier prompt stops the step");
            // A prompt a Chrome window owns
            var owned = Prompt(2, 1000, 77);
            Check(Program.ForChrome(new List<Seen> { other, owned }, 2000, raised) == owned, "a prompt Chrome owns does not stop the step");
            // Another program's prompt that appears while a request runs that chose no saved login
            var unrelated = Prompt(5, 2500, 0);
            Check(Program.ForChrome(new List<Seen> { unrelated }, long.MaxValue, raised) == null && raised.Count == 0, "another program's prompt during a request that chose no saved login stops the step");
            // A prompt that appeared after a saved login was chosen, Chrome's check of the user
            var during = Prompt(3, 2500, 0);
            Check(Program.ForChrome(new List<Seen> { other, during }, 2000, raised) == during, "a prompt that appeared after a saved login was chosen does not stop the step");
            Check(Program.ForChrome(new List<Seen> { other, during }, long.MaxValue, raised) == during, "Chrome's check of the user no longer counts in a later request while it is open");
            // Once closed it is forgotten
            Check(Program.ForChrome(new List<Seen> { other }, 9000, raised) == null && raised.Count == 0, "a closed prompt is still remembered");
            // A prompt the helper found open when it started (first seen 0) is older than any request
            Check(Program.ForChrome(new List<Seen> { Prompt(4, 0, 0) }, 2000, raised) == null, "a prompt open before the helper started stops the step");
        }

        static int Main()
        {
            SavedLogins();
            SignInPrompts();
            Console.WriteLine(failed == 0 ? "ok" : failed + " failed");
            return failed == 0 ? 0 : 1;
        }
    }
}
