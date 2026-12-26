//! OS-specific implementations behind small traits.
//!
//! Everything that knows about Windows (job objects, credential storage,
//! process creation flags) lives here, so the Mac port replaces these modules
//! and nothing above them.

pub mod job;
pub mod secrets;

pub use job::JobObject;
