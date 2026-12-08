//! Decoder for the cochlea codec: audio described as a (JSON) tree of
//! parameters for a pluggable decoder. See `codec/SPEC.md`.
//!
//! ```
//! use cochlea_codec::{Audio, Decoder};
//!
//! let mut decoder = Decoder::new(8000.0);
//! let doc = decoder.parse(r#"{
//!     "format": "cochlea-codec", "version": "0.2",
//!     "root": { "type": "sequencer", "events": [
//!         { "time_seconds": 0.5, "node": { "type": "sampler", "url": "click.wav" } }
//!     ] }
//! }"#).unwrap();
//! assert_eq!(doc.resources(), vec!["click.wav"]);
//! decoder.provide("click.wav", Audio::new(8000.0, vec![1.0; 10]));
//! let audio = decoder.render(&doc).unwrap().render_all();
//! assert_eq!(audio.samples.len(), 4010);
//! ```
//!
//! Hosts that can load parts of a resource (HTTP range requests) ask for
//! [`Decoder::resource_requests`] instead, and supply each part with
//! [`Decoder::provide_span`].

pub mod audio;
pub mod dsp;
mod error;
pub mod instrument;
pub mod modules;
pub mod node;
mod refs;
pub mod resources;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;

use instrument::{AnyInstrument, Instances, Registered, Schedule};

pub use audio::Audio;
pub use error::{Error, Result};
pub use instrument::{event_type, InstanceContext, Instrument, InstrumentState};
pub use node::{BufferVoice, BuildContext, Child, Module, Node, NodeLayout, NodeRef, ParseContext, Voice};
pub use resources::{merge_spans, Resource, ResourceRequest, Span};

pub const FORMAT: &str = "cochlea-codec";
/// The document format version this decoder reads (and any earlier minor version)
pub const VERSION: &str = "0.3";

/// Type names without a namespace, reserved for the core modules
pub const CORE_TYPES: [&str; 3] = ["sampler", "sequencer", "excite"];

/// `"major.minor"`, as numbers
fn parse_version(v: &str) -> Option<(u32, u32)> {
    let (major, minor) = v.split_once('.')?;
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// Whether something written for version `wanted` can be read by an implementation of `have`
fn compatible(wanted: &str, have: &str) -> bool {
    matches!((parse_version(wanted), parse_version(have)), (Some(w), Some(h)) if w.0 == h.0 && w.1 <= h.1)
}

/// Extension type names are reverse-DNS: at least three dot-separated
/// lowercase labels, e.g. `org.example.theremin`
pub fn is_extension_type(name: &str) -> bool {
    let labels: Vec<_> = name.split('.').collect();
    labels.len() >= 3
        && labels.iter().all(|l| {
            l.starts_with(|c: char| c.is_ascii_lowercase())
                && l.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
}

/// A parsed, validated document
pub struct Document {
    pub version: String,
    pub root: Child,
    instances: Instances,
}

impl Document {
    /// Every URI the document needs, in document order, without duplicates
    pub fn resources(&self) -> Vec<String> {
        self.root.resources()
    }
}

/// Information about a registered module (or instrument)
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ModuleInfo {
    #[serde(rename = "type")]
    pub type_name: &'static str,
    pub version: &'static str,
}

pub struct Decoder {
    modules: HashMap<&'static str, Box<dyn Module>>,
    instruments: HashMap<&'static str, Box<dyn AnyInstrument>>,
    sample_rate: f64,
    resources: HashMap<String, Resource>,
}

impl Decoder {
    /// A decoder with the core modules (`sampler`, `sequencer`, `excite`), rendering at `sample_rate`
    pub fn new(sample_rate: f64) -> Self {
        let mut decoder = Decoder { modules: HashMap::new(), instruments: HashMap::new(), sample_rate, resources: HashMap::new() };
        decoder.register(modules::Sampler).expect("core modules are unique");
        decoder.register(modules::Sequencer).expect("core modules are unique");
        decoder.register(modules::Excite).expect("core modules are unique");
        decoder
    }

    /// Adds a module. Its `type` must be a reverse-DNS name (see
    /// [`is_extension_type`]) that isn't already registered.
    pub fn register(&mut self, module: impl Module + 'static) -> Result<&mut Self> {
        self.check_registration(module.type_name(), module.version())?;
        self.modules.insert(module.type_name(), Box::new(module));
        Ok(self)
    }

    /// Adds an instrument, for a document's `instances`. The rules for its
    /// `type` are the same as for [`register`](Decoder::register), and types
    /// are unique across both.
    pub fn register_instrument(&mut self, instrument: impl Instrument) -> Result<&mut Self> {
        self.check_registration(instrument.type_name(), instrument.version())?;
        self.instruments.insert(instrument.type_name(), Box::new(Registered(Arc::new(instrument))));
        Ok(self)
    }

    fn check_registration(&self, name: &str, version: &str) -> Result<()> {
        if !CORE_TYPES.contains(&name) && !is_extension_type(name) {
            return Err(Error::new(
                "",
                format!("extension type \"{name}\" must be a reverse-DNS name, e.g. \"org.example.{name}\""),
            ));
        }
        if parse_version(version).is_none() {
            return Err(Error::new("", format!("{name}'s version must be \"major.minor\", not {version}")));
        }
        if self.version_of(name).is_some() {
            return Err(Error::new("", format!("a module for type \"{name}\" is already registered")));
        }
        Ok(())
    }

    /// The version of a registered module or instrument
    fn version_of(&self, name: &str) -> Option<&'static str> {
        let module = self.modules.get(name).map(|m| m.version());
        module.or_else(|| self.instruments.get(name).map(|i| i.version()))
    }

    /// Every registered module and instrument
    pub fn modules(&self) -> Vec<ModuleInfo> {
        let mut info: Vec<_> = self
            .modules
            .values()
            .map(|m| ModuleInfo { type_name: m.type_name(), version: m.version() })
            .chain(self.instruments.values().map(|i| ModuleInfo { type_name: i.type_name(), version: i.version() }))
            .collect();
        info.sort_by_key(|m| m.type_name);
        info
    }

    pub fn sample_rate(&self) -> f64 {
        self.sample_rate
    }

    pub fn parse(&self, json: &str) -> Result<Document> {
        let value: Value = serde_json::from_str(json).map_err(|e| Error::new("", format!("invalid JSON: {e}")))?;
        self.parse_value(&value)
    }

    pub fn parse_value(&self, value: &Value) -> Result<Document> {
        let object = value.as_object().ok_or_else(|| Error::new("", "a document must be a JSON object"))?;
        for key in object.keys() {
            if !matches!(key.as_str(), "$schema" | "format" | "version" | "requires" | "defs" | "instances" | "root" | "meta") {
                return Err(Error::new(
                    format!("/{}", refs::escape_token(key)),
                    "unknown field; a document has format, version, requires, defs, instances, root and meta",
                ));
            }
        }
        match object.get("format") {
            Some(Value::String(f)) if f == FORMAT => {}
            _ => return Err(Error::new("/format", format!("must be \"{FORMAT}\""))),
        }
        let version = match object.get("version") {
            Some(Value::String(v)) if parse_version(v).is_some() => v.clone(),
            _ => return Err(Error::new("/version", "must be a version string, e.g. \"0.3\"")),
        };
        if !compatible(&version, VERSION) {
            return Err(Error::new("/version", format!("this decoder reads version {VERSION}, not {version}")));
        }
        self.check_requires(object.get("requires"))?;
        match object.get("defs") {
            None | Some(Value::Object(_)) => {}
            Some(_) => return Err(Error::new("/defs", "must be an object of definitions")),
        }
        let instances = self.parse_instances(value, object.get("instances"))?;
        let root = object.get("root").ok_or_else(|| Error::new("/root", "a document needs a root node"))?;
        let (root, sources) = refs::expand(value, root, "/root")?;
        let cx = ParseContext {
            modules: &self.modules,
            instruments: &self.instruments,
            instances: &instances,
            sources: &sources,
        };
        let root = cx.parse(&root, "/root".into()).map_err(|e| sources.locate(e))?;
        Ok(Document { version, root, instances })
    }

    /// `"instances": {"low": {"type": "org.cochlea.spring-mass", ...}}`
    fn parse_instances(&self, document: &Value, instances: Option<&Value>) -> Result<Instances> {
        let mut out = Instances::default();
        let Some(instances) = instances else { return Ok(out) };
        let instances = instances
            .as_object()
            .ok_or_else(|| Error::new("/instances", "must be an object of names to instances"))?;
        for (name, instance) in instances {
            let path = format!("/instances/{}", refs::escape_token(name));
            let (value, sources) = refs::expand(document, instance, &path)?;
            let parsed = self.parse_instance(&NodeRef { path, value: &value }).map_err(|e| sources.locate(e))?;
            out.0.insert(name.clone(), parsed);
        }
        Ok(out)
    }

    fn parse_instance(&self, instance: &NodeRef) -> Result<Box<dyn instrument::AnyInstance>> {
        let type_name = instance.type_name()?;
        instance.label()?;
        let instrument = self.instruments.get(type_name).ok_or_else(|| {
            if self.modules.contains_key(type_name) {
                return instance.error(format!("\"{type_name}\" isn't an instrument, so it can't have instances"));
            }
            let mut known: Vec<_> = self.instruments.keys().copied().collect();
            known.sort();
            let known = if known.is_empty() { "none".to_string() } else { known.join(", ") };
            instance.error(format!("unknown instrument \"{type_name}\"; this decoder supports: {known}"))
        })?;
        instrument.parse(instance)
    }

    /// `"requires": {"org.example.theremin": "0.1"}`: fail up front, and
    /// clearly, when this decoder lacks a module (or a recent enough one)
    fn check_requires(&self, requires: Option<&Value>) -> Result<()> {
        let Some(requires) = requires else { return Ok(()) };
        let requires = requires
            .as_object()
            .ok_or_else(|| Error::new("/requires", "must be an object of type names to versions"))?;
        for (name, wanted) in requires {
            let path = format!("/requires/{}", refs::escape_token(name));
            let wanted = wanted
                .as_str()
                .filter(|v| parse_version(v).is_some())
                .ok_or_else(|| Error::new(&path, "must be a version string, e.g. \"0.1\""))?;
            let have = self
                .version_of(name)
                .ok_or_else(|| Error::new(&path, format!("this decoder has no module for \"{name}\"")))?;
            if !compatible(wanted, have) {
                return Err(Error::new(
                    &path,
                    format!("needs {name} {wanted}, but this decoder has {have}"),
                ));
            }
        }
        Ok(())
    }

    /// Supplies all of a URI's decoded audio. It's resampled to the output rate.
    pub fn provide(&mut self, uri: impl Into<String>, audio: Audio) {
        let audio = audio.resampled(self.sample_rate);
        self.resources.insert(uri.into(), Resource::whole(audio));
    }

    /// Supplies part of a URI's decoded audio: `audio` starts `offset_seconds`
    /// into the resource, whose whole length is `total_seconds`, if known
    /// (it's what a sampler's `duration_seconds` is clamped to). Parts may
    /// overlap; each read comes from one part. See [`Decoder::resource_requests`].
    pub fn provide_span(&mut self, uri: impl Into<String>, offset_seconds: f64, audio: Audio, total_seconds: Option<f64>) {
        let rate = self.sample_rate;
        let audio = audio.resampled(rate);
        let start = (offset_seconds.max(0.0) * rate).round() as usize;
        let total = total_seconds.map(|t| (t.max(0.0) * rate).round() as usize);
        self.resources.entry(uri.into()).or_default().add(start, audio, total);
    }

    /// Supplies an encoded file (only WAV is supported natively)
    pub fn provide_bytes(&mut self, uri: impl Into<String>, bytes: &[u8]) -> Result<()> {
        let uri = uri.into();
        let audio = audio::decode_wav(bytes).map_err(|e| Error::new("", format!("{}: {e}", node::display_uri(&uri))))?;
        self.provide(uri, audio);
        Ok(())
    }

    /// Decodes the document's `data:` URIs, which need no I/O
    pub fn provide_data_uris(&mut self, doc: &Document) -> Result<()> {
        for uri in doc.resources() {
            if uri.starts_with("data:") && !self.resources.contains_key(&uri) {
                let bytes = audio::decode_data_uri(&uri)
                    .map_err(|e| Error::new("", format!("{}: {e}", node::display_uri(&uri))))?;
                self.provide_bytes(uri, &bytes)?;
            }
        }
        Ok(())
    }

    /// The document's URIs that haven't been provided yet (or not all the
    /// parts of them it needs)
    pub fn missing_resources(&self, doc: &Document) -> Vec<String> {
        self.resource_requests(doc).into_iter().map(|r| r.uri).collect()
    }

    /// What the document still needs: for each URI, the spans of it that
    /// haven't been provided, merged where they overlap. A host that can't
    /// load parts of a resource can [`provide`](Decoder::provide) all of it
    /// instead.
    pub fn resource_requests(&self, doc: &Document) -> Vec<ResourceRequest> {
        let mut order: Vec<String> = Vec::new();
        let mut spans: HashMap<String, Vec<Span>> = HashMap::new();
        for (uri, span) in doc.root.resource_spans() {
            let covered = self.resources.get(&uri).is_some_and(|r| r.covers(span, self.sample_rate));
            if covered {
                continue;
            }
            if !spans.contains_key(&uri) {
                order.push(uri.clone());
            }
            spans.entry(uri).or_default().push(span);
        }
        order
            .into_iter()
            .map(|uri| {
                let spans = merge_spans(spans.remove(&uri).unwrap_or_default());
                ResourceRequest { uri, spans }
            })
            .collect()
    }

    /// Prepares the whole document for rendering
    pub fn render(&self, doc: &Document) -> Result<Rendering> {
        self.render_node(doc, None)
    }

    /// Prepares one node for rendering *in context*: it plays at the time,
    /// and with the timing, it has in the whole document, with every other
    /// node silent. The rendering is positioned at the node's start.
    pub fn render_node(&self, doc: &Document, solo: Option<&str>) -> Result<Rendering> {
        if let Some(path) = solo {
            if doc.root.find(path).is_none() {
                return Err(Error::new(path, "no node at this path"));
            }
        }
        let missing = self.missing_resources(doc);
        if !missing.is_empty() {
            let list: Vec<_> = missing.iter().map(|m| node::display_uri(m)).collect();
            return Err(Error::new("", format!("resources not loaded: {}", list.join(", "))));
        }
        let layout = RefCell::new(Vec::new());
        let buffers = RefCell::new(HashMap::new());
        let schedule = RefCell::new(Schedule::default());
        let cx = BuildContext {
            sample_rate: self.sample_rate,
            resources: &self.resources,
            layout: &layout,
            buffers: &buffers,
            schedule: &schedule,
            type_name: "",
            solo,
            offset_seconds: 0.0,
            time_scale: 1.0,
        };
        let (_, voice) = cx.build(&doc.root, 0.0, 1.0)?;
        let instance_cx = InstanceContext { sample_rate: self.sample_rate, resources: &self.resources };
        // building the tree sent the instances their events, so now they can play
        let instances = schedule.into_inner().build(&doc.instances, &instance_cx)?;
        let mut layout = layout.into_inner();
        layout.sort_by(|a, b| a.start_seconds.total_cmp(&b.start_seconds).then_with(|| a.path.cmp(&b.path)));
        let mut rendering = Rendering { voice, instances, layout, sample_rate: self.sample_rate, position: 0, start: 0, end: 0 };
        rendering.end = rendering.voice.frames();
        if let Some(path) = solo {
            if let Some(node) = rendering.layout.iter().find(|n| n.path == path) {
                let start = (node.start_seconds * self.sample_rate).round() as u64;
                let duration = (node.duration_seconds * self.sample_rate).round() as u64;
                rendering.start = start;
                rendering.end = start + duration;
                rendering.seek(start);
            }
        }
        Ok(rendering)
    }
}

/// A document (or node), ready to render
pub struct Rendering {
    voice: Box<dyn Voice>,
    /// Mixed with `voice`, from the start of the document
    instances: Vec<Box<dyn Voice>>,
    pub layout: Vec<NodeLayout>,
    pub sample_rate: f64,
    position: u64,
    /// The span this rendering covers: the whole document, or one node
    start: u64,
    end: u64,
}

#[derive(Serialize)]
pub struct Description<'a> {
    pub sample_rate: f64,
    pub start_seconds: f64,
    pub duration_seconds: f64,
    pub nodes: &'a [NodeLayout],
}

impl Rendering {
    /// Frames from the current position to the end
    pub fn remaining(&self) -> u64 {
        self.end.saturating_sub(self.position)
    }

    pub fn frames(&self) -> u64 {
        self.end - self.start
    }

    pub fn position(&self) -> u64 {
        self.position
    }

    fn voices(&mut self) -> impl Iterator<Item = &mut Box<dyn Voice>> {
        std::iter::once(&mut self.voice).chain(&mut self.instances)
    }

    /// Moves forward to an absolute frame (rendering is one-way). Instances
    /// that are sounding have to simulate what's skipped.
    pub fn seek(&mut self, frame: u64) {
        let position = self.position;
        if frame > position {
            for voice in self.voices() {
                voice.skip(frame - position);
            }
            self.position = frame;
        }
    }

    /// Overwrites `out` with the next frames; returns how many were real
    /// audio (fewer than `out.len()` at the end, after which `out` is padded with zeros)
    pub fn render(&mut self, out: &mut [f32]) -> usize {
        out.fill(0.0);
        let n = (self.remaining() as usize).min(out.len());
        for voice in self.voices() {
            voice.render(&mut out[..n]);
        }
        self.position += n as u64;
        n
    }

    /// Renders everything that's left
    pub fn render_all(&mut self) -> Audio {
        let mut samples = vec![0.0; self.remaining() as usize];
        self.render(&mut samples);
        Audio::new(self.sample_rate, samples)
    }

    pub fn describe(&self) -> Description<'_> {
        Description {
            sample_rate: self.sample_rate,
            start_seconds: self.start as f64 / self.sample_rate,
            duration_seconds: self.frames() as f64 / self.sample_rate,
            nodes: &self.layout,
        }
    }
}

#[cfg(test)]
mod tests;
