//! UI Automation: reading a window's controls and pressing one, without the mouse or focus. Every use runs under the time
//! limit in desktop::bounded, and only on a window that is a prompt, a list or a tab strip, never a whole browser
//! window.
use super::desktop::{Outcome, Win, fail};
use windows::{
    Win32::{System::Com::*, UI::Accessibility::*},
    core::Interface,
};

/// Keeps the process's shared COM apartment alive, so an element read on one thread can be used on another
pub fn join_apartment() {
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
}
pub fn in_apartment<T>(work: impl FnOnce() -> T) -> T {
    let joined = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
    let result = work();
    if joined {
        unsafe { CoUninitialize() };
    }
    result
}

impl From<windows::core::Error> for super::desktop::Failure {
    fn from(error: windows::core::Error) -> Self {
        fail("INTERNAL", format!("Windows refused a step: {}", error.message()))
    }
}

/// An element of a window's control tree
#[derive(Clone)]
pub struct Element(IUIAutomationElement);
// Elements live in the shared apartment, from which any of its threads may use them
unsafe impl Send for Element {}

pub type Kind = UIA_CONTROLTYPE_ID;

fn automation() -> Outcome<IUIAutomation> {
    Ok(unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }?)
}

pub struct Tree {
    automation: IUIAutomation,
    walker: IUIAutomationTreeWalker,
}
impl Tree {
    pub fn new() -> Outcome<Tree> {
        let automation = automation()?;
        let walker = unsafe { automation.ControlViewWalker() }?;
        Ok(Tree { automation, walker })
    }
    pub fn window(&self, win: Win) -> Outcome<Element> {
        Ok(Element(unsafe { self.automation.ElementFromHandle(win.h()) }?))
    }
    pub fn first_child(&self, e: &Element) -> Option<Element> {
        unsafe { self.walker.GetFirstChildElement(&e.0) }.ok().map(Element)
    }
    pub fn next(&self, e: &Element) -> Option<Element> {
        unsafe { self.walker.GetNextSiblingElement(&e.0) }.ok().map(Element)
    }
    pub fn children(&self, e: &Element) -> impl Iterator<Item = Element> {
        std::iter::successors(self.first_child(e), |c| self.next(c))
    }
    /// Every element under the root, breadth first, stopping at a count
    pub fn walk(&self, root: Element, limit: usize) -> Vec<Element> {
        let mut all = vec![root];
        let mut at = 0;
        while at < all.len() && all.len() < limit {
            let room = limit - all.len();
            let more: Vec<Element> = self.children(&all[at]).take(room).collect();
            all.extend(more);
            at += 1;
        }
        all
    }
    /// Every element of one kind under the root
    pub fn all_of(&self, root: &Element, kind: Kind) -> Outcome<Vec<Element>> {
        let wanted = unsafe { self.automation.CreatePropertyCondition(UIA_ControlTypePropertyId, &windows::Win32::System::Variant::VARIANT::from(kind.0)) }?;
        let found = unsafe { root.0.FindAll(TreeScope_Descendants, &wanted) }?;
        let count = unsafe { found.Length() }?;
        Ok((0..count).filter_map(|i| unsafe { found.GetElement(i) }.ok().map(Element)).collect())
    }
}

impl Element {
    pub fn kind(&self) -> Kind {
        unsafe { self.0.CurrentControlType() }.unwrap_or(UIA_CustomControlTypeId)
    }
    pub fn name(&self) -> String {
        unsafe { self.0.CurrentName() }.map(|n| n.to_string()).unwrap_or_default()
    }
    pub fn offscreen(&self) -> bool {
        unsafe { self.0.CurrentIsOffscreen() }.is_ok_and(|b| b.as_bool())
    }
    /// Its left and top corner on screen, and None for an element with no place
    pub fn place(&self) -> Option<(i32, i32)> {
        unsafe { self.0.CurrentBoundingRectangle() }.ok().filter(|r| r.right > r.left && r.bottom > r.top).map(|r| (r.left, r.top))
    }
    /// Its left, top, right and bottom edges on screen
    pub fn rect(&self) -> Option<[i32; 4]> {
        unsafe { self.0.CurrentBoundingRectangle() }.ok().filter(|r| r.right > r.left && r.bottom > r.top).map(|r| [r.left, r.top, r.right, r.bottom])
    }
    fn pattern<T: Interface>(&self, id: UIA_PATTERN_ID) -> Option<T> {
        unsafe { self.0.GetCurrentPatternAs::<T>(id) }.ok()
    }
    /// Presses it, when it can be pressed at all
    pub fn invoke(&self) -> Outcome<bool> {
        match self.pattern::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
            Some(pattern) => {
                unsafe { pattern.Invoke() }?;
                Ok(true)
            }
            None => Ok(false),
        }
    }
    /// Presses, toggles or selects it
    pub fn act(&self) -> Outcome<()> {
        if self.invoke()? {
            return Ok(());
        }
        if let Some(pattern) = self.pattern::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
            return Ok(unsafe { pattern.Toggle() }?);
        }
        if let Some(pattern) = self.pattern::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
            return Ok(unsafe { pattern.Select() }?);
        }
        Err(fail("NO_BUTTON", format!("'{}' cannot be pressed through UI Automation", self.name())))
    }
}
