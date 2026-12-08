//! How modules plug in. A **module** (the `sampler`, the `sequencer`, or an
//! extension such as `org.cochlea.gammatone`) is registered under a `type` name. Decoding
//! happens in three phases, which keeps hosts in control of I/O:
//!
//! 1. **parse**: each module turns its JSON node into a [`Node`], validating
//!    everything and parsing its children through [`ParseContext::parse`];
//! 2. **resources**: the host asks the document which URIs it needs (and
//!    which parts of them), then fetches and decodes them however it likes
//!    (`fetch` + `decodeAudioData`, or range requests, in a browser; files or
//!    HTTP in a CLI);
//! 3. **build**: each node becomes a [`Voice`], which renders samples.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::audio::Audio;
use crate::error::{Error, Result};
use crate::instrument::{AnyEvent, AnyInstrument, Instances, Schedule};
use crate::refs::Sources;
use crate::resources::{Resource, Span};

/// Keys every node may have, whatever its type
pub const COMMON_KEYS: [&str; 3] = ["type", "label", "meta"];

/// A registered node type
pub trait Module: Send + Sync {
    /// The `type` this module handles, e.g. `"sampler"`
    fn type_name(&self) -> &'static str;
    /// The version of the node format this module implements
    fn version(&self) -> &'static str;
    fn parse(&self, node: &NodeRef, cx: &ParseContext) -> Result<Box<dyn Node>>;
}

/// A parsed, validated node
pub trait Node: Send + Sync {
    /// URIs of audio this node (not its children) needs
    fn resources(&self) -> Vec<String> {
        Vec::new()
    }
    /// Which parts of each resource it reads, so hosts can load just those
    /// (e.g. with range requests). By default, all of every resource.
    fn resource_spans(&self) -> Vec<(String, Span)> {
        self.resources().into_iter().map(|uri| (uri, Span::WHOLE)).collect()
    }
    /// Child nodes, for walking the tree
    fn children(&self) -> Vec<&Child> {
        Vec::new()
    }
    fn build(&self, cx: &BuildContext) -> Result<Box<dyn Voice>>;
}

/// Something that renders samples, once, from start to finish
pub trait Voice: Send {
    /// Total length in frames
    fn frames(&self) -> u64;
    /// *Adds* the next `out.len()` frames into `out`. Rendering past the end adds nothing.
    fn render(&mut self, out: &mut [f32]);
    /// Skips the next `frames` frames. Override it if there's something cheaper than rendering them.
    fn skip(&mut self, frames: u64) {
        let mut scratch = vec![0.0; 4096];
        let mut left = frames;
        while left > 0 {
            let n = left.min(scratch.len() as u64) as usize;
            self.render(&mut scratch[..n]);
            scratch[..n].fill(0.0);
            left -= n as u64;
        }
    }
}

/// A voice that plays a precomputed buffer. Most leaf modules can render
/// their whole output up front and return one of these.
///
/// The buffer is shared, not owned: many voices can play (parts of) one
/// buffer, each at its own gain, e.g. every use of one atom in a
/// matching-pursuit decomposition. See [`BuildContext::shared`].
pub struct BufferVoice {
    samples: Arc<dyn AsRef<[f32]> + Send + Sync>,
    /// Where in `samples` this voice starts
    start: usize,
    /// How long it plays; frames past the end of `samples` are silent
    frames: usize,
    gain: f32,
    position: usize,
}

impl BufferVoice {
    pub fn new(samples: Vec<f32>) -> Self {
        let frames = samples.len();
        BufferVoice::shared(Arc::new(samples), 0, frames, 1.0)
    }

    /// Plays frames `[start, start + frames)` of a shared buffer, times `gain`
    pub fn shared(samples: Arc<impl AsRef<[f32]> + Send + Sync + 'static>, start: usize, frames: usize, gain: f32) -> Self {
        BufferVoice { samples, start, frames, gain, position: 0 }
    }
}

impl Voice for BufferVoice {
    fn frames(&self) -> u64 {
        self.frames as u64
    }
    fn render(&mut self, out: &mut [f32]) {
        let samples = (*self.samples).as_ref();
        let end = (self.position + out.len()).min(self.frames);
        let from = (self.start + self.position.min(end)).min(samples.len());
        let to = (self.start + end).min(samples.len());
        let gain = self.gain;
        for (o, s) in out.iter_mut().zip(&samples[from..to]) {
            *o += s * gain;
        }
        self.position += out.len();
    }
    fn skip(&mut self, frames: u64) {
        self.position = self.position.saturating_add(frames as usize);
    }
}

/// A raw JSON node, with its location in the document
pub struct NodeRef<'a> {
    pub path: String,
    pub value: &'a Value,
}

impl NodeRef<'_> {
    pub fn object(&self) -> Result<&Map<String, Value>> {
        self.value.as_object().ok_or_else(|| self.error("a node must be an object"))
    }

    /// The node's own parameters (everything except `type`, `label` and
    /// `meta`), deserialized. Use `#[serde(deny_unknown_fields)]`, so typos
    /// are errors rather than silently ignored.
    pub fn params<T: DeserializeOwned>(&self) -> Result<T> {
        let mut object = self.object()?.clone();
        for key in COMMON_KEYS {
            object.remove(key);
        }
        serde_json::from_value(Value::Object(object)).map_err(|e| self.error(e.to_string()))
    }

    pub(crate) fn type_name(&self) -> Result<&str> {
        match self.object()?.get("type") {
            Some(Value::String(t)) => Ok(t),
            Some(_) => Err(self.error("\"type\" must be a string")),
            None => Err(self.error("a node needs a \"type\"")),
        }
    }

    /// The node's label, having checked that it and `meta` are valid
    pub(crate) fn label(&self) -> Result<Option<String>> {
        let object = self.object()?;
        if object.get("meta").is_some_and(|meta| !meta.is_object()) {
            return Err(self.error("\"meta\" must be an object"));
        }
        match object.get("label") {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err(self.error("\"label\" must be a string")),
        }
    }

    pub fn error(&self, message: impl Into<String>) -> Error {
        Error::new(self.path.clone(), message)
    }

    /// A pointer to something inside this node, e.g. `node.pointer("events/3")`
    pub fn pointer(&self, suffix: &str) -> String {
        format!("{}/{}", self.path, suffix)
    }
}

/// A parsed child node, as held by its parent
pub struct Child {
    /// Where the node is in the (expanded) tree. Unique.
    pub path: String,
    /// Where its JSON is in the document: the same as `path`, unless it's
    /// inside something that was referenced, e.g. `/defs/four-kicks`
    pub source: String,
    /// The `$ref` that stood in for this node, if one did
    pub reference: Option<String>,
    pub type_name: String,
    pub label: Option<String>,
    node: Box<dyn Node>,
}

impl Child {
    pub fn node(&self) -> &dyn Node {
        self.node.as_ref()
    }

    /// Every URI this subtree needs, in document order, without duplicates
    pub fn resources(&self) -> Vec<String> {
        let mut out = Vec::new();
        self.collect_resources(&mut out);
        out
    }

    /// Every part of every resource this subtree reads, in document order
    pub fn resource_spans(&self) -> Vec<(String, Span)> {
        let mut out = self.node.resource_spans();
        for c in self.node.children() {
            out.extend(c.resource_spans());
        }
        out
    }

    fn collect_resources(&self, out: &mut Vec<String>) {
        for r in self.node.resources() {
            if !out.contains(&r) {
                out.push(r);
            }
        }
        for c in self.node.children() {
            c.collect_resources(out);
        }
    }

    /// Finds a node in this subtree by its JSON Pointer
    pub fn find(&self, path: &str) -> Option<&Child> {
        if self.path == path {
            return Some(self);
        }
        self.node.children().into_iter().find_map(|c| c.find(path))
    }
}

pub struct ParseContext<'a> {
    pub(crate) modules: &'a HashMap<&'static str, Box<dyn Module>>,
    pub(crate) instruments: &'a HashMap<&'static str, Box<dyn AnyInstrument>>,
    pub(crate) instances: &'a Instances,
    pub(crate) sources: &'a Sources,
}

impl ParseContext<'_> {
    /// Parses a child node, dispatching on its `type`
    pub fn parse(&self, value: &Value, path: String) -> Result<Child> {
        let node = NodeRef { path, value };
        let type_name = node.type_name()?.to_string();
        let module = self.modules.get(type_name.as_str()).ok_or_else(|| {
            if self.instruments.contains_key(type_name.as_str()) {
                return node.error(format!(
                    "\"{type_name}\" is an instrument, not a node: declare it in the document's \"instances\", and play it with \"excite\" nodes"
                ));
            }
            let mut known: Vec<_> = self.modules.keys().copied().collect();
            known.sort();
            node.error(format!(
                "unknown type \"{type_name}\"; this decoder supports {}",
                known.join(", ")
            ))
        })?;
        let label = node.label()?;
        let parsed = module.parse(&node, self)?;
        Ok(Child {
            source: self.sources.source(&node.path),
            reference: self.sources.reference(&node.path),
            path: node.path,
            type_name,
            label,
            node: parsed,
        })
    }
}

/// Where and when one node plays, for viewers
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct NodeLayout {
    pub path: String,
    pub source: String,
    pub reference: Option<String>,
    #[serde(rename = "type")]
    pub type_name: String,
    pub label: Option<String>,
    pub start_seconds: f64,
    pub duration_seconds: f64,
}

pub struct BuildContext<'a> {
    pub(crate) sample_rate: f64,
    pub(crate) resources: &'a HashMap<String, Resource>,
    pub(crate) layout: &'a RefCell<Vec<NodeLayout>>,
    /// Buffers rendered so far, by node type and key: see [`BuildContext::shared`]
    pub(crate) buffers: &'a RefCell<HashMap<(String, String), Arc<Vec<f32>>>>,
    /// Events sent to the document's instances so far
    pub(crate) schedule: &'a RefCell<Schedule>,
    /// The type of the node being built
    pub(crate) type_name: &'a str,
    /// When set, only this node (and its ancestors, for timing) makes sound
    pub(crate) solo: Option<&'a str>,
    /// Absolute start time of the node being built, in seconds
    pub(crate) offset_seconds: f64,
    /// Output seconds per second of this node's own timeline (product of
    /// `1 / speed` over the enclosing sequencers)
    pub(crate) time_scale: f64,
}

impl BuildContext<'_> {
    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    /// When this node starts, in seconds from the start of the document
    pub fn offset_seconds(&self) -> f64 {
        self.offset_seconds
    }

    pub fn time_scale(&self) -> f64 {
        self.time_scale
    }

    /// All of a resource's decoded audio (at the output sample rate). For
    /// nodes that read all of it: see [`Node::resource_spans`].
    pub fn audio(&self, uri: &str) -> std::result::Result<Arc<Audio>, String> {
        find_audio(self.resources, uri)
    }

    /// What's been loaded of a resource (possibly only parts: what the node's
    /// [`Node::resource_spans`] asked for)
    pub fn resource(&self, uri: &str) -> std::result::Result<&Resource, String> {
        find_resource(self.resources, uri)
    }

    /// Renders a buffer once per build, and shares it with every node of the
    /// same type that asks for the same `key`. The key must capture
    /// everything the buffer depends on (the sample rate is the same
    /// throughout a build). Leave out anything applied at playback, such as
    /// a gain given to [`BufferVoice::shared`], so that uses differing only
    /// in that share one buffer. Errors aren't cached.
    pub fn shared(&self, key: String, render: impl FnOnce() -> Result<Vec<f32>>) -> Result<Arc<Vec<f32>>> {
        let key = (self.type_name.to_string(), key);
        if let Some(buffer) = self.buffers.borrow().get(&key) {
            return Ok(buffer.clone());
        }
        let buffer = Arc::new(render()?);
        self.buffers.borrow_mut().insert(key, buffer.clone());
        Ok(buffer)
    }

    /// Sends an event to one of the document's instances, when this node starts
    pub(crate) fn excite(&self, instance: &str, event: AnyEvent) {
        self.schedule.borrow_mut().add(instance, self.frame(self.offset_seconds), event);
    }

    /// Absolute output frame for a time in seconds
    pub fn frame(&self, seconds: f64) -> u64 {
        (seconds * self.sample_rate).round().max(0.0) as u64
    }

    /// Builds a child that starts `offset_seconds` (in *output* seconds) after
    /// this node, with the given time scale. Returns the voice, and its start
    /// frame relative to this node.
    pub fn build(&self, child: &Child, offset_seconds: f64, time_scale: f64) -> Result<(u64, Box<dyn Voice>)> {
        let start = self.offset_seconds + offset_seconds;
        let relative_frame = self.frame(start).saturating_sub(self.frame(self.offset_seconds));
        if let Some(solo) = self.solo {
            let related = child.path == solo
                || solo.starts_with(&format!("{}/", child.path))
                || child.path.starts_with(&format!("{solo}/"));
            if !related {
                return Ok((relative_frame, Box::new(BufferVoice::new(Vec::new()))));
            }
        }
        let cx = BuildContext { offset_seconds: start, time_scale, type_name: &child.type_name, ..*self };
        let voice = child.node.build(&cx)?;
        self.layout.borrow_mut().push(NodeLayout {
            path: child.path.clone(),
            source: child.source.clone(),
            reference: child.reference.clone(),
            type_name: child.type_name.clone(),
            label: child.label.clone(),
            start_seconds: start,
            duration_seconds: voice.frames() as f64 / self.sample_rate,
        });
        Ok((relative_frame, voice))
    }
}

pub(crate) fn find_resource<'a>(resources: &'a HashMap<String, Resource>, uri: &str) -> std::result::Result<&'a Resource, String> {
    resources.get(uri).ok_or_else(|| format!("{} hasn't been loaded", display_uri(uri)))
}

pub(crate) fn find_audio(resources: &HashMap<String, Resource>, uri: &str) -> std::result::Result<Arc<Audio>, String> {
    find_resource(resources, uri)?
        .whole_audio()
        .ok_or_else(|| format!("all of {} is needed, but only parts were loaded", display_uri(uri)))
}

/// Data URIs can be enormous; error messages show only their start
pub fn display_uri(uri: &str) -> String {
    if uri.len() > 64 {
        format!("{}…", &uri[..uri.char_indices().nth(48).map(|(i, _)| i).unwrap_or(uri.len())])
    } else {
        uri.to_string()
    }
}
