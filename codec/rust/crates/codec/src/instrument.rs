//! Instruments: sounds with state. A [`Node`](crate::Node) always sounds the
//! same, wherever it plays. An **instance** of an instrument is one thing that
//! many events act on, so an event can arrive while it's still ringing from
//! the last.
//!
//! A document declares its instances by name, and `excite` nodes, placed in
//! time like any other node, send events to them:
//!
//! ```json
//! { "instances": { "low": { "type": "org.cochlea.spring-mass", ... } },
//!   "root": { "type": "sequencer", "events": [
//!     { "time_seconds": 0, "node": { "type": "excite", "instance": "low", "event": { "type": "strike", "mass": 3 } } }
//! ] } }
//! ```
//!
//! An instrument doesn't schedule anything itself. Building the node tree
//! collects each instance's events, with their absolute times; the instance
//! then plays as one [`Voice`], which splits rendering at the events. The
//! instrument only says what an event does to its state, and how the state
//! becomes sound.
//!
//! Nothing here knows what that state is: a physical model, a recurrent
//! network, a feedback loop, a sampler with voices to steal. Its parameters
//! and events are whatever JSON it parses. An event may be a gesture that
//! takes time (its state follows it over the frames that come after), and a
//! system that runs at its own rate buffers internally.

use std::any::Any;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use serde_json::Value;

use crate::audio::Audio;
use crate::error::{Error, Result};
use crate::node::{find_audio, find_resource, NodeRef, Voice};
use crate::resources::{Resource, Span};

/// A registered instrument type. See `crates/spring-mass` for an example.
pub trait Instrument: Send + Sync + 'static {
    /// An instance's parsed, validated parameters
    type Config: Send + Sync + 'static;
    /// A parsed, validated event
    type Event: Send + Sync + 'static;
    /// A playing instance
    type State: InstrumentState<Event = Self::Event> + 'static;

    /// The `type` this instrument handles, e.g. `"org.cochlea.spring-mass"`
    fn type_name(&self) -> &'static str;
    /// The version of the format (of instances and events) this implements
    fn version(&self) -> &'static str;
    /// Parses an instance's declaration
    fn parse(&self, instance: &NodeRef) -> Result<Self::Config>;
    /// Parses an event, for an instance with this configuration
    fn parse_event(&self, config: &Self::Config, event: &NodeRef) -> Result<Self::Event>;
    /// How long an event can be heard for, if nothing else happens to the
    /// instance. It decides how long the document is, and what viewers draw.
    fn duration_seconds(&self, config: &Self::Config, event: &Self::Event) -> f64;
    /// The audio an instance needs, and which parts of it. By default, none.
    fn resource_spans(&self, _config: &Self::Config) -> Vec<(String, Span)> {
        Vec::new()
    }
    /// An instance at rest. Errors are reported at the instance's declaration.
    fn build(&self, config: &Self::Config, cx: &InstanceContext) -> std::result::Result<Self::State, String>;
}

/// What an instance can use when it's built
pub struct InstanceContext<'a> {
    pub(crate) sample_rate: f64,
    pub(crate) resources: &'a HashMap<String, Resource>,
}

impl InstanceContext<'_> {
    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    /// All of a resource's decoded audio, at the output sample rate
    pub fn audio(&self, uri: &str) -> std::result::Result<Arc<Audio>, String> {
        find_audio(self.resources, uri)
    }

    /// What's been loaded of a resource: at least what [`Instrument::resource_spans`] asked for
    pub fn resource(&self, uri: &str) -> std::result::Result<&Resource, String> {
        find_resource(self.resources, uri)
    }
}

/// A playing instance of an [`Instrument`]
pub trait InstrumentState: Send {
    type Event;
    /// Takes effect from the next frame rendered
    fn apply(&mut self, event: &Self::Event);
    /// *Adds* the next `out.len()` frames into `out`. Instances render (or
    /// skip) every frame of a document, so return early when at rest.
    fn render(&mut self, out: &mut [f32]);
}

pub(crate) type AnyEvent = Arc<dyn Any + Send + Sync>;

/// An [`Instrument`], whatever its `Config` and `Event`
pub(crate) trait AnyInstrument: Send + Sync {
    fn type_name(&self) -> &'static str;
    fn version(&self) -> &'static str;
    fn parse(&self, instance: &NodeRef) -> Result<Box<dyn AnyInstance>>;
}

/// An instance's parsed declaration
pub(crate) trait AnyInstance: Send + Sync {
    /// The event, and its duration in seconds
    fn parse_event(&self, event: &NodeRef) -> Result<(AnyEvent, f64)>;
    fn resource_spans(&self) -> Vec<(String, Span)>;
    /// `events` are `(absolute frame, event)`, in the order they apply
    fn build(&self, cx: &InstanceContext, events: Vec<(u64, AnyEvent)>) -> Result<Box<dyn Voice>>;
}

pub(crate) struct Registered<I>(pub Arc<I>);

struct Declared<I: Instrument> {
    instrument: Arc<I>,
    config: I::Config,
    path: String,
}

impl<I: Instrument> AnyInstrument for Registered<I> {
    fn type_name(&self) -> &'static str {
        self.0.type_name()
    }
    fn version(&self) -> &'static str {
        self.0.version()
    }
    fn parse(&self, instance: &NodeRef) -> Result<Box<dyn AnyInstance>> {
        let config = self.0.parse(instance)?;
        Ok(Box::new(Declared { instrument: self.0.clone(), config, path: instance.path.clone() }))
    }
}

impl<I: Instrument> AnyInstance for Declared<I> {
    fn parse_event(&self, event: &NodeRef) -> Result<(AnyEvent, f64)> {
        let parsed = self.instrument.parse_event(&self.config, event)?;
        let duration = self.instrument.duration_seconds(&self.config, &parsed);
        Ok((Arc::new(parsed), duration))
    }

    fn resource_spans(&self) -> Vec<(String, Span)> {
        self.instrument.resource_spans(&self.config)
    }

    fn build(&self, cx: &InstanceContext, events: Vec<(u64, AnyEvent)>) -> Result<Box<dyn Voice>> {
        let state =
            self.instrument.build(&self.config, cx).map_err(|message| Error::new(self.path.clone(), message))?;
        let events = events
            .into_iter()
            .map(|(frame, e)| (frame, e.downcast::<I::Event>().expect("an instance is only sent events it parsed")))
            .collect();
        Ok(Box::new(InstanceVoice { state, events, next: 0, position: 0 }))
    }
}

/// Every instance a document declares, by name
#[derive(Default)]
pub(crate) struct Instances(pub BTreeMap<String, Box<dyn AnyInstance>>);

impl Instances {
    pub fn get(&self, name: &str) -> std::result::Result<&dyn AnyInstance, String> {
        self.0.get(name).map(|i| i.as_ref()).ok_or_else(|| {
            let known: Vec<_> = self.0.keys().map(|k| format!("\"{k}\"")).collect();
            let known = if known.is_empty() { "none".to_string() } else { known.join(", ") };
            format!("no instance named \"{name}\"; this document's instances: {known}")
        })
    }
}

/// The events sent to each instance while building, in document order
#[derive(Default)]
pub(crate) struct Schedule(BTreeMap<String, Vec<(u64, AnyEvent)>>);

impl Schedule {
    pub fn add(&mut self, instance: &str, frame: u64, event: AnyEvent) {
        self.0.entry(instance.to_string()).or_default().push((frame, event));
    }

    /// A voice for each instance that's played. Each starts at the start of the document.
    pub fn build(self, instances: &Instances, cx: &InstanceContext) -> Result<Vec<Box<dyn Voice>>> {
        self.0
            .into_iter()
            .map(|(name, mut events)| {
                // stable: simultaneous events stay in document order
                events.sort_by_key(|(frame, _)| *frame);
                let instance = instances.get(&name).map_err(|message| Error::new("/instances", message))?;
                instance.build(cx, events)
            })
            .collect()
    }
}

/// Plays an instance, applying each event at its frame
struct InstanceVoice<S: InstrumentState> {
    state: S,
    /// In the order they apply
    events: Vec<(u64, Arc<S::Event>)>,
    next: usize,
    position: u64,
}

impl<S: InstrumentState> Voice for InstanceVoice<S>
where
    S::Event: Send + Sync,
{
    /// It has no end of its own: the document's length comes from its nodes
    fn frames(&self) -> u64 {
        u64::MAX
    }

    fn render(&mut self, mut out: &mut [f32]) {
        while !out.is_empty() {
            while let Some((_, event)) = self.events.get(self.next).filter(|(frame, _)| *frame <= self.position) {
                self.state.apply(event);
                self.next += 1;
            }
            let until_next = self.events.get(self.next).map_or(u64::MAX, |(frame, _)| frame - self.position);
            let n = until_next.min(out.len() as u64) as usize;
            let (now, later) = out.split_at_mut(n);
            self.state.render(now);
            self.position += n as u64;
            out = later;
        }
    }
}

/// `{"type": "strike", ...}`: which of an instrument's events this is
pub fn event_type<'a>(event: &NodeRef<'a>) -> Result<&'a str> {
    match event.value.as_object().map(|o| o.get("type")) {
        Some(Some(Value::String(t))) => Ok(t),
        Some(_) => Err(event.error("an event needs a \"type\" (a string)")),
        None => Err(event.error("an event must be an object")),
    }
}
