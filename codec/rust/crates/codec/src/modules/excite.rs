//! `excite`: sends an event to one of the document's instances.
//!
//! ```json
//! { "type": "excite", "instance": "low", "event": { "type": "strike", "mass": 3 } }
//! ```
//!
//! The event's parameters belong to the instance's instrument. The node makes
//! no sound of its own (the instance does), but lasts as long as the event can
//! be heard for, so that sequencers and viewers know how long it is. See
//! [`crate::instrument`].

use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use crate::error::Result;
use crate::instrument::AnyEvent;
use crate::node::{BufferVoice, BuildContext, Module, Node, NodeRef, ParseContext, Voice};
use crate::resources::Span;

pub struct Excite;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    instance: String,
    event: Value,
}

struct ExciteNode {
    instance: String,
    event: AnyEvent,
    duration_seconds: f64,
    /// What the instance needs, so that only instances that are played load anything
    resource_spans: Vec<(String, Span)>,
}

impl Module for Excite {
    fn type_name(&self) -> &'static str {
        "excite"
    }

    fn version(&self) -> &'static str {
        "0.1"
    }

    fn parse(&self, node: &NodeRef, cx: &ParseContext) -> Result<Box<dyn Node>> {
        let params: Params = node.params()?;
        let instance = cx.instances.get(&params.instance).map_err(|message| node.error(message))?;
        let event = NodeRef { path: node.pointer("event"), value: &params.event };
        let (event, duration_seconds) = instance.parse_event(&event)?;
        let resource_spans = instance.resource_spans();
        Ok(Box::new(ExciteNode { instance: params.instance, event, duration_seconds, resource_spans }))
    }
}

impl Node for ExciteNode {
    fn resources(&self) -> Vec<String> {
        self.resource_spans.iter().map(|(uri, _)| uri.clone()).collect()
    }

    fn resource_spans(&self) -> Vec<(String, Span)> {
        self.resource_spans.clone()
    }

    fn build(&self, cx: &BuildContext) -> Result<Box<dyn Voice>> {
        cx.excite(&self.instance, self.event.clone());
        let frames = cx.frame(self.duration_seconds) as usize;
        Ok(Box::new(BufferVoice::shared(Arc::new(Vec::new()), 0, frames, 0.0)))
    }
}
