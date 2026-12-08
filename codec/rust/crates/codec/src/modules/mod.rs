//! The core modules every decoder has

pub mod excite;
pub mod sampler;
pub mod sequencer;

pub use excite::Excite;
pub use sampler::Sampler;
pub use sequencer::Sequencer;
