//! Which Chrome profile a call works in. Agents work in the one chosen on this computer unless a call names another, and a call
//! on a tab goes to the profile the tab is in. Every profile that has the extension connects by itself. None ever stands in
//! for another: a closed one is started, and when that fails the call says so.
//!
//! All profiles of a running Chrome share its counting of tabs and windows, so an id belongs to one profile at a time.
use super::{ext::Ext, tools::merge, *};
use crate::{chrome, sys};

/// A Chrome profile. The id is one its extension made and keeps there, empty until that is known.
#[derive(Clone, Default, PartialEq, Debug)]
pub struct Profile {
    pub id: String,
    pub folder: Option<String>,
    pub name: String,
    pub account: Option<String>,
}

tokio::task_local! {
    /// The profile the running call works in
    static HERE: Profile;
}

impl Profile {
    pub fn read(from: &Value) -> Option<Profile> {
        let text = |key: &str| from[key].as_str().map(String::from);
        Some(Profile { id: text("id")?, folder: text("folder"), name: text("name").unwrap_or_default(), account: text("account") })
    }
    pub fn write(&self) -> Value {
        json!({ "id": self.id, "folder": self.folder, "name": self.name, "account": self.account })
    }
    /// A profile whose extension was removed and loaded again has a new id in the same folder. One nothing is known of is only like
    /// itself.
    pub fn is(&self, other: &Profile) -> bool {
        self == other || (!self.id.is_empty() && self.id == other.id) || (self.folder.is_some() && self.folder == other.folder)
    }
    /// How agents and people see it
    pub fn label(&self) -> String {
        match &self.account {
            Some(account) => format!("\"{}\" ({account})", self.name),
            None => format!("\"{}\"", self.name),
        }
    }
    pub fn told(&self) -> Value {
        json!({ "name": self.name, "account": self.account })
    }
    fn of(found: chrome::Found, id: &str) -> Profile {
        Profile { id: id.into(), folder: Some(found.folder), name: found.name, account: found.account }
    }
}
fn labels(all: impl IntoIterator<Item = Profile>) -> String {
    all.into_iter().map(|p| p.label()).collect::<Vec<_>>().join(", ")
}

impl Server {
    // ---------- where a call works ----------

    /// The profile this call works in: the one it names or its tab is in, or else the chosen one
    pub fn here(&self) -> Option<Profile> {
        HERE.try_with(Profile::clone).ok().or_else(|| self.profile.borrow().clone())
    }
    /// That profile's extension, when it is connected
    pub fn ext(&self) -> Option<Rc<Ext>> {
        match self.here() {
            Some(here) => self.exts.borrow().iter().find(|e| e.profile.borrow().is(&here)).cloned(),
            // An extension from before profiles were told apart
            None => self.exts.borrow().iter().find(|e| e.profile.borrow().id.is_empty()).cloned(),
        }
    }
    /// The id tabs and watches of this call are kept under
    pub fn profile_id(&self) -> String {
        self.ext().map(|e| e.profile.borrow().id.clone()).or_else(|| self.here().map(|p| p.id)).unwrap_or_default()
    }
    /// Runs something in a profile. With an extension from before profiles were told apart there is none to name.
    pub async fn within<T>(&self, profile: Profile, run: impl Future<Output = T>) -> T {
        if profile == Profile::default() { run.await } else { HERE.scope(profile, run).await }
    }
    pub fn within_now<T>(&self, profile: Profile, run: impl FnOnce() -> T) -> T {
        HERE.sync_scope(profile, run)
    }
    /// Runs on by itself, in the profile of the call that starts it
    pub fn spawn_here(&self, run: impl Future<Output = ()> + 'static) {
        match self.here() {
            Some(here) => drop(spawn_local(HERE.scope(here, run))),
            None => drop(spawn_local(run)),
        }
    }
    pub fn ext_of(&self, id: &str) -> Option<Rc<Ext>> {
        self.exts.borrow().iter().find(|e| e.profile.borrow().id == id).cloned()
    }
    fn profile_of_id(&self, id: &str) -> Option<Profile> {
        self.ext_of(id).map(|e| e.profile.borrow().clone()).or_else(|| self.known.borrow().get(id).cloned())
    }

    /// Where a call works, from what it names
    pub async fn place_of(&self, tool: &str, args: &Value) -> Result<Option<Profile>, ToolError> {
        if let Some(name) = args["profile"].as_str().filter(|n| !n.trim().is_empty()) {
            return self.find_profile(name).map(Some);
        }
        if let Some(watch) = args["watch"].as_str().filter(|_| tool == "wait_for") {
            let id = self.book.borrow().watches.get(watch).map(|w| w.profile.clone());
            return Ok(id.and_then(|id| self.profile_of_id(&id)));
        }
        Ok(match tools::tab_id(&args["tab"]) {
            Ok(tab) => self.profile_of_tab(tab).await,
            Err(_) => None,
        })
    }

    /// The profile a tab is in, when anything knows it
    async fn profile_of_tab(&self, tab: i64) -> Option<Profile> {
        let owner = self.book.borrow().owners.get(&tab).map(|o| o.profile.clone());
        if let Some(profile) = owner.and_then(|id| self.profile_of_id(&id)) {
            return Some(profile);
        }
        let known = || self.exts.borrow().iter().find(|e| e.tabs.borrow().contains(&tab)).map(|e| e.profile.borrow().clone());
        if known().is_none() && self.exts.borrow().len() > 1 {
            let all: Vec<Profile> = self.exts.borrow().iter().map(|e| e.profile.borrow().clone()).collect();
            for profile in all {
                let _ = self.within(profile, self.send("tabs.list", json!({}), 5000)).await;
            }
        }
        known()
    }

    /// The profile of this name, account or folder, or the only one with that in its name
    pub fn find_profile(&self, name: &str) -> Result<Profile, ToolError> {
        self.name_profiles();
        let wanted = name.trim().to_lowercase();
        // Each with whether it has the extension
        let mut all: Vec<(Profile, bool)> = self.exts.borrow().iter().map(|e| (e.profile.borrow().clone(), true)).collect();
        for found in chrome::profiles() {
            let set_up = found.set_up;
            let profile = Profile::of(found, "");
            if !all.iter().any(|(p, _)| p.is(&profile)) {
                let known = self.known.borrow().values().find(|p| p.is(&profile)).map(|p| p.id.clone());
                all.push((Profile { id: known.unwrap_or_default(), ..profile }, set_up));
            }
        }
        let wanted = wanted.replace('"', "");
        let has = |p: &Profile, test: &dyn Fn(&str) -> bool| [Some(p.name.clone()), Some(p.label().replace('"', "")), p.account.clone(), p.folder.clone()].into_iter().flatten().any(|n| test(&n.to_lowercase()));
        let mut hits: Vec<&(Profile, bool)> = all.iter().filter(|(p, _)| has(p, &|n| n == wanted)).collect();
        if hits.is_empty() {
            hits = all.iter().filter(|(p, _)| has(p, &|n| n.contains(&wanted))).collect();
        }
        match hits[..] {
            [(profile, true)] => Ok(profile.clone()),
            [(profile, false)] => Err(ToolError::new("PROFILE_NO_EXTENSION", format!("{} has none.", profile.label()))),
            [] => Err(ToolError::new("PROFILE_UNKNOWN", format!("Nothing is named {name}. There are: {}.", labels(all.iter().map(|(p, _)| p.clone()))))),
            _ => Err(ToolError::new("PROFILE_AMBIGUOUS", format!("{name} fits {}.", labels(hits.iter().map(|(p, _)| p.clone()))))),
        }
    }

    /// Makes a profile the one agents work in by default
    pub fn choose_named(&self, name: &str) -> Result<String, String> {
        let profile = self.find_profile(name).map_err(|error| format!("{} {}", crate::text::error(&error.code).0, error.detail))?;
        let label = profile.label();
        log!("agents work in the Chrome profile {}", profile.name);
        *self.profile.borrow_mut() = Some(profile);
        self.save();
        Ok(label)
    }

    /// The profile this call works in, as far as it is known now
    pub fn in_use(&self) -> Option<Profile> {
        self.name_profiles();
        let here = self.ext().map(|e| e.profile.borrow().clone()).or_else(|| self.here())?;
        Some(self.known.borrow().get(&here.id).cloned().unwrap_or(here))
    }
    /// The same for a result. An extension from before an update has none to name.
    pub fn told(&self) -> Option<Value> {
        self.in_use().filter(|p| !p.id.is_empty() || p.folder.is_some()).map(|p| p.told())
    }
    /// Every profile of this Chrome, with whether it is connected, has the extension, and is the default
    pub fn all_profiles(&self) -> Vec<Value> {
        let default = self.profile.borrow().clone();
        let is_default = |p: &Profile| default.as_ref().is_some_and(|d| d.is(p));
        let mut all: Vec<Profile> = Vec::new();
        let mut told = Vec::new();
        for ext in self.exts.borrow().iter() {
            let profile = ext.profile.borrow().clone();
            told.push(merge(profile.told(), json!({ "open": true, "extension": true, "default": is_default(&profile) })));
            all.push(profile);
        }
        for found in chrome::profiles() {
            let extension = found.set_up;
            let profile = Profile::of(found, "");
            if !all.iter().any(|p| p.is(&profile)) {
                told.push(merge(profile.told(), json!({ "open": false, "extension": extension, "default": is_default(&profile) })));
            }
        }
        told
    }
    /// The other profiles that have the extension
    pub fn other_profiles(&self) -> Vec<String> {
        let default = self.in_use().map(|p| p.told());
        let named = |v: &Value| Profile { name: v["name"].as_str().unwrap_or("").into(), account: v["account"].as_str().map(String::from), ..Profile::default() };
        self.all_profiles().iter().filter(|v| v["extension"] == true).map(named).filter(|p| Some(p.told()) != default).map(|p| p.label()).collect()
    }

    /// Chrome writes a new profile's folder and name down a while after it starts, so those not known yet are looked up again
    fn name_profiles(&self) {
        let unnamed: Vec<String> = self.known.borrow().values().filter(|p| p.folder.is_none()).map(|p| p.id.clone()).collect();
        let mut news = false;
        for id in unnamed {
            let Some(found) = chrome::profile_of(&id) else { continue };
            let profile = Profile::of(found, &id);
            if let Some(chosen) = self.profile.borrow_mut().as_mut().filter(|c| c.id == id) {
                *chosen = profile.clone();
            }
            if let Some(ext) = self.ext_of(&id) {
                *ext.profile.borrow_mut() = profile.clone();
            }
            self.known.borrow_mut().insert(id, profile);
            news = true;
        }
        if news {
            self.save();
        }
    }

    // ---------- connections ----------

    pub fn extension_hello(&self, conn: &Rc<Conn>, hello: Value) {
        if let Some(ext) = self.exts.borrow().iter().find(|e| e.conn.id == conn.id) {
            *ext.hello.borrow_mut() = hello;
            return;
        }
        let run = hello["browserSession"].as_str().map(String::from);
        let id = hello["profile"].as_str().unwrap_or("").to_string();
        let mut profile = if id.is_empty() {
            Profile { name: "Chrome".into(), ..Profile::default() }
        } else {
            let unnamed = || Profile { name: format!("unnamed profile {}", &id[..id.len().min(5)]), id: id.clone(), ..Profile::default() };
            chrome::profile_of(&id).map_or_else(unnamed, |found| Profile::of(found, &id))
        };
        // An extension that gives no id is from before an update, and is known by the run of Chrome it served in
        let chosen = self.profile.borrow().clone();
        if let Some(chosen) = chosen.as_ref().filter(|c| id.is_empty() && run.is_some() && run.as_ref() == self.book.borrow().runs.get(&c.id)) {
            profile = chosen.clone();
        }
        log!("extension connected {hello}");
        if !profile.id.is_empty() {
            // Its extension was removed and added again, so what is on record under its earlier id can name another tab by now
            let before: Vec<String> = self.known.borrow().values().filter(|p| p.is(&profile) && p.id != profile.id).map(|p| p.id.clone()).collect();
            for id in before {
                self.known.borrow_mut().remove(&id);
                self.forget_tabs_of(&id);
            }
            self.maybe_choose(&profile, chosen.as_ref(), run.as_ref());
            self.known.borrow_mut().insert(profile.id.clone(), profile.clone());
        }
        // A profile has one extension, so an older connection of it is over
        let before: Vec<Rc<Ext>> = self.exts.borrow().iter().filter(|e| e.profile.borrow().is(&profile)).cloned().collect();
        for old in before {
            self.extension_gone(&old.conn);
            old.conn.end();
        }
        if let Some(run) = run {
            let kept = self.book.borrow().runs.get(&profile.id).cloned();
            if kept.as_ref() != Some(&run) {
                // Every tab id Chrome hands out in a new run is new, and the old ownership means nothing
                if kept.is_some() {
                    log!("Chrome restarted, so tab ownership was reset");
                }
                self.forget_tabs_of(&profile.id);
                // All profiles share one Chrome and its counting of tabs, so the first to come back speaks for the rest
                if self.exts.borrow().is_empty() {
                    if kept.is_some() {
                        let all: Vec<String> = self.known.borrow().keys().cloned().collect();
                        all.iter().for_each(|id| self.forget_tabs_of(id));
                    }
                    self.dialogs.forget_windows();
                }
                self.book.borrow_mut().runs.insert(profile.id.clone(), run);
            }
        }
        let ext = Rc::new(Ext::new(conn.clone(), hello, profile.clone()));
        self.exts.borrow_mut().push(ext.clone());
        self.save();
        self.exts_changed.send_modify(|n| *n += 1);
        let me = self.rc();
        self.within_now(profile, || {
            self.spawn_here(async move {
                me.resume_popups().await;
                me.chore("comparing watches with the extension", me.reconcile_watches()).await;
                me.heal(&ext).await;
            });
        });
    }

    /// What is on record for a profile's tabs means nothing any more
    fn forget_tabs_of(&self, id: &str) {
        let mut book = self.book.borrow_mut();
        book.owners.retain(|_, o| o.profile != id);
        book.watches.retain(|_, w| w.profile != id);
        book.runs.remove(id);
        self.popups.borrow_mut().retain(|_, p| p.profile != id);
        self.downloads.borrow_mut().retain(|(profile, _), _| profile != id);
        self.claimed.borrow_mut().retain(|(profile, _)| profile != id);
    }

    /// With none chosen yet, the profile the extension was just added to is. One chosen before its id was known is found again by
    /// its run of Chrome. Another that happens to connect first never takes its place.
    fn maybe_choose(&self, profile: &Profile, chosen: Option<&Profile>, run: Option<&String>) {
        let unnamed = chosen.is_some_and(|c| c.id.is_empty() && c.folder.is_none());
        let choose = match chosen {
            None => true,
            Some(_) if unnamed => {
                // After a restart of Chrome only a single candidate tells which one it was
                let only = || matches!(&chrome::profiles().into_iter().filter(|f| f.set_up).collect::<Vec<_>>()[..], [one] if Some(&one.folder) == profile.folder.as_ref());
                (run.is_some() && self.book.borrow().runs.get("") == run) || only()
            }
            Some(chosen) => chosen.is(profile),
        };
        if !choose {
            return;
        }
        if chosen != Some(profile) {
            log!("agents work in the Chrome profile {}", profile.name);
            *self.profile.borrow_mut() = Some(profile.clone());
        }
        if unnamed {
            let mut book = self.book.borrow_mut();
            book.owners.values_mut().filter(|o| o.profile.is_empty()).for_each(|o| o.profile = profile.id.clone());
            book.watches.values_mut().filter(|w| w.profile.is_empty()).for_each(|w| w.profile = profile.id.clone());
            if let Some(run) = book.runs.remove("") {
                book.runs.insert(profile.id.clone(), run);
            }
        }
    }

    pub fn extension_gone(&self, conn: &Conn) {
        let Some(at) = self.exts.borrow().iter().position(|e| e.conn.id == conn.id) else { return };
        let ext = self.exts.borrow_mut().remove(at);
        self.exts_changed.send_modify(|n| *n += 1);
        log!("extension disconnected");
        self.drop_stages(&ext.profile.borrow().id);
        let callers: Vec<_> = self.asked.borrow_mut().extract_if(|_, (at, _)| *at == conn.id).collect();
        for (_, (_, caller)) in callers {
            let _ = caller.send(Err(ToolError::new("EXTENSION_NOT_CONNECTED", "The extension disconnected during the call.")));
        }
        if self.exts.borrow().is_empty() {
            self.incoming.borrow_mut().clear();
        }
    }

    async fn wait_for_extension(&self, limit: i64) -> bool {
        let mut news = self.exts_changed.subscribe();
        timeout(ms(limit), news.wait_for(|_| self.ext().is_some())).await.is_ok()
    }

    /// Waits for the extension of the profile this call works in, starting that profile when it is closed. Every caller shares one
    /// attempt.
    pub async fn ensure_extension(&self) -> Result<(), ToolError> {
        if self.ext().is_some() {
            return Ok(());
        }
        let key = self.here().map(|p| p.folder.unwrap_or(p.id)).unwrap_or_default();
        let attempt = self.ensuring.borrow_mut().entry(key.clone()).or_default().clone();
        let outcome = attempt.get_or_init(|| self.ensure_now()).await.clone();
        let mut all = self.ensuring.borrow_mut();
        if all.get(&key).is_some_and(|now| Rc::ptr_eq(now, &attempt)) {
            all.remove(&key);
        }
        outcome
    }
    async fn ensure_now(&self) -> Result<(), ToolError> {
        let folder = self.in_use().and_then(|p| p.folder);
        let running = chrome::running() || !self.exts.borrow().is_empty();
        // With Chrome running, this starts the profile with no window, and changes nothing when it is open already
        let start = !running || folder.is_some();
        if start {
            let launched = chrome::launch(folder.as_deref(), running).map_err(|why| {
                let label = self.in_use().map(|p| p.label()).unwrap_or_default();
                if running { ToolError::new("PROFILE_NOT_STARTED", format!("{label}: {why}")) } else { ToolError::new("CHROME_NOT_RUNNING", why) }
            })?;
            if self.wait_for_extension(if *FAST { 3000 } else { 20_000 }).await {
                return Ok(());
            }
            if !chrome::running() {
                return Err(ToolError::new("CHROME_NOT_RUNNING", format!("Chrome was launched from {} but is not running.", launched.display())));
            }
        } else if self.wait_for_extension(if *FAST { 1500 } else { 10_000 }).await {
            return Ok(());
        }
        Err(self.why_not_connected(folder.is_some_and(|f| !chrome::is_open(&f))))
    }
    fn why_not_connected(&self, started: bool) -> ToolError {
        let missing = |why: String| ToolError::new("EXTENSION_NOT_CONNECTED", why);
        if sys::registered_host().is_none() {
            return missing(format!("Chrome is running but the native host is not set up on this computer. Run {} to set it up.", install::COMMAND));
        }
        let connected = labels(self.exts.borrow().iter().map(|e| e.profile.borrow().clone()));
        match self.in_use() {
            None if !connected.is_empty() => {
                ToolError::new("PROFILE_AMBIGUOUS", format!("Several have the extension, and none is chosen for agents: {connected}. Give one as profile, or run easy-browser-use profile with its name."))
            }
            Some(here) if !connected.is_empty() => {
                let why = if started { "was started, and its extension did not connect" } else { "is open with its extension turned off or missing" };
                ToolError::new("PROFILE_NOT_STARTED", format!("{} {why}. Connected now: {connected}.", here.label()))
            }
            _ => missing("Chrome is running but the Easy Browser Use extension has not connected. It may be missing, turned off, or blocked in this Chrome profile.".into()),
        }
    }
}
