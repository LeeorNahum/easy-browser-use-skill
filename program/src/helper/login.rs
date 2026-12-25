//! Picks a saved login from Chrome's own suggestion list under a sign-in field, or says which ones it offers. The list is a
//! popup window Chrome owns, outside the page. Nothing is typed, and no password is read.
use super::{
    desktop::*,
    files::wait_gone,
    input::{Place, acts, find_browser, let_go, post_click, post_down, standing_in, user_in_chrome, user_ready},
    uia::{Element, Tree},
};
use crate::common::now_ms;
use serde_json::{Value, json};
use windows::Win32::UI::Accessibility::*;

const NOT_CHOSEN: &str = "No saved login was chosen.";
/// Chrome ignores a choice made in the first moments after its list opens, a guard against clicks meant for the page
const SETTLE_MS: i64 = 900;
/// A list already open is taken only when it opened this recently, which is the extension having just focused the field
const RECENT_MS: i64 = 5000;
/// Chrome can ask Windows to verify the user after a login is chosen. Its prompt is waited for this long before the choice is
/// reported as made.
const VERIFY_MS: i64 = 1500;

/// A row of Chrome's list. Chrome exposes a row and the content inside it as two list items, so the inner one is part of the
/// row: its name is another name for it.
#[derive(Clone, Default)]
struct Row {
    parts: Vec<Element>,
    names: Vec<String>,
    /// The lines of text the row shows
    texts: Vec<String>,
    /// Where the row sits, so two rows with one name stay two
    place: Option<(i32, i32)>,
    /// Above the list's first separator, where Chrome puts saved logins
    login: bool,
}

// Chrome builds a saved password's row from its username, a line of password dots, and the name "Password for <username>",
// followed by ", " and the host the password was saved for when that is another host of the page's site. Its other rows, such
// as the offer to suggest a strong password, have neither the dots nor that name. The dots mark the row in any language. The
// name is read only in English.
const PASSWORD_FOR: &str = "password for ";

fn is_dots(text: &str) -> bool {
    let text = text.trim();
    !text.is_empty() && text.chars().all(|c| c == '\u{2022}')
}
/// Whether site is a parent domain of host, such as example.com of login.example.com
fn parent_domain(site: &str, host: &str) -> bool {
    let labels = |s: &str| s.contains('.') && s.split('.').all(|l| !l.is_empty() && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
    labels(site) && host.to_lowercase().ends_with(&format!(".{}", site.to_lowercase()))
}
/// The username a saved password's row fills, as its own line shows it, or as its name gives it without the site, on a page
/// whose host is host. A username may itself end in ", " and something shaped like a host, so an ending is taken for the
/// site only when it is the page's host or a parent domain of it. None for any other row.
fn username(row: &Row, host: &str) -> Option<String> {
    if row.texts.iter().any(|t| is_dots(t)) {
        return row.texts.iter().find(|t| !is_dots(t)).map(|t| t.trim().to_string());
    }
    let name = row.names.iter().find(|n| n.is_char_boundary(PASSWORD_FOR.len().min(n.len())) && n.len() > PASSWORD_FOR.len() && n[..PASSWORD_FOR.len()].eq_ignore_ascii_case(PASSWORD_FOR))?;
    let rest = name[PASSWORD_FOR.len()..].trim();
    match rest.rsplit_once(", ") {
        _ if rest.is_empty() => None,
        Some((user, site)) if site.eq_ignore_ascii_case(host) || parent_domain(site, host) => Some(user.trim().to_string()),
        _ => Some(rest.to_string()),
    }
}
/// The usernames of every saved password the list offers. Only a saved password's row above the list's first separator is a
/// login. Chrome's commands, such as managing passwords, sit below it, or alone in a list with no separator at all, and
/// its offer to make up a new password is no saved password.
fn offered(rows: &[Row], host: &str) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for user in rows.iter().filter(|r| r.login).filter_map(|r| username(r, host)) {
        if !all.contains(&user) {
            all.push(user);
        }
    }
    all
}
/// The rows that fill this account: its whole username, never a part of it, without regard to case
fn matching<'a>(rows: &'a [Row], account: &str, host: &str) -> Vec<&'a Row> {
    let wanted = account.trim().to_lowercase();
    rows.iter().filter(|r| r.login && username(r, host).is_some_and(|u| u.to_lowercase() == wanted)).collect()
}

/// The rows of Chrome's list, in the order Chrome shows them, read from the list in its own popup window only
fn rows(popup: Win) -> Outcome<Vec<Row>> {
    fn visit(tree: &Tree, parent: &Element, owner: Option<usize>, rows: &mut Vec<Row>, separated: &mut bool, seen: &mut usize) {
        for e in tree.children(parent) {
            *seen += 1;
            if *seen > 200 {
                return;
            }
            let (kind, name) = (e.kind(), e.name());
            let mut row = owner;
            if kind == UIA_SeparatorControlTypeId && owner.is_none() {
                *separated = true;
                continue;
            }
            if kind == UIA_ListItemControlTypeId {
                if row.is_none() {
                    rows.push(Row { login: !*separated, place: e.place(), ..Row::default() });
                    row = Some(rows.len() - 1);
                }
                let mine = &mut rows[row.unwrap()];
                mine.parts.push(e.clone());
                if !name.is_empty() {
                    mine.names.push(name);
                }
            } else if kind == UIA_TextControlTypeId
                && !name.is_empty()
                && let Some(row) = row
            {
                rows[row].texts.push(name);
            }
            visit(tree, &e, row, rows, separated, seen);
        }
    }
    bounded("Reading Chrome's saved-login list", at_most(4000, NOT_CHOSEN)?, move || {
        if popup.is_browser() {
            return Ok(vec![]);
        }
        let tree = Tree::new()?;
        let root = tree.window(popup)?;
        let Some(list) = tree.all_of(&root, UIA_ListControlTypeId)?.into_iter().next() else { return Ok(vec![]) };
        let (mut rows, mut separated) = (Vec::new(), false);
        visit(&tree, &list, None, &mut rows, &mut separated, &mut 0);
        // Chrome lists the logins it offers first and its commands after a separator, so with no separator there is no login
        let mut once: Vec<Row> = Vec::new();
        for mut row in rows.into_iter().filter(|r| !r.names.is_empty()) {
            row.login &= separated;
            // The same row can show up twice in Chrome's tree, at one place
            match once.iter_mut().find(|r| r.place.is_some() && r.place == row.place) {
                Some(twin) => {
                    twin.names.append(&mut row.names);
                    twin.texts.append(&mut row.texts);
                    twin.parts.append(&mut row.parts);
                    twin.login &= row.login;
                }
                None => once.push(row),
            }
        }
        Ok(once)
    })
}

/// Chrome opens its list right under the field, or above it near the bottom of the screen, starting somewhere along the field,
/// not always at its left edge
fn at_field(popup: Win, field: &Place) -> bool {
    let [left, top, _, height] = popup.rect();
    let [field_left, field_top, field_right, field_bottom] = field.edges;
    let across = left >= field_left - 40 && left <= field_right;
    let below = top >= field_bottom - 12 && top <= field_bottom + 40;
    let above = top + height <= field_top + 12 && top + height >= field_top - 40;
    across && (below || above)
}

/// The list at the field, first seen no earlier than not_before, with its rows
fn find_list(browser: Win, wait: i64, not_before: i64, field: &Place) -> Outcome<Option<(Seen, Vec<Row>)>> {
    let end = now_ms() + wait.min(time_left());
    loop {
        for seen in snapshot().into_iter().filter(|s| s.kind == "bubble" && s.browser == browser && s.first_seen >= not_before && at_field(s.win, field)) {
            match rows(seen.win) {
                Ok(rows) if !rows.is_empty() => return Ok(Some((seen, rows))),
                Err(error) if error.code == "EXPIRED" => return Err(error),
                _ => {}
            }
        }
        if now_ms() >= end {
            return Ok(None);
        }
        pause(100);
    }
}

/// Works on a page drawn out of sight as on one the user sees: the press goes to the page's own window, and the row is
/// chosen through UI Automation, so neither the pointer nor the focus moves
pub fn pick(p: &Value) -> Outcome {
    let browser = find_browser(p, true)?.unwrap_or_default();
    let place = Place::of(&p["field"], browser, true)?;
    if !user_in_chrome(browser) {
        return pick_in(p, browser, &place, None);
    }
    // The page is asked before the user's window is without the front, since its answer can take seconds on a busy computer
    let seen = user_ready(browser, NOT_CHOSEN)?;
    let title = browser.text();
    confirm(place.css.0, place.css.1, NOT_CHOSEN).map_err(slow)?;
    standing_in(browser, seen, NOT_CHOSEN, || pick_in(p, browser, &place, Some(&title)))
}
/// A page that did not answer in time before a login was chosen
fn slow(error: Failure) -> Failure {
    if ["TIMEOUT", "EXPIRED"].contains(&error.code.as_str()) { fail("CHROME_SLOW", NOT_CHOSEN) } else { error }
}
/// agreed is the window's title as the page agreed, when it was asked before
fn pick_in(p: &Value, browser: Win, place: &Place, agreed: Option<&str>) -> Outcome {
    // Without an account the list is only read: a row picked unnamed could be Chrome's offer to make up a new password, which
    // would then be saved to the user's account
    let account = p["account"].as_str().map(str::trim).filter(|a| !a.is_empty());
    let host = p["host"].as_str().unwrap_or("");
    let mut out = json!({});
    let mut found = find_list(browser, 300, now_ms() - RECENT_MS, place)?;
    // The press puts the caret in the field, and usually opens the list. On a page only just drawn it may not open, or close again.
    // The down arrow then opens it.
    if found.is_none() {
        let pressed = now_ms();
        post_click(browser, place, agreed, NOT_CHOSEN).map_err(slow)?;
        found = find_list(browser, 900, pressed, place)?;
    }
    pause(200);
    for _ in 0..2 {
        if found.as_ref().is_none_or(|(list, _)| !list.win.visible()) {
            let asked = now_ms();
            post_down(browser, place, agreed, NOT_CHOSEN).map_err(slow)?;
            found = find_list(browser, 900, asked, place)?;
        }
    }
    let Some((popup, rows)) = found else {
        return Err(fail("NO_LOGIN_LIST", NOT_CHOSEN));
    };
    let offers = offered(&rows, host);
    let Some(account) = account else {
        out["accounts"] = json!(offers);
        return Ok(out);
    };
    let hits = matching(&rows, account, host);
    let row = match hits[..] {
        [one] => one.clone(),
        [] => return Err(fail("SAVED_LOGIN_NOT_FOUND", format!("Chrome's list has no saved login for '{account}'")).with("shown", offers)),
        _ => return Err(fail("SAVED_LOGIN_AMBIGUOUS", format!("More than one saved login matches '{account}'")).with("shown", offers)),
    };
    let picked = username(&row, host).unwrap_or_default();
    let age = now_ms() - popup.first_seen;
    if age < SETTLE_MS {
        pause((SETTLE_MS - age).min(at_most(SETTLE_MS, NOT_CHOSEN)?));
    }
    // The page confirms that the tab still shows in its window with the field at the point. Chrome closes the list when its tab is
    // hidden, so a list still open after that belongs to this field.
    match agreed {
        None => confirm(place.css.0, place.css.1, NOT_CHOSEN).map_err(slow)?,
        Some(_) => place.page_as_measured(browser, "before a login was chosen", NOT_CHOSEN)?,
    }
    if !popup.win.visible() || !at_field(popup.win, place) {
        return Err(fail("NO_LOGIN_LIST", format!("The list closed or moved again before a login was chosen. {NOT_CHOSEN}")));
    }
    // Chosen through UI Automation, which needs neither focus nor a key press
    before(NOT_CHOSEN)?;
    acts(NOT_CHOSEN)?;
    login_chosen();
    let limit = at_most(4000, NOT_CHOSEN)?;
    let due = now_ms() + limit;
    let chosen = bounded_act("Choosing in Chrome's saved-login list", limit, move || {
        for part in &row.parts {
            still_in_time(due, NOT_CHOSEN)?;
            if part.invoke()? {
                return Ok(true);
            }
        }
        Ok(false)
    });
    match chosen {
        Ok(true) => {}
        Err(error) if error.code == "EXPIRED" => return Err(slow(error)),
        Err(error) if error.code == "TIMEOUT" => return Err(error),
        _ => return Err(fail("INTERNAL", format!("Chrome's row for '{picked}' could not be chosen through UI Automation. {NOT_CHOSEN}"))),
    }
    if !wait_gone(popup.win, 1500.min(time_left())) && popup.win.visible() {
        return Err(fail("TIMEOUT", format!("Chrome was asked to choose '{picked}', but its list stayed open, so whether Chrome took the login is unknown.")).with("outcomeUnknown", true));
    }
    let_go();
    // When Chrome now asks Windows to verify the user, the login is not filled until the user answers, so that is reported instead
    // of a choice made
    let end = now_ms() + VERIFY_MS.min(time_left());
    loop {
        if let Some(prompt) = sign_in_prompt() {
            return Err(user_only(&prompt, format!("Chrome took the saved login '{picked}' from its list, and Windows now asks the user to confirm before Chrome fills it. The prompt was left in front.")).with("picked", picked));
        }
        if now_ms() >= end {
            break;
        }
        pause(150);
    }
    out["picked"] = json!(picked);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOTS: &str = "\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}";

    /// A row as UI Automation shows it: the row and its content share one name, and the content holds the row's lines of text
    fn row(login: bool, name: &str, texts: &[&str]) -> Row {
        Row { login, names: vec![name.into(), name.into()], texts: texts.iter().map(|t| t.to_string()).collect(), ..Row::default() }
    }
    fn saved(user: &str) -> Row {
        row(true, &format!("Password for {user}"), &[user, DOTS])
    }
    fn generate() -> Row {
        row(true, "Suggest strong password\u{2026}", &["Suggest strong password\u{2026}"])
    }
    fn manage() -> Row {
        row(false, "Manage passwords\u{2026}", &["Manage passwords\u{2026}"])
    }
    #[track_caller]
    fn expect(host: &str, rows: &[Row], account: &str, hits: usize, offers: &[&str]) {
        assert_eq!(matching(rows, account, host).len(), hits, "'{account}' on '{host}'");
        assert_eq!(offered(rows, host), offers, "offered on '{host}'");
    }

    #[test]
    fn a_saved_login_is_picked_only_from_a_saved_passwords_row_by_its_whole_username() {
        let host = "login.example.com";
        // Chrome puts its offer to make up a new password above the separator, beside saved logins
        let both = [saved("ada@example.com"), generate(), manage()];
        for account in ["password", "strong", "Suggest strong password\u{2026}", "Manage passwords\u{2026}", "ada"] {
            expect(host, &both, account, 0, &["ada@example.com"]);
        }
        expect(host, &both, " ADA@example.com ", 1, &["ada@example.com"]);
        expect(host, &[generate(), manage()], "password", 0, &[]);
        // In another language the dots still mark the row, and its own line gives the username
        let german = [row(true, "Passwort f\u{fc}r ada@example.com", &["ada@example.com", DOTS]), row(true, "Starkes Passwort vorschlagen\u{2026}", &["Starkes Passwort vorschlagen\u{2026}"]), manage()];
        expect(host, &german, "ada@example.com", 1, &["ada@example.com"]);
        expect(host, &german, "Passwort", 0, &["ada@example.com"]);
        // A plain entry the field remembers is no saved password, even when its text is the account
        expect(host, &[row(true, "ada@example.com", &["ada@example.com"]), manage()], "ada@example.com", 0, &[]);
        // With no separator there are only commands
        expect(host, &[row(false, "Password for ada@example.com", &["ada@example.com", DOTS])], "ada@example.com", 0, &[]);
    }

    #[test]
    fn a_site_after_the_username_is_read_only_when_it_is_the_page_s_own_or_a_parent_domain_of_it() {
        let host = "login.example.com";
        let named = [row(true, "Password for ada@example.com, example.com", &[]), manage()];
        expect(host, &named, "ada@example.com", 1, &["ada@example.com"]);
        expect(host, &named, "example.com", 0, &["ada@example.com"]);
        expect("www.login.example.com", &named, "ada@example.com", 1, &["ada@example.com"]);
        for host in ["", "myexample.com"] {
            expect(host, &named, "ada@example.com", 0, &["ada@example.com, example.com"]);
        }
        let comma = [row(true, "Password for ada, jr", &[]), row(true, "Password for ada, jr, example.com", &[]), manage()];
        expect(host, &comma, "ada", 0, &["ada, jr"]);
        expect(host, &comma, "ada, jr", 2, &["ada, jr"]);
        // The page's own host, a name or an address
        for own in [host, "127.0.0.1"] {
            expect(own, &[row(true, &format!("Password for ada@example.com, {own}"), &[]), manage()], "ada@example.com", 1, &["ada@example.com"]);
        }
        for ending in ["other.org", "accounts.example.com"] {
            let whole = format!("case, {ending}");
            let rows = [row(true, &format!("Password for {whole}"), &[]), manage()];
            expect(host, &rows, "case", 0, &[&whole]);
            expect(host, &rows, &whole, 1, &[&whole]);
        }
    }
}
